import type { FxState } from '../../shared/fxTypes';
import { FX_DEFAULTS } from '../../shared/fxTypes';
import { blockLoudness, estimate, gainFor, integratedLoudness, LoudnessCache } from './loudness';
import type { NormalizeMode } from './loudness';

// The signal path, in the order mastering chains and the big players run it: level the
// track, shape it, limit last, then the volume knob.
//
//   element ► source ► level ─┬──────────────────────── direct ───────────────────────────┬► boosted ─┐
//               │             │                                                           └► plain ───┤
//               ▼             └► pitch ┬► dry ───────────┬► trim ┬► EQ, every band ► processed ► boosted │
//        loudness meter                └► send ► reverb ─┘       └► EQ, cuts only  ► processed ► plain   ▼
//                                                   output stage (boost relief, limiter) ► volume ► speakers
//
// - `level` is volume normalisation. It comes first, so the room made by turning a loud
//   track down is there for the equalizer to use. (It used to come after the limiter: the
//   boost was squashed at full scale first and the result turned down afterwards.)
// - The equalizer runs twice: once as set, once with only its cuts. The output stage gets
//   both, which lets it take back just what the boosts added when they don't fit, rather
//   than turning the whole song down (see limiter-worklet.js). Reverb sits before the
//   equalizer; both are linear, so the order doesn't change the sound, and this way the
//   two versions differ by the boosts alone.
// - Bypass is a crossfade between `direct` and the processed pair, so switching effects
//   never clicks. Everything goes through the one output stage, so the paths stay in step.
// - The analysers (spectrum, glow) tap `boosted`: after effects, before the volume knob.
//   The loudness meter taps `source`, so neither effects nor volume change what it reads.

const dbToGain = (db: number) => Math.pow(10, db / 20);
const gainToDb = (gain: number) => 20 * Math.log10(gain);

/**
 * Where shaped audio may peak (dBFS), measured between samples too. A track that is played
 * as it is (no effects, not turned up) is only guarded at full scale, so it leaves the app
 * bit for bit.
 */
const CEILING_DB = -1;

const BANDS = [
    { gain: 'bass', type: 'lowshelf', freq: 'bassFreq', q: null },
    { gain: 'low', type: 'peaking', freq: 'lowFreq', q: 'lowQ' },
    { gain: 'mid', type: 'peaking', freq: 'midFreq', q: 'midQ' },
    { gain: 'high', type: 'peaking', freq: 'highFreq', q: 'highQ' },
    { gain: 'treble', type: 'highshelf', freq: 'trebleFreq', q: null },
] as const;

function isNeutral(s: FxState): boolean {
    if (!s.enabled) return true;
    const eq = [s.bass, s.treble, s.low, s.mid, s.high, s.outputGain];
    return s.reverbMix < 0.005 && Math.abs(s.pitch) < 0.01 && eq.every((g) => Math.abs(g) < 0.05);
}

function irKey(s: FxState, rate: number): string {
    return [Math.round(s.reverbDecay * 10), Math.round(s.reverbTone * 20), Math.round(s.reverbPreDelay / 2), rate].join(
        '|',
    );
}

/** What the output stage is holding back right now. */
export interface Reduction {
    /** share of what the equalizer's boosts add that is being given back, 0 – 1 */
    relief: number;
    /** dB the limiter is holding the whole signal down */
    limit: number;
}

export class AudioGraph {
    readonly ctx: BaseAudioContext;
    readonly spectrum: AnalyserNode;
    readonly glow: AnalyserNode;
    /** resolves once the worklets are in place (or have failed and been stood in for) */
    readonly ready: Promise<void>;
    /** seconds the output stage delays the sound */
    latency = 0;
    /** called when the output stage starts, changes or stops holding something back */
    onReduction: ((r: Reduction) => void) | null = null;

    /** the playing context; null when the chain is built offline to be measured */
    private readonly live: AudioContext | null;
    private readonly source: AudioNode;
    private readonly master: GainNode;
    private state: FxState = { ...FX_DEFAULTS };

    private readonly level: GainNode;
    private readonly direct: GainNode;
    private readonly processed: [GainNode, GainNode];
    private readonly boosted: GainNode;
    private readonly plain: GainNode;
    private readonly trim: GainNode;
    private readonly pitchIn: GainNode;
    private readonly pitchOut: GainNode;
    private pitchNode: AudioWorkletNode | null = null;
    private stage: AudioWorkletNode | null = null;
    private readonly eq: BiquadFilterNode[];
    private readonly eqCuts: BiquadFilterNode[];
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

