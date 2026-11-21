import type { FxState } from '../../shared/fxTypes';
import { FX_DEFAULTS } from '../../shared/fxTypes';

//   element ─► source ─► input ─┬─► delay ► direct ───────────────────────────────────────────────┐
//                               └─► pitch ► bass ► low ► mid ► high ► treble ┬► dry ─► sum ► trim ► clip ► processed ─┤
//                                                                            └► send ► convA/B ► wetA/B ─┘            │
//   master volume ◄── output ◄──────────────────────────────────────────────────────────────────────────────────────┘
//      └► destination; analysers (spectrum + glow) tap pre-volume
// Bypass is a crossfade between `direct` and `processed`, so turning effects on/off never clicks.
// `delay` matches the clipper's oversampling latency so the two paths don't comb while they overlap.

const dbToGain = (db: number) => Math.pow(10, db / 20);

function isNeutral(s: FxState): boolean {
    if (!s.enabled) return true;
    const eq = [s.bass, s.treble, s.low, s.mid, s.high, s.outputGain];
    return s.reverbMix < 0.005 && Math.abs(s.pitch) < 0.01 && eq.every((g) => Math.abs(g) < 0.05);
}

/** Latency (in frames) a 4x-oversampled WaveShaper adds, measured with an impulse. */
async function shaperLatency(sampleRate: number, curve: Float32Array<ArrayBuffer>): Promise<number> {
    const len = 1024;
    const ctx = new OfflineAudioContext(1, len, sampleRate);
    const impulse = ctx.createBuffer(1, len, sampleRate);
    impulse.getChannelData(0)[0] = 0.25;
    const src = ctx.createBufferSource();
    src.buffer = impulse;
    const shaper = ctx.createWaveShaper();
    shaper.curve = curve;
    shaper.oversample = '4x';
    src.connect(shaper).connect(ctx.destination);
    src.start();
    const out = (await ctx.startRendering()).getChannelData(0);
    let peak = 0;
    for (let i = 1; i < out.length; i++) if (Math.abs(out[i]) > Math.abs(out[peak])) peak = i;
    return peak;
}

function ramp(param: AudioParam, value: number, ctx: BaseAudioContext, tc = 0.03): void {
    const t = ctx.currentTime;
    try {
        param.cancelAndHoldAtTime(t);
        param.setTargetAtTime(value, t, tc);
    } catch {
        param.value = value;
    }
}

function softClipCurve(): Float32Array<ArrayBuffer> {
    // untouched below ~80% of full scale, then a tanh knee rounds peaks off
    const n = 8192;
    const range = 2;
    const knee = 0.8;
    const curve = new Float32Array(n);
    for (let i = 0; i < n; i++) {
        const a = ((i / (n - 1)) * 2 - 1) * range;
        const m = Math.abs(a);
        const y = m <= knee ? m : knee + (1 - knee) * Math.tanh((m - knee) / (1 - knee));
        curve[i] = Math.sign(a) * y;
    }
    return curve;
}

function irKey(s: FxState, rate: number): string {
    return [Math.round(s.reverbDecay * 10), Math.round(s.reverbTone * 20), Math.round(s.reverbPreDelay / 2), rate].join(
        '|',
    );
}

export class AudioGraph {
    readonly ctx: AudioContext;
    readonly spectrum: AnalyserNode;
    readonly glow: AnalyserNode;
    private readonly master: GainNode;
    private state: FxState = { ...FX_DEFAULTS };

    private readonly input: GainNode;
    private readonly directDelay: DelayNode;
    private readonly direct: GainNode;
    private readonly processed: GainNode;
    private readonly trim: GainNode;
    private readonly pitchIn: GainNode;
    private readonly pitchOut: GainNode;
    private pitchNode: AudioWorkletNode | null = null;
    private readonly bass: BiquadFilterNode;
    private readonly low: BiquadFilterNode;
    private readonly mid: BiquadFilterNode;
    private readonly high: BiquadFilterNode;
    private readonly treble: BiquadFilterNode;
    private readonly dry: GainNode;
    private readonly send: GainNode;
    private readonly convs: [ConvolverNode, ConvolverNode];
    private readonly wets: [GainNode, GainNode];

