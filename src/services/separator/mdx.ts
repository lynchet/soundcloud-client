import { FFT } from './fft';

/**
 * Shape of a spectrogram model: FFT size, hop, and the bins × frames it takes.
 * For MDX-Net these come from UVR's model data.
 */
export interface MdxConfig {
    nFft: number;
    hop: number;
    dimF: number;
    dimT: number;
}

/** UVR-MDX-NET Inst HQ 5: full band, instrumental as the primary stem. */
export const INST_HQ_5: MdxConfig = { nFft: 5120, hop: 1024, dimF: 2560, dimT: 256 };

export interface SeparateOptions {
    /** fraction each chunk overlaps the next; more is smoother and slower */
    overlap: number;
    /** also run the model on the inverted spectrum and average: cancels model noise, 2x cost */
    denoise: boolean;
    onProgress?: (done: number, total: number) => void;
    isCancelled?: () => boolean;
}

/** Runs the network on a [batch, 4, dimF, dimT] spectrogram and returns the same shape. */
export type ModelRunner = (input: Float32Array, batch: number) => Promise<Float32Array>;

export class Cancelled extends Error {
    constructor() {
        super('cancelled');
    }
}

/**
 * STFT / iSTFT with the conventions MDX-Net was trained with (torch.stft, center=True,
 * reflect padding, periodic Hann). Left and right are packed into one complex FFT.
 */
export class Spectrogram {
    readonly bins: number;
    private readonly fft: FFT;
    private readonly window: Float64Array;
    private readonly re: Float64Array;
    private readonly im: Float64Array;

    constructor(private readonly cfg: MdxConfig) {
        this.bins = cfg.nFft / 2 + 1;
        this.fft = new FFT(cfg.nFft);
        this.window = new Float64Array(cfg.nFft);
        for (let i = 0; i < cfg.nFft; i++) this.window[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / cfg.nFft);
        this.re = new Float64Array(cfg.nFft);
        this.im = new Float64Array(cfg.nFft);
    }

    /** chunk (length hop·(dimT-1)) → model input [4, dimF, dimT]: L re, L im, R re, R im */
    forward(left: Float32Array, right: Float32Array, out: Float32Array): void {
        const { nFft, hop, dimF, dimT } = this.cfg;
        const len = left.length;
        const pad = nFft / 2;
        const { re, im, window } = this;
        const reflect = (i: number) => {
            // torch "reflect": mirrors without repeating the edge sample
            if (i < 0) return -i;
            if (i >= len) return 2 * (len - 1) - i;
            return i;
        };
        const plane = dimF * dimT;
        for (let t = 0; t < dimT; t++) {
            const start = t * hop - pad;
            for (let n = 0; n < nFft; n++) {
                const j = reflect(start + n);
                const w = window[n];
                re[n] = left[j] * w;
                im[n] = right[j] * w;
            }
            this.fft.forward(re, im);
            for (let f = 0; f < dimF; f++) {
                // unpack the two real spectra from Z = FFT(l + i·r)
                const g = f === 0 ? 0 : nFft - f;
                const zr = re[f],
                    zi = im[f],
                    cr = re[g],
                    ci = -im[g];
                const at = f * dimT + t;
                out[at] = (zr + cr) / 2; // L re
                out[plane + at] = (zi + ci) / 2; // L im
                out[2 * plane + at] = (zi - ci) / 2; // R re
                out[3 * plane + at] = -(zr - cr) / 2; // R im
            }
        }
    }

