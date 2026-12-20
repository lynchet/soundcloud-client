import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { fileURLToPath } from 'node:url';

const SR = 48000;
const CEILING = Math.pow(10, -1 / 20);

interface Stage {
    process(inputs: Float32Array[][], outputs: Float32Array[][], params: Record<string, Float32Array>): boolean;
}
type Report = { relief: number; limit: number };

function load(): { make: () => Stage; messages: Record<string, number>[] } {
    let cls: (new () => Stage) | null = null;
    const messages: Record<string, number>[] = [];
    const source = readFileSync(fileURLToPath(new URL('./limiter-worklet.js', import.meta.url)), 'utf8');
    runInNewContext(source, {
        sampleRate: SR,
        AudioWorkletProcessor: class {
            port = { postMessage: (m: Record<string, number>) => messages.push(m), onmessage: null };
        },
        registerProcessor: (_name: string, c: new () => Stage) => (cls = c),
    });
    return { make: () => new cls!(), messages };
}

type Stereo = [Float32Array, Float32Array];
const both = (x: Float32Array): Stereo => [x, x];

/**
 * Runs audio through the stage. `boosted` is what the equalizer produced, `plain` the same
 * without its boosts (leave it out when there are none). The output is trimmed by the
 * stage's delay so it lines up with the input.
 */
function run(
    boosted: Stereo,
    plain: Stereo | null = null,
    opts: { ceiling?: number; truePeak?: number } = {},
): { out: Stereo; reports: Report[]; latency: number } {
    const { make, messages } = load();
    const stage = make();
    const latency = Math.round(messages.find((m) => 'latency' in m)!.latency * SR);
    const n = boosted[0].length + latency;
    const pad = (x: Float32Array) => {
        const p = new Float32Array(Math.ceil(n / 128) * 128);
        p.set(x);
        return p;
    };
    const ins = boosted.map(pad);
    const plains = plain ? plain.map(pad) : null;
    const outs: Stereo = [new Float32Array(ins[0].length), new Float32Array(ins[0].length)];
    const params = {
        ceiling: new Float32Array([opts.ceiling ?? -1]),
        truePeak: new Float32Array([opts.truePeak ?? 1]),
    };
    for (let i = 0; i < ins[0].length; i += 128) {
        const block = (x: Float32Array) => x.subarray(i, i + 128);
        stage.process([ins.map(block), plains ? plains.map(block) : []], [outs.map(block)], params);
    }
    const trim = (x: Float32Array) => x.subarray(latency, latency + boosted[0].length);
    return {
        out: [trim(outs[0]), trim(outs[1])],
        reports: messages.filter((m) => 'limit' in m) as Report[],
        latency,
    };
}

const sine = (freq: number, amp: number, seconds: number, phase = 0) =>
    Float32Array.from(
        { length: Math.round(SR * seconds) },
        (_, i) => amp * Math.sin((2 * Math.PI * freq * i) / SR + phase),
    );

const add = (...xs: Float32Array[]) => Float32Array.from(xs[0], (_, i) => xs.reduce((s, x) => s + x[i], 0));

const peak = (x: Float32Array) => x.reduce((p, v) => Math.max(p, Math.abs(v)), 0);

/** Seeded noise in -1..1, so failures repeat. */
function noise(seconds: number, amp: number, seed = 1): Float32Array {
    let s = seed;
    return Float32Array.from({ length: Math.round(SR * seconds) }, () => {
        s ^= s << 13;
        s ^= s >>> 17;
        s ^= s << 5;
        return amp * (((s >>> 0) / 4294967296) * 2 - 1);
    });
}

/** Peak including between samples: 8 points per sample from a long Hann-windowed sinc. */
function truePeak(x: Float32Array): number {
    const half = 32;
    let top = 0;
    for (let i = half; i < x.length - half; i++) {
        for (let f = 0; f < 8; f++) {
            const frac = f / 8;
            let v = 0;
            if (f === 0) v = x[i];
            else
                for (let k = -half + 1; k <= half; k++) {
                    const u = k - frac;
                    const win = 0.5 + 0.5 * Math.cos((Math.PI * u) / half);
                    v += x[i + k] * (Math.sin(Math.PI * u) / (Math.PI * u)) * win;
                }
            top = Math.max(top, Math.abs(v));
        }
    }
    return top;
}