    private active = 0;
    private irKeys = ['', ''];
    private irTimer: ReturnType<typeof setTimeout> | null = null;
    private fadeUntil = 0;
    private verbOn = false;
    private verbOffTimer: ReturnType<typeof setTimeout> | null = null;
    private irCache = new Map<string, AudioBuffer>();
    /** whether the processed path is the audible one */
    private engaged = false;
    private chainOn = false;
    private neutralTimer: ReturnType<typeof setTimeout> | null = null;
    private idleTimer: ReturnType<typeof setTimeout> | null = null;
    private readonly last = new Map<AudioParam, number>();

    constructor(element: HTMLMediaElement) {
        this.ctx = new AudioContext({ latencyHint: 'playback' });
        const ctx = this.ctx;
        const gain = (v: number) => {
            const g = ctx.createGain();
            g.gain.value = v;
            return g;
        };
        const filter = (type: BiquadFilterType, freq: number, q?: number) => {
            const f = ctx.createBiquadFilter();
            f.type = type;
            f.frequency.value = freq;
            if (q !== undefined) f.Q.value = q;
            return f;
        };

        const s = this.state;
        this.input = gain(1);
        this.directDelay = ctx.createDelay(0.05);
        this.direct = gain(1);
        this.processed = gain(0);
        this.trim = gain(1);
        this.pitchIn = gain(1);
        this.pitchOut = gain(1);
        this.bass = filter('lowshelf', s.bassFreq);
        this.low = filter('peaking', s.lowFreq, s.lowQ);
        this.mid = filter('peaking', s.midFreq, s.midQ);
        this.high = filter('peaking', s.highFreq, s.highQ);
        this.treble = filter('highshelf', s.trebleFreq);
        this.dry = gain(1);
        this.send = gain(1);
        this.convs = [ctx.createConvolver(), ctx.createConvolver()];
        this.wets = [gain(0), gain(0)];
        const sum = gain(1);
        const clipIn = gain(0.5);
        const clipper = ctx.createWaveShaper();
        const curve = softClipCurve();
        clipper.curve = curve;
        clipper.oversample = '4x';
        const output = gain(1);
        this.master = gain(0.8);
        this.spectrum = ctx.createAnalyser();
        this.spectrum.fftSize = 2048;
        this.spectrum.smoothingTimeConstant = 0.78;
        this.glow = ctx.createAnalyser();
        this.glow.fftSize = 256;
        this.glow.smoothingTimeConstant = 0.45;
        this.glow.minDecibels = -90;
        this.glow.maxDecibels = -8;

        const source = ctx.createMediaElementSource(element);
        source.connect(this.input);
        this.input.connect(this.directDelay).connect(this.direct).connect(output);
        // input -> pitchIn is only connected while effects are engaged (see engage())
        this.pitchIn.connect(this.pitchOut).connect(this.bass);
        this.bass.connect(this.low).connect(this.mid).connect(this.high).connect(this.treble);
        this.treble.connect(this.dry).connect(sum);
        for (let i = 0; i < 2; i++) {
            this.send.connect(this.convs[i]).connect(this.wets[i]).connect(sum);
        }
        // output trim sits before the clipper: cutting it makes headroom for EQ boosts,
        // boosting it can't push past full scale
        sum.connect(this.trim).connect(clipIn).connect(clipper).connect(this.processed).connect(output);
        // both analysers tap before the volume knob so visuals don't fade with it
        output.connect(this.spectrum);
        output.connect(this.glow);
        output.connect(this.master);
        this.master.connect(ctx.destination);

        this.loadPitch();
        this.apply(this.state);
        shaperLatency(ctx.sampleRate, curve)
            .then((frames) => (this.directDelay.delayTime.value = frames / ctx.sampleRate))
            .catch(() => {});
    }

