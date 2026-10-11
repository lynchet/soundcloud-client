/* eslint-disable @typescript-eslint/no-explicit-any */
import type { FxEngineStatus, FxState } from './fxTypes';

/**
 * In-page audio engine. Runs in SoundCloud's main world before any of its scripts,
 * via contextBridge.executeInMainWorld, so it must stay fully self-contained:
 * no imports at runtime, no closures over module scope.
 *
 * SoundCloud's player already routes its <audio> element through its own
 * AudioContext (for fades), and createMediaElementSource can only be called once
 * per element. So instead of creating a competing source we hook
 * AudioContext.prototype.createMediaElementSource and splice our chain between the
 * source node SoundCloud gets back and whatever it connects that node to.
 * If SoundCloud never builds a WebAudio graph we route the element ourselves.
 *
 * Speed is plain HTMLMediaElement.playbackRate with preservesPitch toggled, which
 * also works on DRM-protected streams that WebAudio can't touch.
 */
export function fxEngine(initialState: FxState): void {
    const w = window as any;
    if (w.__scrpcFxEngine) return;
    const bridge = w.__scrpcFxBridge;
    const AC = w.AudioContext || w.webkitAudioContext;
    if (!AC || !bridge) return;

    let state: FxState = initialState;
    let spectrumTimer: any = null;
    let scUsesWebAudio = false;
    let directCtx: any = null;
    let lastStatusKey = '';

    const nodeConnect: any = AudioNode.prototype.connect;
    const nodeDisconnect: any = AudioNode.prototype.disconnect;
    const origCreateSource = AC.prototype.createMediaElementSource;
    const origPlay = HTMLMediaElement.prototype.play;
    const rateDesc = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'playbackRate')!;
    const defaultRateDesc = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'defaultPlaybackRate')!;

    const chains = new WeakMap<HTMLMediaElement, any>();
    const media = new Set<HTMLMediaElement>();
    const encrypted = new WeakSet<HTMLMediaElement>();
    const irCache = new WeakMap<any, Map<string, AudioBuffer>>();

    const dbToGain = (db: number) => Math.pow(10, db / 20);

    function isNeutral(s: FxState): boolean {
        if (!s.enabled) return true;
        const eq = [s.bass, s.treble, s.low, s.mid, s.high, s.outputGain];
        return s.reverbMix < 0.005 && Math.abs(s.pitch) < 0.01 && eq.every((g) => Math.abs(g) < 0.05);
    }

    // ---------- pitch shifter ----------
    // Shifts the key without touching speed. Two read heads sweep through a short delay
    // line at the pitch ratio and crossfade with complementary sin^2 windows, so their
    // gains always sum to 1. At ratio 1 it fades back to the untouched input, which
    // also hides the shifter's ~25 ms latency when it isn't in use.
    const PITCH_WORKLET = `
        class ScrpcPitch extends AudioWorkletProcessor {
            static get parameterDescriptors() {
                return [{ name: 'ratio', defaultValue: 1, minValue: 0.25, maxValue: 4, automationRate: 'k-rate' }];
            }
            constructor() {
                super();
                this.mask = 16383;
                this.bufs = [new Float32Array(16384), new Float32Array(16384)];
                this.w = 0;
                this.phase = 0;
                this.mix = 0;
                this.win = Math.round(sampleRate * 0.045);
                this.minD = 48;
            }
            read(b, pos) {
                const i = Math.floor(pos);
                const f = pos - i;
                const a = b[i & this.mask];
                return a + (b[(i + 1) & this.mask] - a) * f;
            }
            process(inputs, outputs, params) {
                const input = inputs[0];
                const output = outputs[0];
                const ratio = params.ratio[0];
                const target = Math.abs(ratio - 1) < 1e-4 ? 0 : 1;
                const n = output[0].length;
                const W = this.win;
                const step = (1 - ratio) / W;
                for (let i = 0; i < n; i++) {
                    this.mix += (target - this.mix) * 0.002;
                    let p0 = this.phase + step;
                    p0 -= Math.floor(p0);
                    this.phase = p0;
                    const p1 = p0 < 0.5 ? p0 + 0.5 : p0 - 0.5;
                    const s0 = Math.sin(Math.PI * p0);
                    const g0 = s0 * s0;
                    const d0 = this.minD + p0 * W;
                    const d1 = this.minD + p1 * W;
                    for (let c = 0; c < output.length; c++) {
                        const src = input[c] || input[0];
                        const x = src ? src[i] : 0;
                        const b = this.bufs[c] || (this.bufs[c] = new Float32Array(16384));
                        b[this.w] = x;
                        if (this.mix < 1e-4) {
                            output[c][i] = x;
                            continue;
                        }
                        const shifted = this.read(b, this.w - d0) * g0 + this.read(b, this.w - d1) * (1 - g0);
                        output[c][i] = x + (shifted - x) * this.mix;
                    }
                    this.w = (this.w + 1) & this.mask;
                }
                return true;
            }
        }
        registerProcessor('scrpc-pitch', ScrpcPitch);
    `;
    const workletUrl = URL.createObjectURL(new Blob([PITCH_WORKLET], { type: 'text/javascript' }));
    const workletReady = new WeakMap<any, Promise<boolean>>();

    function loadPitchWorklet(ctx: any): Promise<boolean> {
        let ready = workletReady.get(ctx);
        if (!ready) {
            ready = ctx.audioWorklet
                ? ctx.audioWorklet.addModule(workletUrl).then(
                      () => true,
                      (error: unknown) => {
                          console.warn('[scrpc-fx] pitch shifter unavailable', error);
                          return false;
                      },
                  )
                : Promise.resolve(false);
            workletReady.set(ctx, ready as Promise<boolean>);
        }
        return ready as Promise<boolean>;
    }

    function pitchRatio(s: FxState): number {
        return s.enabled ? Math.pow(2, s.pitch / 12) : 1;
    }

    // Boosts push peaks past full scale. A brickwall compressor pulled the whole mix down
    // to make room (bass up = everything quieter), and pre-attenuating did the same thing
    // up front. Instead, a soft clipper: untouched below ~80% of full scale, then a tanh
    // knee that rounds peaks off. Loudness stays, and boosted bass gets a little warmth.
    let clipCurve: Float32Array | null = null;
    function softClipCurve(): Float32Array {
        if (clipCurve) return clipCurve;
        const n = 8192;
        const range = 2; // the shaper sees input scaled by 1/range
        const knee = 0.8;
        clipCurve = new Float32Array(n);
        for (let i = 0; i < n; i++) {
            const a = ((i / (n - 1)) * 2 - 1) * range;
            const m = Math.abs(a);
            const y = m <= knee ? m : knee + (1 - knee) * Math.tanh((m - knee) / (1 - knee));
            clipCurve[i] = Math.sign(a) * y;
        }
        return clipCurve;
    }

    function desiredRate(): number {
        return state.enabled ? state.speed : 1;
    }

    // cancelAndHold keeps rapid slider updates from stacking automation events
    function ramp(param: AudioParam, value: number, ctx: any, tc = 0.03): void {
        const t = ctx.currentTime;
        try {
            if (typeof (param as any).cancelAndHoldAtTime === 'function') (param as any).cancelAndHoldAtTime(t);
            else {
                param.cancelScheduledValues(t);
                param.setValueAtTime(param.value, t);
            }
            param.setTargetAtTime(value, t, tc);
        } catch {
            param.value = value;
        }
    }

    // ---------- reverb impulse ----------
    // Size, tone and pre-delay are baked into the impulse, so changing them never touches
    // a convolver that's audible: the new impulse goes into the idle one of two convolvers
    // and they crossfade. Assigning ConvolverNode.buffer on a playing node makes Chrome
    // output silence while it rebuilds its FFT partitions, which was the stutter.

    function irKey(s: FxState, rate: number): string {
        return [
            Math.round(s.reverbDecay * 10),
            Math.round(s.reverbTone * 20),
            Math.round(s.reverbPreDelay / 2),
            rate,
        ].join('|');
    }

    function impulseFor(ctx: any, s: FxState): AudioBuffer {
        const key = irKey(s, ctx.sampleRate);
        let cache = irCache.get(ctx);
        if (!cache) irCache.set(ctx, (cache = new Map()));
        const hit = cache.get(key);
        if (hit) return hit;

        const rate = ctx.sampleRate;
        const decay = Math.round(s.reverbDecay * 10) / 10;
        const pre = Math.floor((rate * Math.round(s.reverbPreDelay / 2) * 2) / 1000);
        const tail = Math.max(1, Math.floor(rate * decay));
        const toneBase = 0.12 + (Math.round(s.reverbTone * 20) / 20) * 0.8;
        const fadeIn = Math.floor(rate * 0.004);
        const buffer = ctx.createBuffer(2, pre + tail, rate);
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
                // highs die faster than lows; tone sets how bright the tail starts
                lp += Math.max(0.02, toneBase * (1 - t * 0.85)) * (noise - lp);
                // -60 dB at the end of the tail
                data[pre + i] = lp * Math.exp(-6.9 * t) * (i < fadeIn ? i / fadeIn : 1);
            }
        }
        if (cache.size > 6) cache.delete(cache.keys().next().value as string);
        cache.set(key, buffer);
        return buffer;
    }

    function wetLevel(): number {
        return Math.sin(state.reverbMix * Math.PI * 0.5) * 1.15;
    }

    function scheduleImpulse(c: any): void {
        if (c.irTimer) return;
        const first = !c.irKeys[c.active];
        const wait = Math.max(first ? 0 : 120, (c.fadeUntil - c.ctx.currentTime) * 1000);
        c.irTimer = setTimeout(() => {
            c.irTimer = null;
            if (!c.verbOn) return;
            const key = irKey(state, c.ctx.sampleRate);
            if (key === c.irKeys[c.active]) return;
            if (c.ctx.currentTime < c.fadeUntil) return scheduleImpulse(c);

            const idle = 1 - c.active;
            c.convs[idle].buffer = impulseFor(c.ctx, state);
            c.irKeys[idle] = key;
            ramp(c.wets[c.active].gain, 0, c.ctx, 0.06);
            ramp(c.wets[idle].gain, wetLevel(), c.ctx, 0.06);
            c.active = idle;
            c.fadeUntil = c.ctx.currentTime + 0.35;
            // the slider may have moved again while this one was loading
            if (irKey(state, c.ctx.sampleRate) !== key) scheduleImpulse(c);
        }, wait);
    }

    // ---------- chain ----------
    //   input -> direct ---------------------------------------------------> output -> analyser
    //     \---> bass > low > mid > high > treble -+-> dry --> sum > softclip > processed -/
    //                                             \-> send > convA/B > wetA/B -/
    // Bypass is a crossfade between `direct` and `processed`, never a reconnect, so
    // toggling effects or crossing "flat" doesn't click.

    function createChain(ctx: any, el: HTMLMediaElement, route: 'soundcloud' | 'direct'): any {
        const make = (type: BiquadFilterType, freq: number, q?: number) => {
            const f = ctx.createBiquadFilter();
            f.type = type;
            f.frequency.value = freq;
            if (q !== undefined) f.Q.value = q;
            return f;
        };
        const gain = (v: number) => {
            const g = ctx.createGain();
            g.gain.value = v;
            return g;
        };

        const c: any = {
            ctx,
            el,
            route,
            source: null,
            input: gain(1),
            direct: gain(1),
            pitchIn: gain(1),
            pitchOut: gain(1),
            pitchNode: null,
            bass: make('lowshelf', state.bassFreq),
            low: make('peaking', state.lowFreq, state.lowQ),
            mid: make('peaking', state.midFreq, state.midQ),
            high: make('peaking', state.highFreq, state.highQ),
            treble: make('highshelf', state.trebleFreq),
            dry: gain(1),
            send: gain(1),
            convs: [ctx.createConvolver(), ctx.createConvolver()],
            wets: [gain(0), gain(0)],
            sum: gain(1),
            clipIn: gain(0.5),
            clipper: ctx.createWaveShaper(),
            processed: gain(0),
            output: gain(1),
            analyser: ctx.createAnalyser(),
            active: 0,
            irKeys: ['', ''],
            irTimer: null,
            fadeUntil: 0,
            verbOn: false,
            verbOffTimer: null,
        };

        c.clipper.curve = softClipCurve();
        c.clipper.oversample = '4x';
        c.analyser.fftSize = 2048;
        c.analyser.smoothingTimeConstant = 0.78;

        const link = (a: any, b: any) => nodeConnect.call(a, b);
        link(c.input, c.direct);
        link(c.direct, c.output);
        link(c.input, c.pitchIn);
        link(c.pitchIn, c.pitchOut);
        link(c.pitchOut, c.bass);
        link(c.bass, c.low);
        link(c.low, c.mid);
        link(c.mid, c.high);
        link(c.high, c.treble);
        link(c.treble, c.dry);
        link(c.dry, c.sum);
        for (let i = 0; i < 2; i++) {
            link(c.send, c.convs[i]);
            link(c.convs[i], c.wets[i]);
            link(c.wets[i], c.sum);
        }
        link(c.sum, c.clipIn);
        link(c.clipIn, c.clipper);
        link(c.clipper, c.processed);
        link(c.processed, c.output);
        link(c.output, c.analyser);

        // the worklet loads asynchronously; splice it in once it's there
        loadPitchWorklet(ctx).then((ok) => {
            if (!ok || c.pitchNode) return;
            try {
                const node = new AudioWorkletNode(ctx, 'scrpc-pitch', {
                    numberOfInputs: 1,
                    numberOfOutputs: 1,
                    outputChannelCount: [2],
                    channelCount: 2,
                    channelCountMode: 'explicit',
                });
                node.parameters.get('ratio')!.value = pitchRatio(state);
                nodeDisconnect.call(c.pitchIn, c.pitchOut);
                nodeConnect.call(c.pitchIn, node);
                nodeConnect.call(node, c.pitchOut);
                c.pitchNode = node;
                reportStatus();
            } catch (error) {
                console.warn('[scrpc-fx] could not create pitch shifter', error);
            }
        });

        applyChain(c);
        return c;
    }

    function applyChain(c: any): void {
        const s = state;
        const ctx = c.ctx;
        const neutral = isNeutral(s);

        ramp(c.direct.gain, neutral ? 1 : 0, ctx, 0.02);
        ramp(c.processed.gain, neutral ? 0 : dbToGain(s.outputGain), ctx, 0.02);

        if (c.pitchNode) c.pitchNode.parameters.get('ratio').setValueAtTime(pitchRatio(s), ctx.currentTime);

        ramp(c.bass.gain, s.bass, ctx);
        ramp(c.bass.frequency, s.bassFreq, ctx, 0.05);
        ramp(c.low.gain, s.low, ctx);
        ramp(c.low.frequency, s.lowFreq, ctx, 0.05);
        ramp(c.low.Q, s.lowQ, ctx, 0.05);
        ramp(c.mid.gain, s.mid, ctx);
        ramp(c.mid.frequency, s.midFreq, ctx, 0.05);
        ramp(c.mid.Q, s.midQ, ctx, 0.05);
        ramp(c.high.gain, s.high, ctx);
        ramp(c.high.frequency, s.highFreq, ctx, 0.05);
        ramp(c.high.Q, s.highQ, ctx, 0.05);
        ramp(c.treble.gain, s.treble, ctx);
        ramp(c.treble.frequency, s.trebleFreq, ctx, 0.05);

        const wantVerb = !neutral && s.reverbMix >= 0.005;
        ramp(c.dry.gain, wantVerb ? Math.cos(s.reverbMix * Math.PI * 0.5) : 1, ctx);

        if (wantVerb) {
            if (c.verbOffTimer) {
                clearTimeout(c.verbOffTimer);
                c.verbOffTimer = null;
            }
            if (!c.verbOn) {
                // wets are silent here, so attaching the send can't click
                nodeConnect.call(c.treble, c.send);
                c.verbOn = true;
            }
            if (c.irKeys[c.active]) ramp(c.wets[c.active].gain, wetLevel(), ctx);
            scheduleImpulse(c);
        } else {
            ramp(c.wets[0].gain, 0, ctx);
            ramp(c.wets[1].gain, 0, ctx);
            // detach once the tail has faded so the convolvers stop burning CPU
            if (c.verbOn && !c.verbOffTimer) {
                c.verbOffTimer = setTimeout(() => {
                    c.verbOffTimer = null;
                    if (!c.verbOn || (!isNeutral(state) && state.reverbMix >= 0.005)) return;
                    nodeDisconnect.call(c.treble, c.send);
                    c.verbOn = false;
                }, 400);
            }
        }
    }

    // ---------- splice into SoundCloud's graph ----------

    AC.prototype.createMediaElementSource = function (this: any, el: HTMLMediaElement) {
        scUsesWebAudio = true;
        const existing = chains.get(el);
        if (existing) {
            if (existing.ctx === this) return existing.source;
            // We already routed this element in our own context. Hand back an inert
            // node so SoundCloud's graph setup still succeeds; audio keeps flowing through ours.
            return this.createGain();
        }

        loadPitchWorklet(this);
        const source = origCreateSource.call(this, el);
        const chain = createChain(this, el, 'soundcloud');
        chain.source = source;
        nodeConnect.call(source, chain.input);

        source.connect = function (...args: any[]) {
            return nodeConnect.apply(chain.output, args);
        };
        source.disconnect = function (...args: any[]) {
            const result = nodeDisconnect.apply(chain.output, args);
            if (args.length === 0) nodeConnect.call(chain.output, chain.analyser);
            return result;
        };

        chains.set(el, chain);
        track(el);
        reportStatus();
        return source;
    };

    // ---------- own graph when SoundCloud doesn't use WebAudio ----------

    function routability(el: HTMLMediaElement): string | null {
        if ((el as any).mediaKeys || encrypted.has(el)) return 'Protected stream, only speed applies';
        const src = el.currentSrc || el.src || '';
        if (src.startsWith('blob:') || src.startsWith(location.origin) || el.crossOrigin !== null) return null;
        return 'This stream can only be sped up or slowed';
    }

    function maybeRouteDirect(el: HTMLMediaElement): void {
        if (chains.has(el) || scUsesWebAudio || isNeutral(state) || el.paused) return;
        if (routability(el)) {
            reportStatus();
            return;
        }
        try {
            if (!directCtx) directCtx = new AC({ latencyHint: 'playback' });
            const source = origCreateSource.call(directCtx, el);
            const chain = createChain(directCtx, el, 'direct');
            chain.source = source;
            nodeConnect.call(source, chain.input);
            nodeConnect.call(chain.output, directCtx.destination);
            chains.set(el, chain);
            if (directCtx.state === 'suspended') directCtx.resume().catch(() => {});
        } catch (error) {
            console.warn('[scrpc-fx] could not route media element', error);
        }
        reportStatus();
    }

    // ---------- speed ----------

    // Every playbackRate change re-primes Chrome's time-stretcher, so dragging the speed
    // slider at 60 updates/s sounded choppy. Apply at most ~11 times a second.
    let appliedRate = desiredRate();
    let rateTimer: any = null;
    let rateDirty = false;

    function scheduleRate(): void {
        if (rateTimer) {
            rateDirty = true;
            return;
        }
        appliedRate = desiredRate();
        for (const el of media) applyRate(el);
        rateTimer = setTimeout(() => {
            rateTimer = null;
            if (rateDirty) {
                rateDirty = false;
                scheduleRate();
            }
        }, 90);
    }

    function applyRate(el: HTMLMediaElement): void {
        const rate = appliedRate;
        const keepPitch = !(state.enabled && state.pitchFollowsSpeed);
        try {
            if ((el as any).preservesPitch !== keepPitch) (el as any).preservesPitch = keepPitch;
            if (Math.abs(defaultRateDesc.get!.call(el) - rate) > 0.001) defaultRateDesc.set!.call(el, rate);
            if (Math.abs(rateDesc.get!.call(el) - rate) > 0.001) rateDesc.set!.call(el, rate);
        } catch {
            /* element not ready */
        }
    }

    // SoundCloud resets playbackRate to 1 whenever it (re)initialises an element
    Object.defineProperty(HTMLMediaElement.prototype, 'playbackRate', {
        configurable: true,
        enumerable: rateDesc.enumerable,
        get: rateDesc.get,
        set(this: HTMLMediaElement, value: number) {
            if (this instanceof HTMLAudioElement && media.has(this)) value = appliedRate;
            rateDesc.set!.call(this, value);
        },
    });

    function track(el: HTMLMediaElement): void {
        if (!(el instanceof HTMLAudioElement) || media.has(el)) return;
        if (media.size >= 8) {
            const oldest = media.values().next().value;
            if (oldest) media.delete(oldest);
        }
        media.add(el);
        el.addEventListener('encrypted', () => {
            encrypted.add(el);
            reportStatus();
        });
        el.addEventListener('ratechange', () => {
            if (Math.abs(rateDesc.get!.call(el) - appliedRate) > 0.001) applyRate(el);
        });
        el.addEventListener('loadedmetadata', () => applyRate(el));
        el.addEventListener('playing', () => {
            applyRate(el);
            setTimeout(() => maybeRouteDirect(el), 700);
            reportStatus();
        });
        el.addEventListener('pause', reportStatus);
        applyRate(el);
    }

    HTMLMediaElement.prototype.play = function (this: HTMLMediaElement, ...args: any[]) {
        track(this);
        applyRate(this);
        return (origPlay as any).apply(this, args);
    };

    // ---------- status + spectrum ----------

    function activeElement(): HTMLMediaElement | null {
        let fallback: HTMLMediaElement | null = null;
        for (const el of media) {
            if (!el.paused) return el;
            if (chains.has(el)) fallback = el;
        }
        return fallback;
    }

    function reportStatus(): void {
        const el = activeElement();
        const chain = el ? chains.get(el) : null;
        const status: FxEngineStatus = {
            route: chain ? chain.route : 'none',
            playing: !!el && !el.paused,
        };
        if (!chain && el && !isNeutral(state)) {
            status.reason = routability(el) || (scUsesWebAudio ? 'Waiting for the player…' : undefined);
        }
        const key = JSON.stringify(status);
        if (key === lastStatusKey) return;
        lastStatusKey = key;
        try {
            bridge.status(status);
        } catch {
            /* bridge gone during unload */
        }
    }

    const BANDS = 48;
    let freqData: Uint8Array | null = null;
    function sampleSpectrum(): void {
        const el = activeElement();
        const chain = el && !el.paused ? chains.get(el) : null;
        if (!chain) {
            bridge.spectrum(null);
            return;
        }
        const analyser = chain.analyser;
        if (!freqData || freqData.length !== analyser.frequencyBinCount) {
            freqData = new Uint8Array(analyser.frequencyBinCount);
        }
        analyser.getByteFrequencyData(freqData);
        const nyquist = chain.ctx.sampleRate / 2;
        const out = new Array(BANDS);
        const lo = Math.log(30);
        const hi = Math.log(16000);
        for (let b = 0; b < BANDS; b++) {
            const f0 = Math.exp(lo + ((hi - lo) * b) / BANDS);
            const f1 = Math.exp(lo + ((hi - lo) * (b + 1)) / BANDS);
            const i0 = Math.floor((f0 / nyquist) * freqData.length);
            const i1 = Math.max(i0 + 1, Math.ceil((f1 / nyquist) * freqData.length));
            let peak = 0;
            for (let i = i0; i < i1 && i < freqData.length; i++) if (freqData[i] > peak) peak = freqData[i];
            out[b] = peak;
        }
        bridge.spectrum(out);
    }

    bridge.onSpectrum((enabled: boolean) => {
        if (enabled && !spectrumTimer) spectrumTimer = setInterval(sampleSpectrum, 40);
        if (!enabled && spectrumTimer) {
            clearInterval(spectrumTimer);
            spectrumTimer = null;
        }
    });

    bridge.onState((next: FxState) => {
        const rateChanged = next.speed !== state.speed || next.enabled !== state.enabled;
        const pitchChanged = next.pitchFollowsSpeed !== state.pitchFollowsSpeed;
        state = next;
        if (rateChanged) scheduleRate();
        for (const el of media) {
            if (pitchChanged) applyRate(el);
            const chain = chains.get(el);
            if (chain) applyChain(chain);
            else maybeRouteDirect(el);
        }
        reportStatus();
    });

    // Output level of the active chain, for diagnosing dropouts from devtools
    const probeBuf = new Float32Array(2048);
    w.__scrpcFxEngine = {
        version: 2,
        level(): number | null {
            const el = activeElement();
            const chain = el ? chains.get(el) : null;
            if (!chain) return null;
            chain.analyser.getFloatTimeDomainData(probeBuf);
            let sum = 0;
            for (let i = 0; i < probeBuf.length; i++) sum += probeBuf[i] * probeBuf[i];
            return Math.sqrt(sum / probeBuf.length);
        },
    };
}
