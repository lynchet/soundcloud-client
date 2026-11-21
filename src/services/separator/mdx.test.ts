import { describe, expect, it } from 'vitest';
import { FFT } from './fft';
import { INST_HQ_5, Spectrogram, separate } from './mdx';

function naiveDft(re: Float64Array, im: Float64Array) {
    const n = re.length;
    const outR = new Float64Array(n);
    const outI = new Float64Array(n);
    for (let k = 0; k < n; k++) {
        let sr = 0,
            si = 0;
        for (let j = 0; j < n; j++) {
            const a = (-2 * Math.PI * j * k) / n;
            sr += re[j] * Math.cos(a) - im[j] * Math.sin(a);
            si += re[j] * Math.sin(a) + im[j] * Math.cos(a);
        }
        outR[k] = sr;
        outI[k] = si;
    }
    return [outR, outI];
}

function random(n: number, seed = 1) {
    let s = seed;
    const next = () => {
        s = (s * 1664525 + 1013904223) >>> 0;
        return s / 2 ** 32 - 0.5;
    };
    return [Float64Array.from({ length: n }, next), Float64Array.from({ length: n }, next)];
}

describe('FFT', () => {
    for (const n of [2, 3, 4, 5, 8, 12, 20, 30, 60, 1024, 5120]) {
        it(`matches a direct DFT at n=${n}`, () => {
            const [re, im] = random(n, n);
            const [wantR, wantI] = naiveDft(re, im);
            const fft = new FFT(n);
            fft.forward(re, im);
            let err = 0;
            for (let i = 0; i < n; i++) err = Math.max(err, Math.abs(re[i] - wantR[i]), Math.abs(im[i] - wantI[i]));
            expect(err).toBeLessThan(1e-9 * n);
            // the reference DFT is O(n²); give it room on a busy machine
        }, 30_000);
    }

    it('inverts itself', () => {
        const [re, im] = random(5120, 7);
        const r0 = re.slice();
        const i0 = im.slice();
        const fft = new FFT(5120);
        fft.forward(re, im);
        fft.inverse(re, im);
        for (let i = 0; i < 5120; i++) {
            expect(re[i]).toBeCloseTo(r0[i], 10);
            expect(im[i]).toBeCloseTo(i0[i], 10);
        }
    });

    it('rejects sizes with other prime factors', () => {
        expect(() => new FFT(7 * 8)).toThrow();
    });
});

describe('Spectrogram', () => {
    it('matches a direct windowed DFT for an inner frame, both channels', () => {
        const cfg = INST_HQ_5;
        const len = cfg.hop * (cfg.dimT - 1);
        const [l64, r64] = random(len, 3);
        const left = Float32Array.from(l64);
        const right = Float32Array.from(r64);
        const out = new Float32Array(4 * cfg.dimF * cfg.dimT);
        new Spectrogram(cfg).forward(left, right, out);
        const t = 40;
        const plane = cfg.dimF * cfg.dimT;
        for (const f of [0, 1, 17, 440, 2559]) {
            for (const [ch, sig] of [
                [0, left],
                [1, right],
            ] as const) {
                let sr = 0,
                    si = 0;
                for (let n = 0; n < cfg.nFft; n++) {
                    const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * n) / cfg.nFft);
                    const x = sig[t * cfg.hop - cfg.nFft / 2 + n] * w;
                    const a = (-2 * Math.PI * f * n) / cfg.nFft;
                    sr += x * Math.cos(a);
                    si += x * Math.sin(a);
                }
                const at = f * cfg.dimT + t;
                expect(out[2 * ch * plane + at]).toBeCloseTo(sr, 2);
                expect(out[(2 * ch + 1) * plane + at]).toBeCloseTo(si, 2);
            }
        }
    });
});

describe('separate', () => {
    it('reconstructs the input when the model passes the spectrum through', async () => {
        const rate = 44100;
        const len = rate * 13 + 777;
        const left = new Float32Array(len);
        const right = new Float32Array(len);
        for (let i = 0; i < len; i++) {
            left[i] = 0.4 * Math.sin((2 * Math.PI * 440 * i) / rate) + 0.2 * Math.sin((2 * Math.PI * 3150 * i) / rate);
            right[i] = 0.3 * Math.sin((2 * Math.PI * 1234 * i) / rate);
        }
        const size = 4 * INST_HQ_5.dimF * INST_HQ_5.dimT;
        let calls = 0;
        for (const denoise of [false, true]) {
            const res = await separate(
                left,
                right,
                INST_HQ_5,
                async (input, batch) => {
                    calls++;
                    expect(input.length).toBe(size * batch);
                    return input.slice();
                },
                { overlap: 0.5, denoise, onProgress: () => {} },
            );
            expect(res.left.length).toBe(len);
            // the hard start/stop of the test tone puts energy in the lowest bins, which MDX
            // silences by design, so the very edges differ slightly; everything else is exact
            const edge = rate / 4;
            let inner = 0;
            let edges = 0;
            for (let i = 0; i < len; i++) {
                const e = Math.max(Math.abs(res.left[i] - left[i]), Math.abs(res.right[i] - right[i]));
                if (i < edge || i >= len - edge) edges = Math.max(edges, e);
                else inner = Math.max(inner, e);
            }
            // denoise inverts the second pass; with an identity "model" that cancels to the same result
            expect(inner).toBeLessThan(1e-4);
            expect(edges).toBeLessThan(2e-2);
        }
        expect(calls).toBeGreaterThan(2);
    }, 60_000);

    it('stops between chunks when cancelled', async () => {
        const len = 44100 * 20;
        const zeros = new Float32Array(len);
        let n = 0;
        await expect(
            separate(zeros, zeros, INST_HQ_5, async (x) => x, {
                overlap: 0.5,
                denoise: false,
                isCancelled: () => ++n > 2,
            }),
        ).rejects.toThrow('cancelled');
    }, 60_000);
});