    private async loadPitch(): Promise<void> {
        try {
            await this.ctx.audioWorklet.addModule('pitch-worklet.js');
            const node = new AudioWorkletNode(this.ctx, 'pitch-shifter', {
                numberOfInputs: 1,
                numberOfOutputs: 1,
                outputChannelCount: [2],
                channelCount: 2,
                channelCountMode: 'explicit',
            });
            node.parameters.get('ratio')!.value = this.pitchRatio();
            this.pitchIn.disconnect(this.pitchOut);
            this.pitchIn.connect(node).connect(this.pitchOut);
            this.pitchNode = node;
        } catch (error) {
            console.warn('pitch shifter unavailable', error);
        }
    }

    private pitchRatio(): number {
        return this.state.enabled ? Math.pow(2, this.state.pitch / 12) : 1;
    }

    resume(): void {
        if (this.ctx.state !== 'running') this.ctx.resume().catch(() => {});
    }

    setVolume(v: number): void {
        // perceptual curve so the slider feels even
        ramp(this.master.gain, Math.pow(Math.max(0, Math.min(1, v)), 1.8), this.ctx, 0.02);
    }

    apply(next: FxState): void {
        this.state = next;
        const s = next;
        const ctx = this.ctx;
        const neutral = isNeutral(s);

        if (!neutral) {
            if (this.neutralTimer) clearTimeout(this.neutralTimer);
            this.neutralTimer = null;
            this.engage(true);
        } else if (!s.enabled) {
            this.engage(false);
        } else if (this.engaged && !this.neutralTimer) {
            // dragging a band through 0 dB passes through "flat"; wait before bypassing
            // so the paths don't crossfade back and forth under the pointer
            this.neutralTimer = setTimeout(() => {
                this.neutralTimer = null;
                if (isNeutral(this.state)) this.engage(false);
            }, 450);
        }

        this.set(this.trim.gain, dbToGain(s.outputGain));
        const ratio = this.pitchNode?.parameters.get('ratio');
        if (ratio && this.last.get(ratio) !== this.pitchRatio()) {
            ratio.setValueAtTime(this.pitchRatio(), ctx.currentTime);
            this.last.set(ratio, this.pitchRatio());
        }

        this.set(this.bass.gain, s.bass);
        this.set(this.bass.frequency, s.bassFreq, 0.05);
        this.set(this.low.gain, s.low);
        this.set(this.low.frequency, s.lowFreq, 0.05);
        this.set(this.low.Q, s.lowQ, 0.05);
        this.set(this.mid.gain, s.mid);
        this.set(this.mid.frequency, s.midFreq, 0.05);
        this.set(this.mid.Q, s.midQ, 0.05);
        this.set(this.high.gain, s.high);
        this.set(this.high.frequency, s.highFreq, 0.05);
        this.set(this.high.Q, s.highQ, 0.05);
        this.set(this.treble.gain, s.treble);
        this.set(this.treble.frequency, s.trebleFreq, 0.05);

        const wantVerb = !neutral && s.reverbMix >= 0.005;
        this.set(this.dry.gain, wantVerb ? Math.cos(s.reverbMix * Math.PI * 0.5) : 1);
        if (wantVerb) {
            if (this.verbOffTimer) clearTimeout(this.verbOffTimer);
            this.verbOffTimer = null;
            if (!this.verbOn) {
                // the wets are silent here, so attaching the send can't click
                this.treble.connect(this.send);
                this.verbOn = true;
            }
            if (this.irKeys[this.active]) ramp(this.wets[this.active].gain, this.wetLevel(), ctx);
            this.scheduleImpulse();
        } else {
            ramp(this.wets[0].gain, 0, ctx);
            ramp(this.wets[1].gain, 0, ctx);
            if (this.verbOn && !this.verbOffTimer) {
                this.verbOffTimer = setTimeout(() => {
                    this.verbOffTimer = null;
                    if (!this.verbOn || (!isNeutral(this.state) && this.state.reverbMix >= 0.005)) return;
                    this.treble.disconnect(this.send);
                    this.verbOn = false;
                }, 400);
            }
        }
    }

    /** Ramps a param only when its target actually changed. */
    private set(param: AudioParam, value: number, tc = 0.03): void {
        if (this.last.get(param) === value) return;
        this.last.set(param, value);
        ramp(param, value, this.ctx, tc);
    }

