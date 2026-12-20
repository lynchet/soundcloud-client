import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { fileURLToPath } from 'node:url';

const SR = 48000;

interface Processor {
    process(inputs: Float32Array[][], outputs: Float32Array[][], params: Record<string, Float32Array>): boolean;
}

function loadShifter(): new () => Processor {
    let cls: (new () => Processor) | null = null;
    const source = readFileSync(fileURLToPath(new URL('./pitch-worklet.js', import.meta.url)), 'utf8');
    runInNewContext(source, {
        sampleRate: SR,
        AudioWorkletProcessor: class {},
        registerProcessor: (_name: string, c: new () => Processor) => (cls = c),
    });
    return cls!;
}

const Shifter = loadShifter();

function shift(input: Float32Array, semitones: number): Float32Array {
    const p = new Shifter();
    const out = [new Float32Array(input.length), new Float32Array(input.length)];
    const params = { ratio: new Float32Array([Math.pow(2, semitones / 12)]) };
    for (let i = 0; i < input.length; i += 128) {
        const block = input.subarray(i, i + 128);
        p.process([[block, block]], [[out[0].subarray(i, i + 128), out[1].subarray(i, i + 128)]], params);
    }
    return out[0];
}

function sine(freq: number, seconds: number, amp = 0.5): Float32Array {
    return Float32Array.from(
        { length: Math.round(SR * seconds) },
        (_, i) => amp * Math.sin((2 * Math.PI * freq * i) / SR),
    );
}

const rms = (x: Float32Array) => Math.sqrt(x.reduce((s, v) => s + v * v, 0) / x.length);

/** dB of a pure sinusoid at `freq` against everything else in x (least-squares fit of sin + cos). */
function purity(x: Float32Array, freq: number): number {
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
    return 10 * Math.log10(fit / rest);
}

describe('pitch-worklet', () => {
    it.each([-7, -3, 3, 7, 12])('shifts a tone by %i semitones cleanly', (semis) => {
        const out = shift(sine(440, 2), semis).subarray(SR); // skip the 1 s fade-in and warm-up
        // the old two-head design scored between -23 and +6 dB here
        expect(purity(out, 440 * Math.pow(2, semis / 12))).toBeGreaterThan(60);
    });

    it('keeps the level steady instead of dipping at every splice', () => {
        const input = sine(440, 2);
        const out = shift(input, 5).subarray(SR);
        expect(Math.abs(20 * Math.log10(rms(out) / rms(input)))).toBeLessThan(0.2);
        const frame = SR / 100;
        let worst = Infinity;
        for (let i = 0; i + frame <= out.length; i += frame) worst = Math.min(worst, rms(out.subarray(i, i + frame)));
        expect(20 * Math.log10(worst / rms(out))).toBeGreaterThan(-0.5);
    });

    it('band-limits pitch-up so high content cannot alias', () => {
        // 19 kHz up an octave would land at 38 kHz, past Nyquist, and fold back to an audible 10 kHz
        const input = sine(19000, 1.5);
        const out = shift(input, 12).subarray(SR);
        expect(20 * Math.log10(rms(out) / rms(input))).toBeLessThan(-40);
    });

    it('passes audio through untouched at ratio 1', () => {
        const input = sine(440, 1);
        const out = shift(input, 0);
        expect(out).toEqual(input);
    });
});