/** Amplitude of the sinusoid at `freq` in x, and how far everything else sits below it (dB). */
function tone(x: Float32Array, freq: number): { amp: number; purity: number } {
    const w = (2 * Math.PI * freq) / SR;
    let ss = 0,
        cc = 0,
        sc = 0,
        xs = 0,
        xc = 0;
    for (let i = 0; i < x.length; i++) {
        const s = Math.sin(w * i);
        const c = Math.cos(w * i);
        ss += s * s;
        cc += c * c;
        sc += s * c;
        xs += x[i] * s;
        xc += x[i] * c;
    }
    const det = ss * cc - sc * sc;
    const a = (xs * cc - xc * sc) / det;
    const b = (xc * ss - xs * sc) / det;
    let fit = 0,
        rest = 0;
    for (let i = 0; i < x.length; i++) {
        const y = a * Math.sin(w * i) + b * Math.cos(w * i);
        fit += y * y;
        rest += (x[i] - y) ** 2;
    }
    return { amp: Math.hypot(a, b), purity: 10 * Math.log10(fit / Math.max(rest, 1e-30)) };
}

const db = (ratio: number) => 20 * Math.log10(ratio);

describe('output stage: limiter', () => {
    it('is a plain delay while the signal is under the ceiling', () => {
        // a chord that reaches 0.85 (the ceiling is 0.89), and quiet noise on the other side
        const left = add(sine(110, 0.4, 0.3), sine(440, 0.25, 0.3, 1), sine(3520, 0.2, 0.3, 2));
        const right = noise(0.3, 0.25, 11);
        expect(peak(left)).toBeGreaterThan(0.8);
        const { out, reports, latency } = run([left, right]);
        expect(out[0]).toEqual(left);
        expect(out[1]).toEqual(right);
        expect(latency).toBeLessThan(SR * 0.012);
        expect(reports).toEqual([]);
    });

    it('treats full-band noise by its real peaks, which sit well above its samples', () => {
        const x = noise(0.3, 0.6, 7);
        expect(peak(x)).toBeLessThan(CEILING);
        expect(truePeak(x)).toBeGreaterThan(CEILING);
        const out = run(both(x)).out[0].subarray(SR * 0.05);
        // noise up to the Nyquist frequency is the hardest thing to measure between samples;
        // the 4x estimate may read it up to half a dB low, which the 1 dB ceiling absorbs
        expect(db(truePeak(out) / CEILING)).toBeLessThan(0.6);
        expect(truePeak(out)).toBeLessThan(1);
    });

    it.each([
        ['noise 12 dB over', () => noise(0.5, 3.6, 3)],
        ['a 50 Hz tone 10 dB over', () => sine(50, 2.8, 0.5)],
        ['a 10 kHz tone 7 dB over', () => sine(10000, 2, 0.3)],
        [
            'a tone that jumps 14 dB over without warning',
            () => Float32Array.from(sine(1000, 4.5, 0.4), (v, i) => (i < SR * 0.1 || i > SR * 0.25 ? v * 0.02 : v)),
        ],
        [
            'single-sample spikes',
            () => Float32Array.from({ length: SR * 0.3 }, (_, i) => (i % 1777 === 0 ? (i % 2 ? -5 : 5) : 0)),
        ],
    ])('keeps %s under the ceiling', (_name, make) => {
        const { out } = run(both(make()));
        expect(peak(out[0])).toBeLessThanOrEqual(CEILING * 1.000001);
    });

    it('holds peaks that only exist between samples', () => {
        // a quarter-rate tone sampled 45 degrees off its crests: samples reach 0.85, the wave 1.2
        const x = sine(SR / 4, 1.2, 0.2, Math.PI / 4);
        expect(peak(x)).toBeLessThan(CEILING);
        expect(truePeak(x)).toBeGreaterThan(1.19);
        const limited = run(both(x)).out[0].subarray(SR * 0.05);
        expect(db(truePeak(limited) / CEILING)).toBeLessThan(0.1);
        // with inter-sample measuring off, the samples are already legal and nothing happens
        expect(run(both(x), null, { truePeak: 0 }).out[0]).toEqual(x);
    });

    it('turns bass down without reshaping it', () => {
        // 12 dB over at 40 Hz: the gain has to sit still across the cycle or the wave distorts
        const out = run(both(sine(40, 3.55, 1.5))).out[0].subarray(SR * 0.5);
        const { amp, purity } = tone(out, 40);
        expect(db(amp / CEILING)).toBeGreaterThan(-0.05);
        expect(db(amp / CEILING)).toBeLessThan(0.001);
        expect(purity).toBeGreaterThan(70);
    });

    it('lets go again about a tenth of a second after the peak has passed', () => {
        const x = Float32Array.from(sine(1000, 2, 1), (v, i) => (i < SR * 0.3 ? v : v * 0.1));
        const out = run(both(x)).out[0];
        const level = (from: number) => tone(out.subarray(SR * from, SR * (from + 0.02)), 1000).amp / 0.2;
        expect(db(level(0.305))).toBeLessThan(-6); // still held right after
        expect(db(level(0.75))).toBeGreaterThan(-0.3); // back to full level
    });

    it('moves both channels together so the stereo image stays put', () => {
        const { out } = run([sine(1000, 2, 0.6), sine(300, 0.1, 0.6)]);
        const hot = tone(out[0].subarray(SR * 0.3), 1000).amp / 2;
        const quiet = tone(out[1].subarray(SR * 0.3), 300).amp / 0.1;
        expect(db(quiet / hot)).toBeCloseTo(0, 1);
    });

    it('leaves full-scale audio alone when asked only to guard full scale', () => {
        const square = Float32Array.from({ length: SR * 0.2 }, (_, i) => (Math.floor(i / 60) % 2 ? 1 : -1));
        const guard = { ceiling: 0, truePeak: 0 };
        expect(run(both(square), null, guard).out[0]).toEqual(square);
        const over = Float32Array.from(square, (v) => v * 1.5);
        expect(peak(run(both(over), null, guard).out[0])).toBeLessThanOrEqual(1.000001);
    });
});