    // volume normalisation
    private normMode: NormalizeMode = 'loud';
    private readonly loudness = new LoudnessCache();
    private trackId: string | null = null;
    private blocks: number[] = [];
    private audible = 0;
    /** highest sample of the current track heard so far */
    private peak = 0;
    /** remembered loudness and peak of the current track, if it was played before */
    private known: number | undefined;
    private knownPeak: number | undefined;
    private prior = this.loudness.typical();
    private lastSaved = 0;
    /** the normalisation gain in force, dB */
    private levelDb = 0;
    private meterPort: MessagePort | null = null;

    constructor(element: HTMLMediaElement);
    constructor(ctx: OfflineAudioContext, source: AudioNode);
    constructor(first: HTMLMediaElement | OfflineAudioContext, node?: AudioNode) {
        if (node) {
            this.live = null;
            this.ctx = first as OfflineAudioContext;
            this.source = node;
        } else {
            this.live = new AudioContext({ latencyHint: 'playback' });
            this.ctx = this.live;
            this.source = this.live.createMediaElementSource(first as HTMLMediaElement);
        }
        const ctx = this.ctx;
        const gain = (v: number) => {
            const g = ctx.createGain();
            g.gain.value = v;
            return g;
        };
        const s = this.state;
        const filters = () =>
            BANDS.map((band) => {
                const f = ctx.createBiquadFilter();
                f.type = band.type;
                f.frequency.value = s[band.freq];
                if (band.q) f.Q.value = s[band.q];
                return f;
            });

        this.level = gain(1);
        this.direct = gain(1);
        this.processed = [gain(0), gain(0)];
        this.boosted = gain(1);
        this.plain = gain(1);
        this.trim = gain(1);
        this.pitchIn = gain(1);
        this.pitchOut = gain(1);
        this.eq = filters();
        this.eqCuts = filters();
        this.dry = gain(1);
        this.send = gain(1);
        this.convs = [ctx.createConvolver(), ctx.createConvolver()];
        this.wets = [gain(0), gain(0)];
        this.master = gain(this.live ? 0.8 : 1);
        this.spectrum = ctx.createAnalyser();
        this.spectrum.fftSize = 2048;
        this.spectrum.smoothingTimeConstant = 0.78;
        this.glow = ctx.createAnalyser();
        this.glow.fftSize = 256;
        this.glow.smoothingTimeConstant = 0.45;
        this.glow.minDecibels = -90;
        this.glow.maxDecibels = -8;

        this.source.connect(this.level).connect(this.direct);
        this.direct.connect(this.boosted);
        this.direct.connect(this.plain);
        // level -> pitchIn is only connected while effects are engaged (see engage())
        this.pitchIn.connect(this.pitchOut).connect(this.dry);
        const mix = gain(1);
        this.dry.connect(mix);
        for (let i = 0; i < 2; i++) this.send.connect(this.convs[i]).connect(this.wets[i]).connect(mix);
        // output gain sits ahead of both equalizers, so cutting it makes room for boosts and
        // raising it is something the limiter, not the boost relief, has to deal with
        mix.connect(this.trim);
        const through = (chain: BiquadFilterNode[], out: GainNode, sum: GainNode) => {
            let at: AudioNode = this.trim;
            for (const f of chain) at = at.connect(f);
            at.connect(out).connect(sum);
        };
        through(this.eq, this.processed[0], this.boosted);
        through(this.eqCuts, this.processed[1], this.plain);
        // both analysers tap before the volume knob so visuals don't fade with it
        this.boosted.connect(this.spectrum);
        this.boosted.connect(this.glow);
        this.master.connect(ctx.destination);

        this.ready = Promise.all([this.loadStage(), this.loadPitch(), this.loadMeter()]).then(() => undefined);
        this.apply(this.state);
    }

    /** The same chain on an offline context, to measure it with test signals (see `__app` in main.tsx). */
    static async offline(ctx: OfflineAudioContext, source: AudioNode, fx: FxState, levelDb = 0): Promise<AudioGraph> {
        const graph = new AudioGraph(ctx, source);
        await graph.ready;
        graph.levelDb = levelDb;
        graph.level.gain.value = dbToGain(levelDb);
        graph.apply(fx);
        graph.updateStage();
        return graph;
    }

