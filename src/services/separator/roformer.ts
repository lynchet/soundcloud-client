import { Cancelled, Spectrogram, type MdxConfig, type ModelRunner } from './mdx';

/** A RoFormer separator that takes fixed-length chunks and predicts the vocal stem's spectrogram. */
export interface RoformerConfig {
    nFft: number;
    hop: number;
    /** samples per chunk; a multiple of hop */
    chunk: number;
    /** how many chunks cover each sample (num_overlap in Music-Source-Separation-Training); 2 or more */
    overlap: number;
}

/**
 * Kim's Mel-Band RoFormer (vocals), as exported to ONNX by audiojs: 8 s chunks at 44.1 kHz,
 * in [1, 4, 1025, 801] (L re, L im, R re, R im) and the vocals out in the same layout.
 */
export const MEL_ROFORMER_KIM: RoformerConfig = { nFft: 2048, hop: 441, chunk: 352_800, overlap: 2 };

/** The spectrogram the model takes: every bin, one frame per hop plus the centred last one. */
export function roformerShape(cfg: RoformerConfig): MdxConfig {
    return { nFft: cfg.nFft, hop: cfg.hop, dimF: cfg.nFft / 2 + 1, dimT: cfg.chunk / cfg.hop + 1 };
}

export interface RoformerOptions {
    onProgress?: (done: number, total: number) => void;
    isCancelled?: () => boolean;
}

/**
 * Removes the vocals from a song: predicts them chunk by chunk and subtracts them from the
 * mix, so whatever the model doesn't call voice stays exactly as it was.
 *
 * Chunking follows Music-Source-Separation-Training's demix(), which these models were
 * trained and evaluated with: the song's ends are mirrored so the first and last seconds
 * get full context, chunks overlap and cross-fade linearly, and a short last chunk is
 * filled by mirroring rather than silence.
 */
export async function removeVocals(
    left: Float32Array,
    right: Float32Array,
    cfg: RoformerConfig,
    run: ModelRunner,
    opts: RoformerOptions = {},
): Promise<{ left: Float32Array; right: Float32Array }> {
    const { chunk } = cfg;
    const n = left.length;
    const step = Math.floor(chunk / cfg.overlap);
    const fade = Math.floor(chunk / 10);
    const border = n > 2 * (chunk - step) ? chunk - step : 0;
    const total = n + 2 * border;

    const mixL = new Float32Array(total);
    const mixR = new Float32Array(total);
    for (let i = 0; i < total; i++) {
        let j = i - border;
        if (j < 0) j = -j;
        else if (j >= n) j = 2 * (n - 1) - j;
        mixL[i] = left[j];
        mixR[i] = right[j];
    }

    const shape = roformerShape(cfg);
    const spec = new Spectrogram(shape);
    const size = 4 * shape.dimF * shape.dimT;
    // two input buffers: the next chunk's spectrogram is built while the model reads the current one
    const inputs = [new Float32Array(size), new Float32Array(size)];
    const partL = new Float32Array(chunk);
    const partR = new Float32Array(chunk);
    const voxL = new Float32Array(total);
    const voxR = new Float32Array(total);
    const weight = new Float32Array(total);
    const count = Math.ceil(total / step);

    const prepare = (c: number): Float32Array => {
        const start = c * step;
        const len = Math.min(chunk, total - start);
        partL.set(mixL.subarray(start, start + len));
        partR.set(mixR.subarray(start, start + len));
        const mirror = len > chunk / 2;
        for (let k = len; k < chunk; k++) {
            const j = 2 * (len - 1) - k;
            partL[k] = mirror ? partL[j] : 0;
            partR[k] = mirror ? partR[j] : 0;
        }
        const buf = inputs[c % 2];
        spec.forward(partL, partR, buf);
        return buf;
    };

    const pred = new Float32Array(size);
    let pending = run(prepare(0), 1);
    for (let c = 0; c < count; c++) {
        if (opts.isCancelled?.()) throw new Cancelled();
        const next = c + 1 < count ? prepare(c + 1) : null;
        const out = await pending;
        if (next) pending = run(next, 1);
        // a NaN anywhere would spread through the whole frame; treat it as no voice
        for (let i = 0; i < size; i++) {
            const v = out[i];
            pred[i] = Number.isFinite(v) ? v : 0;
        }
        spec.inverse(pred, partL, partR);

        const start = c * step;
        const len = Math.min(chunk, total - start);
        const first = c === 0;
        const last = start + step >= total;
        for (let j = 0; j < len; j++) {
            let w = 1;
            if (!first && j < fade) w = j / (fade - 1);
            else if (!last && j >= chunk - fade) w = (chunk - 1 - j) / (fade - 1);
            voxL[start + j] += partL[j] * w;
            voxR[start + j] += partR[j] * w;
            weight[start + j] += w;
        }
        opts.onProgress?.(c + 1, count);
    }

    const instL = new Float32Array(n);
    const instR = new Float32Array(n);
    for (let i = 0; i < n; i++) {
        const w = weight[border + i];
        const k = w > 1e-6 ? 1 / w : 0;
        instL[i] = left[i] - voxL[border + i] * k;
        instR[i] = right[i] - voxR[border + i] * k;
    }
    return { left: instL, right: instR };
}
