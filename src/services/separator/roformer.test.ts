import { describe, expect, it } from 'vitest';
import { Cancelled, type ModelRunner } from './mdx';
import { MEL_ROFORMER_KIM, removeVocals, roformerShape, type RoformerConfig } from './roformer';

// small enough to run fast, same structure as the real model's settings
const CFG: RoformerConfig = { nFft: 64, hop: 16, chunk: 640, overlap: 2 };

function song(n: number, seed = 7) {
    let s = seed;
    const next = () => {
        s = (s * 1664525 + 1013904223) >>> 0;
        return s / 2 ** 32 - 0.5;
    };
    return [Float32Array.from({ length: n }, next), Float32Array.from({ length: n }, next)];
}

const scaled =
    (k: number): ModelRunner =>
    async (x) =>
        x.map((v) => v * k);

function maxDiff(a: Float32Array, b: Float32Array) {
    let m = 0;
    for (let i = 0; i < a.length; i++) m = Math.max(m, Math.abs(a[i] - b[i]));
    return m;
}

describe('roformerShape', () => {
    it('matches the Mel-Band RoFormer export', () => {
        expect(roformerShape(MEL_ROFORMER_KIM)).toEqual({ nFft: 2048, hop: 441, dimF: 1025, dimT: 801 });
    });
});

describe('removeVocals', () => {
    // shorter than two borders (no mirroring), exactly one chunk, a short last chunk, many chunks
    for (const n of [300, 640, 641, 1000, 5003]) {
        it(`leaves silence when the model calls everything voice (n=${n})`, async () => {
            const [l, r] = song(n, n);
            const res = await removeVocals(l, r, CFG, scaled(1));
            expect(res.left.length).toBe(n);
            expect(maxDiff(res.left, new Float32Array(n))).toBeLessThan(1e-4);
            expect(maxDiff(res.right, new Float32Array(n))).toBeLessThan(1e-4);
        });

        it(`keeps the mix untouched when the model hears no voice (n=${n})`, async () => {
            const [l, r] = song(n, n + 1);
            const res = await removeVocals(l, r, CFG, scaled(0));
            expect(maxDiff(res.left, l)).toBe(0);
            expect(maxDiff(res.right, r)).toBe(0);
        });

        it(`blends chunks without changing the level (n=${n})`, async () => {
            const [l, r] = song(n, n + 2);
            const res = await removeVocals(l, r, CFG, scaled(0.25));
            expect(
                maxDiff(
                    res.left,
                    l.map((v) => v * 0.75),
                ),
            ).toBeLessThan(1e-4);
            expect(
                maxDiff(
                    res.right,
                    r.map((v) => v * 0.75),
                ),
            ).toBeLessThan(1e-4);
        });
    }

    it('keeps left and right apart', async () => {
        const n = 2000;
        const [l] = song(n);
        const silent = new Float32Array(n);
        const res = await removeVocals(l, silent, CFG, scaled(0.5));
        expect(maxDiff(res.right, silent)).toBeLessThan(1e-5);
        expect(
            maxDiff(
                res.left,
                l.map((v) => v * 0.5),
            ),
        ).toBeLessThan(1e-4);
    });

    it('ignores NaN from the model', async () => {
        const [l, r] = song(1500);
        const res = await removeVocals(l, r, CFG, async (x) => x.map(() => NaN));
        expect(maxDiff(res.left, l)).toBe(0);
    });

    it('reports each chunk and can be cancelled', async () => {
        const [l, r] = song(5000);
        const seen: number[] = [];
        await removeVocals(l, r, CFG, scaled(0), { onProgress: (done, total) => seen.push(done / total) });
        expect(seen.length).toBeGreaterThan(5);
        expect(seen.at(-1)).toBe(1);
        let calls = 0;
        await expect(removeVocals(l, r, CFG, scaled(0), { isCancelled: () => ++calls > 2 })).rejects.toBeInstanceOf(
            Cancelled,
        );
    });
});