    /**
     * Crossfades between the direct and processed paths. While bypassed, the effects
     * chain is detached from the input so the worklet, filters and clipper idle.
     */
    private engage(on: boolean): void {
        if (this.idleTimer) clearTimeout(this.idleTimer);
        this.idleTimer = null;
        if (on && !this.chainOn) {
            this.input.connect(this.pitchIn);
            this.chainOn = true;
        }
        if (on !== this.engaged) {
            this.engaged = on;
            ramp(this.direct.gain, on ? 0 : 1, this.ctx, 0.02);
            ramp(this.processed.gain, on ? 1 : 0, this.ctx, 0.02);
        }
        if (!on && this.chainOn) {
            this.idleTimer = setTimeout(() => {
                this.idleTimer = null;
                if (this.engaged || !this.chainOn) return;
                this.input.disconnect(this.pitchIn);
                this.chainOn = false;
            }, 400);
        }
    }

    private wetLevel(): number {
        return Math.sin(this.state.reverbMix * Math.PI * 0.5) * 1.15;
    }

    // Size, tone and pre-delay are baked into the impulse. A new impulse loads into the
    // idle convolver and the two crossfade; assigning ConvolverNode.buffer on an audible
    // node makes Chrome drop audio while it rebuilds, which sounds like stutter.
    private scheduleImpulse(): void {
        if (this.irTimer) return;
        const first = !this.irKeys[this.active];
        const wait = Math.max(first ? 0 : 120, (this.fadeUntil - this.ctx.currentTime) * 1000);
        this.irTimer = setTimeout(() => {
            this.irTimer = null;
            if (!this.verbOn) return;
            const key = irKey(this.state, this.ctx.sampleRate);
            if (key === this.irKeys[this.active]) return;
            if (this.ctx.currentTime < this.fadeUntil) return this.scheduleImpulse();
            const idle = 1 - this.active;
            this.convs[idle].buffer = this.impulse(key);
            this.irKeys[idle] = key;
            ramp(this.wets[this.active].gain, 0, this.ctx, 0.06);
            ramp(this.wets[idle].gain, this.wetLevel(), this.ctx, 0.06);
            this.active = idle;
            this.fadeUntil = this.ctx.currentTime + 0.35;
            if (irKey(this.state, this.ctx.sampleRate) !== key) this.scheduleImpulse();
        }, wait);
    }

    private impulse(key: string): AudioBuffer {
        const hit = this.irCache.get(key);
        if (hit) return hit;
        const s = this.state;
        const rate = this.ctx.sampleRate;
        const decay = Math.round(s.reverbDecay * 10) / 10;
        const pre = Math.floor((rate * Math.round(s.reverbPreDelay / 2) * 2) / 1000);
        const tail = Math.max(1, Math.floor(rate * decay));
        const toneBase = 0.12 + (Math.round(s.reverbTone * 20) / 20) * 0.8;
        const fadeIn = Math.floor(rate * 0.004);
        const buffer = this.ctx.createBuffer(2, pre + tail, rate);
        for (let ch = 0; ch < 2; ch++) {
            const data = buffer.getChannelData(ch);
            // seeded noise: neighbouring settings sound alike, so crossfades stay seamless
            let seed = (0x9e3779b9 ^ ((ch + 1) * 0x85ebca6b)) | 0;
            let lp = 0;
            for (let i = 0; i < tail; i++) {
                seed ^= seed << 13;
                seed ^= seed >>> 17;
                seed ^= seed << 5;
                const noise = ((seed >>> 0) / 4294967296) * 2 - 1;
                const t = i / tail;
                lp += Math.max(0.02, toneBase * (1 - t * 0.85)) * (noise - lp);
                data[pre + i] = lp * Math.exp(-6.9 * t) * (i < fadeIn ? i / fadeIn : 1);
            }
        }
        if (this.irCache.size > 6) this.irCache.delete(this.irCache.keys().next().value as string);
        this.irCache.set(key, buffer);
        return buffer;
    }
}