describe('output stage: boost relief', () => {
    // a song with bass and a melody, and the same song with its bass boosted 12 dB
    const bass = sine(60, 0.5, 1.5);
    const melody = sine(1000, 0.2, 1.5);
    const plain = add(bass, melody);
    const boosted = add(
        Float32Array.from(bass, (v) => v * 4),
        melody,
    );
    const steady = (x: Float32Array) => x.subarray(SR * 0.5);

    it('gives bass back instead of turning the melody down', () => {
        const { out, reports } = run(both(boosted), both(plain));
        expect(peak(out[0])).toBeLessThanOrEqual(CEILING * 1.000001);
        // the melody is as loud as it was going in
        expect(db(tone(steady(out[0]), 1000).amp / 0.2)).toBeGreaterThan(-0.3);
        // and there is still more bass than without the boost: as much as fits
        const bassOut = tone(steady(out[0]), 60).amp;
        expect(bassOut).toBeGreaterThan(0.5 * 1.3);
        expect(reports.some((r) => r.relief > 0.5)).toBe(true);
        expect(Math.max(...reports.map((r) => r.limit))).toBeLessThan(0.5);
    });

    it('would otherwise have ducked the melody by more than 6 dB', () => {
        const { out } = run(both(boosted));
        expect(db(tone(steady(out[0]), 1000).amp / 0.2)).toBeLessThan(-6);
    });

    it('keeps the eased bass a clean tone', () => {
        const { out } = run(both(boosted), both(plain));
        const residue = Float32Array.from(steady(out[0]), (v, i) => v - steady(melody)[i]);
        expect(tone(residue, 60).purity).toBeGreaterThan(55);
    });

    it('applies the whole boost when it fits', () => {
        const small = Float32Array.from(boosted, (v) => v * 0.25);
        const smallPlain = Float32Array.from(plain, (v) => v * 0.25);
        const { out, reports } = run(both(small), both(smallPlain));
        expect(out[0]).toEqual(small);
        expect(reports).toEqual([]);
    });

    it('hands over to the limiter once the whole boost is given back and it still is not enough', () => {
        const loud = sine(200, 1.6, 1);
        const { out, reports } = run(both(add(loud, sine(60, 1, 1))), both(loud));
        expect(peak(out[0])).toBeLessThanOrEqual(CEILING * 1.000001);
        expect(reports.some((r) => r.relief > 0.95)).toBe(true);
        expect(reports.some((r) => r.limit > 4)).toBe(true);
    });
});