    /**
     * Puts the output stage between the two sums and the volume knob. Nothing reaches the
     * speakers until it (or its stand-in) is connected, so nothing unguarded is ever heard.
     */
    private async loadStage(): Promise<void> {
        const ctx = this.ctx;
        try {
            await ctx.audioWorklet.addModule('limiter-worklet.js');
            const stage = new AudioWorkletNode(ctx, 'output-stage', {
                numberOfInputs: 2,
                numberOfOutputs: 1,
                outputChannelCount: [2],
                channelCount: 2,
                channelCountMode: 'explicit',
            });
            stage.port.onmessage = (e: MessageEvent<{ latency?: number; relief?: number; limit?: number }>) => {
                if (e.data.latency !== undefined) this.latency = e.data.latency;
                else this.onReduction?.({ relief: e.data.relief ?? 0, limit: e.data.limit ?? 0 });
            };
            this.boosted.connect(stage, 0, 0);
            this.plain.connect(stage, 0, 1);
            stage.connect(this.master);
            this.stage = stage;
            this.updateStage();
        } catch (error) {
            // without worklets, the browser's compressor set as a limiter still beats clipping
            console.warn('output stage unavailable, using the built-in compressor', error);
            const stand = ctx.createDynamicsCompressor();
            stand.threshold.value = -1.5;
            stand.knee.value = 0;
            stand.ratio.value = 20;
            stand.attack.value = 0.001;
            stand.release.value = 0.1;
            this.boosted.connect(stand).connect(this.master);
        }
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

    private async loadMeter(): Promise<void> {
        if (!this.live) return;
        try {
            await this.ctx.audioWorklet.addModule('loudness-worklet.js');
            const meter = new AudioWorkletNode(this.ctx, 'loudness-meter', {
                numberOfInputs: 1,
                numberOfOutputs: 1,
                outputChannelCount: [1],
                channelCount: 2,
                channelCountMode: 'explicit',
            });
            meter.port.onmessage = (e: MessageEvent<[number, number]>) => this.onBlock(e.data[0], e.data[1]);
            this.meterPort = meter.port;
            // measures the source, before levelling, effects and volume, so none is undone by it
            this.source.connect(meter);
            // its output is silent; the connection keeps the node pulled every render quantum
            meter.connect(this.ctx.destination);
        } catch (error) {
            console.warn('loudness meter unavailable', error);
        }
    }

    /** Call when a different track starts; picks its starting gain from memory or a typical level. */
    setTrack(id: string | null): void {
        if (id === this.trackId) return;
        this.remember();
        this.trackId = id;
        this.blocks = [];
        this.audible = 0;
        this.peak = 0;
        this.lastSaved = 0;
        this.meterPort?.postMessage('reset');
        this.known = id ? this.loudness.get(id) : undefined;
        this.knownPeak = id ? this.loudness.peak(id) : undefined;
        this.prior = this.known ?? this.loudness.typical();
        this.updateNorm(0.05);
    }

    setNormalize(mode: NormalizeMode): void {
        if (mode === this.normMode) return;
        this.normMode = mode;
        this.updateNorm(0.3);
    }

    private onBlock(meanSquare: number, peak: number): void {
        this.blocks.push(meanSquare);
        if (peak > this.peak) this.peak = peak;
        if (blockLoudness(meanSquare) > -70) this.audible++;
        if (this.blocks.length % 5 === 0) this.updateNorm(1.5);
        if (this.audible - this.lastSaved >= 100) this.remember();
    }

    private measured(): number | null {
        return this.audible >= 30 ? integratedLoudness(this.blocks) : null;
    }

    /** The track's highest peak in dBFS: what was heard this time or remembered, whichever is higher. */
    private peakDb(): number | undefined {
        const peak = Math.max(this.peak, this.knownPeak === undefined ? 0 : dbToGain(this.knownPeak));
        return peak > 0 ? gainToDb(peak) : undefined;
    }

    private updateNorm(tc: number): void {
        // a remembered track keeps its value until much of it has been heard again (it may
        // have been seeked into a quiet part); a new one moves to its measurement over ~15 s
        const heard = this.known === undefined ? this.audible : Math.max(0, this.audible - 300);
        const lufs = estimate(this.prior, this.measured(), heard);
        this.levelDb = gainFor(this.normMode, lufs, this.peakDb());
        this.set(this.level.gain, dbToGain(this.levelDb), tc);
        this.updateStage();
    }

    private remember(): void {
        const m = this.measured();
        if (!this.trackId || m === null || this.audible < 100) return;
        this.loudness.set(this.trackId, m, this.peakDb());
        this.lastSaved = this.audible;
    }

    /**
     * Shaped audio (effects on, or a track turned up) is limited at -1 dBFS with peaks
     * measured between samples. A track played as it is can't exceed what it already
     * was, so the stage only guards full scale and otherwise passes it untouched.
     */
    private updateStage(): void {
        if (!this.stage) return;
        const shaped = this.engaged || this.levelDb > 0;
        const t = this.ctx.currentTime;
        this.stage.parameters.get('ceiling')!.setValueAtTime(shaped ? CEILING_DB : 0, t);
        this.stage.parameters.get('truePeak')!.setValueAtTime(shaped ? 1 : 0, t);
    }

    private pitchRatio(): number {
        return this.state.enabled ? Math.pow(2, this.state.pitch / 12) : 1;
    }

    private sleepTimer: ReturnType<typeof setTimeout> | null = null;

    resume(): void {
        if (this.sleepTimer) clearTimeout(this.sleepTimer);
        this.sleepTimer = null;
        if (this.live && this.live.state !== 'running') this.live.resume().catch(() => {});
    }

    /**
     * Paused for a few seconds: the audio thread stops altogether, so a paused player costs
     * nothing. A quick pause and play doesn't get that far; playing again wakes it first.
     */
    sleepSoon(): void {
        if (!this.live || this.sleepTimer) return;
        this.sleepTimer = setTimeout(() => {
            this.sleepTimer = null;
            if (this.live?.state === 'running') this.live.suspend().catch(() => {});
        }, 5000);
    }

    setVolume(v: number): void {
        // perceptual curve so the slider feels even
        this.ramp(this.master.gain, Math.pow(Math.max(0, Math.min(1, v)), 1.8), 0.02);
    }

    apply(next: FxState): void {
        this.state = next;
        const s = next;
        const ctx = this.ctx;
        const neutral = isNeutral(s);

        if (!this.live) {
            this.engage(!neutral);
        } else if (!neutral) {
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

        BANDS.forEach((band, i) => {
            const db = s[band.gain];
            this.set(this.eq[i].gain, db);
            // the second equalizer is the first with its boosts left out
            this.set(this.eqCuts[i].gain, Math.min(0, db));
            for (const f of [this.eq[i], this.eqCuts[i]]) {
                this.set(f.frequency, s[band.freq], 0.05);
                if (band.q) this.set(f.Q, s[band.q], 0.05);
            }
        });

        const wantVerb = !neutral && s.reverbMix >= 0.005;
        this.set(this.dry.gain, wantVerb ? Math.cos(s.reverbMix * Math.PI * 0.5) : 1);
        if (wantVerb) {
            if (this.verbOffTimer) clearTimeout(this.verbOffTimer);
            this.verbOffTimer = null;
            if (!this.verbOn) {
                // the wets are silent here, so attaching the send can't click
                this.pitchOut.connect(this.send);
                this.verbOn = true;
            }
            if (!this.live) {
                const key = irKey(s, ctx.sampleRate);
                this.convs[0].buffer = this.impulse(key);
                this.irKeys[0] = key;
                this.wets[0].gain.value = this.wetLevel();
            } else {
                if (this.irKeys[this.active]) this.ramp(this.wets[this.active].gain, this.wetLevel());
                this.scheduleImpulse();
            }
        } else {
            this.ramp(this.wets[0].gain, 0);
            this.ramp(this.wets[1].gain, 0);
            if (this.verbOn && !this.verbOffTimer) {
                this.verbOffTimer = setTimeout(() => {
                    this.verbOffTimer = null;
                    if (!this.verbOn || (!isNeutral(this.state) && this.state.reverbMix >= 0.005)) return;
                    this.pitchOut.disconnect(this.send);
                    this.verbOn = false;
                }, 400);
            }
        }
    }

    /** Glides a param to a value; offline there is no time to glide over, so it is set outright. */
    private ramp(param: AudioParam, value: number, tc = 0.03): void {
        if (!this.live) {
            param.value = value;
            return;
        }
        const t = this.ctx.currentTime;
        try {
            param.cancelAndHoldAtTime(t);
            param.setTargetAtTime(value, t, tc);
        } catch {
            param.value = value;
        }
    }

    /** Ramps a param only when its target actually changed. */
    private set(param: AudioParam, value: number, tc = 0.03): void {
        if (this.last.get(param) === value) return;
        this.last.set(param, value);
        this.ramp(param, value, tc);
    }

    /**
     * Crossfades between the direct and processed paths. While bypassed, the effects
     * chain is detached from the input so the worklet, filters and reverb idle.
     */
    private engage(on: boolean): void {
        if (this.idleTimer) clearTimeout(this.idleTimer);
        this.idleTimer = null;
        if (on && !this.chainOn) {
            this.level.connect(this.pitchIn);
            this.chainOn = true;
        }
        if (on !== this.engaged) {
            this.engaged = on;
            this.ramp(this.direct.gain, on ? 0 : 1, 0.02);
            for (const p of this.processed) this.ramp(p.gain, on ? 1 : 0, 0.02);
            this.updateStage();
        }
        if (!on && this.chainOn) {
            this.idleTimer = setTimeout(
                () => {
                    this.idleTimer = null;
                    if (this.engaged || !this.chainOn) return;
                    this.level.disconnect(this.pitchIn);
                    this.chainOn = false;
                },
                this.live ? 400 : 0,
            );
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
            this.ramp(this.wets[this.active].gain, 0, 0.06);
            this.ramp(this.wets[idle].gain, this.wetLevel(), 0.06);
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
