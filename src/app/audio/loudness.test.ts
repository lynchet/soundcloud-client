import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { fileURLToPath } from 'node:url';
import { LoudnessCache, estimate, gainFor, integratedLoudness, MAX_BOOST, MAX_CUT } from './loudness';

const SR = 48000;
/** the peaks the meter posted during the last `meter()` call */
const peaks: number[] = [];

/** Runs the meter worklet over stereo audio and returns the 400 ms block mean squares it posts. */
function meter(left: Float32Array, right: Float32Array = left): number[] {
    let Cls:
        | (new () => { port: { postMessage(v: [number, number]): void }; process(i: Float32Array[][]): boolean })
        | null = null;
    const blocks: number[] = [];
    peaks.length = 0;
    const source = readFileSync(fileURLToPath(new URL('../loudness-worklet.js', import.meta.url)), 'utf8');
    runInNewContext(source, {
        sampleRate: SR,
        AudioWorkletProcessor: class {
            port = { postMessage: (v: [number, number]) => (blocks.push(v[0]), peaks.push(v[1])), onmessage: null };
        },
        registerProcessor: (_n: string, c: typeof Cls) => (Cls = c),
    });
    const m = new Cls!();
    for (let i = 0; i < left.length; i += 128) m.process([[left.subarray(i, i + 128), right.subarray(i, i + 128)]]);
    return blocks;
}

const sine = (freq: number, amp: number, seconds: number) =>
    Float32Array.from({ length: SR * seconds }, (_, i) => amp * Math.sin((2 * Math.PI * freq * i) / SR));

describe('loudness meter', () => {
    it('reads a 1 kHz tone at -20 dBFS on both channels as -20 LUFS', () => {
        const l = integratedLoudness(meter(sine(1000, 0.1, 3)))!;
        expect(l).toBeCloseTo(-20, 1);
    });

    it('reads a full-scale 1 kHz tone on one channel as -3 LUFS (the BS.1770 reference)', () => {
        const l = integratedLoudness(meter(sine(1000, 1, 3), new Float32Array(SR * 3)))!;
        expect(l).toBeCloseTo(-3.01, 1);
    });

    it('weighs deep bass less than mids, as the ear does', () => {
        const bass = integratedLoudness(meter(sine(30, 0.1, 3)))!;
        expect(bass).toBeLessThan(-21);
    });

    it('ignores silence when integrating', () => {
        const tone = sine(1000, 0.1, 3);
        const withGap = new Float32Array(SR * 9);
        withGap.set(tone, 0);
        withGap.set(tone, SR * 6);
        // without gating the 3 s of silence would read about 1.8 dB low; what remains is the few
        // blocks that straddle the edges, which BS.1770 counts too
        expect(Math.abs(integratedLoudness(meter(withGap))! + 20)).toBeLessThan(0.3);
    });

    it('returns null for pure silence', () => {
        expect(integratedLoudness(meter(new Float32Array(SR * 2)))).toBeNull();
    });

    it('reports the highest sample along with each block', () => {
        const x = sine(1000, 0.1, 2);
        x[SR] = -0.7;
        meter(x);
        expect(Math.max(...peaks)).toBeCloseTo(0.7, 5);
        // each post covers what came since the last one, so only one block carries the spike
        expect(peaks.filter((p) => p > 0.5)).toHaveLength(1);
    });
});

describe('normalisation gain', () => {
    it('brings tracks to the target and caps extreme moves', () => {
        expect(gainFor('loud', -16)).toBe(5);
        expect(gainFor('normal', -8)).toBe(-6);
        expect(gainFor('loud', -40)).toBe(MAX_BOOST);
        expect(gainFor('quiet', 0)).toBe(-MAX_CUT);
        expect(gainFor('off', -30)).toBe(0);
    });

    it('stops lifting a quiet track where its own peaks reach the ceiling, except in Loud', () => {
        // -20 LUFS with peaks at -3 dBFS: Normal wants +6 but only 2 dB fits under -1 dBFS
        expect(gainFor('normal', -20, -3)).toBe(2);
        expect(gainFor('quiet', -24, -0.2)).toBe(0);
        // Loud goes all the way and leaves the peaks to the limiter
        expect(gainFor('loud', -20, -3)).toBe(9);
        // turning a track down never depends on its peaks
        expect(gainFor('normal', -8, -0.1)).toBe(-6);
        // no peak known yet: go by loudness alone
        expect(gainFor('normal', -20)).toBe(6);
    });

    it('trusts the measurement more as more of the track is heard', () => {
        expect(estimate(-10, null, 0)).toBe(-10);
        expect(estimate(-10, -16, 75)).toBeCloseTo(-13);
        expect(estimate(-10, -16, 500)).toBe(-16);
    });
});

describe('LoudnessCache', () => {
    const memory = () => {
        const data = new Map<string, string>();
        return { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v) };
    };

    it('remembers tracks across instances and drops the oldest past the limit', () => {
        const store = memory();
        const a = new LoudnessCache('k', 2, store);
        a.set('1', -9.44);
        a.set('2', -12);
        a.set('3', -14);
        const b = new LoudnessCache('k', 2, store);
        expect(b.get('1')).toBeUndefined();
        expect(b.get('2')).toBe(-12);
        expect(b.get('3')).toBe(-14);
    });

    it('keeps a peak next to the loudness, and still reads entries saved without one', () => {
        const store = memory();
        store.setItem('k', JSON.stringify([['old', -9.5]]));
        const a = new LoudnessCache('k', 10, store);
        expect(a.get('old')).toBe(-9.5);
        expect(a.peak('old')).toBeUndefined();
        a.set('new', -18.26, -2.94);
        const b = new LoudnessCache('k', 10, store);
        expect(b.get('new')).toBe(-18.3);
        expect(b.peak('new')).toBe(-2.9);
        expect(b.get('old')).toBe(-9.5);
        expect(b.typical()).toBe(-9.5);
    });

    it('survives corrupt storage', () => {
        const store = memory();
        store.setItem('k', '{not json');
        expect(new LoudnessCache('k', 10, store).typical()).toBe(-10);
    });
});