    /** model output [4, dimF, dimT] → chunk; bins above dimF are taken as silent */
    inverse(spec: Float32Array, left: Float32Array, right: Float32Array): void {
        const { nFft, hop, dimF, dimT } = this.cfg;
        const len = left.length;
        const pad = nFft / 2;
        const total = len + 2 * pad;
        const accL = new Float64Array(total);
        const accR = new Float64Array(total);
        const env = new Float64Array(total);
        const { re, im, window } = this;
        const plane = dimF * dimT;
        for (let t = 0; t < dimT; t++) {
            re.fill(0);
            im.fill(0);
            for (let f = 0; f < dimF; f++) {
                const at = f * dimT + t;
                const lr = spec[at],
                    li = spec[plane + at],
                    rr = spec[2 * plane + at],
                    ri = spec[3 * plane + at];
                if (f === 0 || f === nFft / 2) {
                    // a real signal's DC and Nyquist bins are real; like irfft, drop any imaginary part
                    re[f] = lr;
                    im[f] = rr;
                    continue;
                }
                // Z = XL + i·XR, plus the mirrored half so the result is l + i·r
                re[f] = lr - ri;
                im[f] = li + rr;
                const g = nFft - f;
                re[g] = lr + ri;
                im[g] = -li + rr;
            }
            this.fft.inverse(re, im);
            const start = t * hop;
            for (let n = 0; n < nFft; n++) {
                const w = window[n];
                accL[start + n] += re[n] * w;
                accR[start + n] += im[n] * w;
                env[start + n] += w * w;
            }
        }
        for (let i = 0; i < len; i++) {
            const e = env[i + pad];
            const k = e > 1e-11 ? 1 / e : 0;
            left[i] = accL[i + pad] * k;
            right[i] = accR[i + pad] * k;
        }
    }
}

/**
 * Splits a song into overlapping chunks the model can take, runs each, and blends the
 * results with Hann weights so chunk edges (where the model has the least context)
 * never dominate. Returns the model's primary stem.
 */
export async function separate(
    left: Float32Array,
    right: Float32Array,
    cfg: MdxConfig,
    run: ModelRunner,
    opts: SeparateOptions,
): Promise<{ left: Float32Array; right: Float32Array }> {
    const chunk = cfg.hop * (cfg.dimT - 1);
    const step = Math.max(cfg.hop, Math.round(chunk * (1 - opts.overlap)));
    const lead = chunk - step;
    const len = left.length;
    const count = Math.max(1, Math.ceil(Math.max(0, lead + len + lead - chunk) / step) + 1);
    const total = (count - 1) * step + chunk;

    const mixL = new Float32Array(total);
    const mixR = new Float32Array(total);
    mixL.set(left, lead);
    mixR.set(right, lead);

    const outL = new Float32Array(total);
    const outR = new Float32Array(total);
    const weight = new Float32Array(total);
    const hann = new Float32Array(chunk);
    for (let i = 0; i < chunk; i++) hann[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (chunk - 1));

    const spec = new Spectrogram(cfg);
    const size = 4 * cfg.dimF * cfg.dimT;
    const batch = opts.denoise ? 2 : 1;
    // two input buffers: the next chunk's spectrogram is built while the model reads the current one
    const inputs = [new Float32Array(size * batch), new Float32Array(size * batch)];
    const partL = new Float32Array(chunk);
    const partR = new Float32Array(chunk);
    const pred = new Float32Array(size);

    const prepare = (c: number): Float32Array => {
        const buf = inputs[c % 2];
        const start = c * step;
        spec.forward(mixL.subarray(start, start + chunk), mixR.subarray(start, start + chunk), buf);
        // MDX-Net is trained with the lowest three bins silenced
        for (let ch = 0; ch < 4; ch++) {
            buf.fill(0, ch * cfg.dimF * cfg.dimT, ch * cfg.dimF * cfg.dimT + 3 * cfg.dimT);
        }
        if (opts.denoise) for (let i = 0; i < size; i++) buf[size + i] = -buf[i];
        return buf;
    };

    let pending = run(prepare(0), batch);
    for (let c = 0; c < count; c++) {
        if (opts.isCancelled?.()) throw new Cancelled();
        const next = c + 1 < count ? prepare(c + 1) : null;
        const out = await pending;
        if (next) pending = run(next, batch);
        if (opts.denoise) for (let i = 0; i < size; i++) pred[i] = 0.5 * (out[i] - out[size + i]);
        else pred.set(out.subarray(0, size));
        spec.inverse(pred, partL, partR);
        const start = c * step;
        for (let i = 0; i < chunk; i++) {
            const w = hann[i];
            outL[start + i] += partL[i] * w;
            outR[start + i] += partR[i] * w;
            weight[start + i] += w;
        }
        opts.onProgress?.(c + 1, count);
    }

    const resL = new Float32Array(len);
    const resR = new Float32Array(len);
    for (let i = 0; i < len; i++) {
        const w = weight[lead + i];
        const k = w > 1e-6 ? 1 / w : 0;
        resL[i] = outL[lead + i] * k;
        resR[i] = outR[lead + i] * k;
    }
    return { left: resL, right: resR };
}
