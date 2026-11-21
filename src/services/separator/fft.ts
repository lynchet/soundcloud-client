/**
 * Complex FFT for any size made of 2, 3, 4 and 5 (MDX-Net uses 5120 = 4^5 · 5).
 * Iterative Stockham autosort, decimation in frequency: each stage reads one buffer
 * and writes the other in natural order, so there is no bit-reversal pass.
 */
export class FFT {
    readonly n: number;
    private readonly stages: { radix: number; m: number; s: number; cos: Float64Array; sin: Float64Array }[] = [];
    private readonly workRe: Float64Array;
    private readonly workIm: Float64Array;

    constructor(n: number) {
        this.n = n;
        const radices: number[] = [];
        let rest = n;
        for (const r of [4, 2, 3, 5]) {
            while (rest % r === 0) {
                radices.push(r);
                rest /= r;
            }
        }
        if (rest !== 1) throw new Error(`FFT size ${n} must factor into 2, 3 and 5`);
        let len = n;
        let s = 1;
        for (const radix of radices) {
            const m = len / radix;
            // twiddle w^(p·k) with w = e^(-2πi/len), for p < m and 1 <= k < radix
            const cos = new Float64Array(m * (radix - 1));
            const sin = new Float64Array(m * (radix - 1));
            for (let p = 0; p < m; p++) {
                for (let k = 1; k < radix; k++) {
                    const a = (-2 * Math.PI * p * k) / len;
                    cos[p * (radix - 1) + k - 1] = Math.cos(a);
                    sin[p * (radix - 1) + k - 1] = Math.sin(a);
                }
            }
            this.stages.push({ radix, m, s, cos, sin });
            len = m;
            s *= radix;
        }
        this.workRe = new Float64Array(n);
        this.workIm = new Float64Array(n);
    }

    /** In-place forward transform (unscaled). */
    forward(re: Float64Array, im: Float64Array): void {
        let xr = re;
        let xi = im;
        let yr = this.workRe;
        let yi = this.workIm;
        for (const st of this.stages) {
            this.stage(st, xr, xi, yr, yi);
            [xr, yr] = [yr, xr];
            [xi, yi] = [yi, xi];
        }
        if (xr !== re) {
            re.set(xr);
            im.set(xi);
        }
    }

    /** In-place inverse transform, scaled by 1/n. */
    inverse(re: Float64Array, im: Float64Array): void {
        for (let i = 0; i < this.n; i++) im[i] = -im[i];
        this.forward(re, im);
        const k = 1 / this.n;
        for (let i = 0; i < this.n; i++) {
            re[i] *= k;
            im[i] = -im[i] * k;
        }
    }

    private stage(
        st: { radix: number; m: number; s: number; cos: Float64Array; sin: Float64Array },
        xr: Float64Array,
        xi: Float64Array,
        yr: Float64Array,
        yi: Float64Array,
    ): void {
        const { radix, m, s, cos, sin } = st;
        const step = s * m;
        if (radix === 4) {
            for (let p = 0; p < m; p++) {
                const t = p * 3;
                const c1 = cos[t],
                    s1 = sin[t],
                    c2 = cos[t + 1],
                    s2 = sin[t + 1],
                    c3 = cos[t + 2],
                    s3 = sin[t + 2];
                for (let q = 0; q < s; q++) {
                    const i0 = q + s * p;
                    const ar = xr[i0],
                        ai = xi[i0];
                    const br = xr[i0 + step],
                        bi = xi[i0 + step];
                    const cr = xr[i0 + 2 * step],
                        ci = xi[i0 + 2 * step];
                    const dr = xr[i0 + 3 * step],
                        di = xi[i0 + 3 * step];
                    const apcr = ar + cr,
                        apci = ai + ci;
                    const amcr = ar - cr,
                        amci = ai - ci;
                    const bpdr = br + dr,
                        bpdi = bi + di;
                    // -i·(b - d)
                    const jbdr = bi - di,
                        jbdi = dr - br;
                    const o = q + s * 4 * p;
                    yr[o] = apcr + bpdr;
                    yi[o] = apci + bpdi;
                    let r = amcr + jbdr,
                        i = amci + jbdi;
                    yr[o + s] = r * c1 - i * s1;
                    yi[o + s] = r * s1 + i * c1;
                    r = apcr - bpdr;
                    i = apci - bpdi;
                    yr[o + 2 * s] = r * c2 - i * s2;
                    yi[o + 2 * s] = r * s2 + i * c2;
                    r = amcr - jbdr;
                    i = amci - jbdi;
                    yr[o + 3 * s] = r * c3 - i * s3;
                    yi[o + 3 * s] = r * s3 + i * c3;
                }
            }
            return;
        }
        if (radix === 2) {
            for (let p = 0; p < m; p++) {
                const c1 = cos[p],
                    s1 = sin[p];
                for (let q = 0; q < s; q++) {
                    const i0 = q + s * p;
                    const ar = xr[i0],
                        ai = xi[i0];
                    const br = xr[i0 + step],
                        bi = xi[i0 + step];
                    const o = q + s * 2 * p;
                    yr[o] = ar + br;
                    yi[o] = ai + bi;
                    const r = ar - br,
                        i = ai - bi;
                    yr[o + s] = r * c1 - i * s1;
                    yi[o + s] = r * s1 + i * c1;
                }
            }
            return;
        }
        if (radix === 5) {
            const c1 = Math.cos((2 * Math.PI) / 5),
                c2 = Math.cos((4 * Math.PI) / 5),
                s1 = Math.sin((2 * Math.PI) / 5),
                s2 = Math.sin((4 * Math.PI) / 5);
            for (let p = 0; p < m; p++) {
                const t = p * 4;
                for (let q = 0; q < s; q++) {
                    const i0 = q + s * p;
                    const x0r = xr[i0],
                        x0i = xi[i0];
                    const x1r = xr[i0 + step],
                        x1i = xi[i0 + step];
                    const x2r = xr[i0 + 2 * step],
                        x2i = xi[i0 + 2 * step];
                    const x3r = xr[i0 + 3 * step],
                        x3i = xi[i0 + 3 * step];
                    const x4r = xr[i0 + 4 * step],
                        x4i = xi[i0 + 4 * step];
                    const t1r = x1r + x4r,
                        t1i = x1i + x4i;
                    const t2r = x2r + x3r,
                        t2i = x2i + x3i;
                    const t3r = x1r - x4r,
                        t3i = x1i - x4i;
                    const t4r = x2r - x3r,
                        t4i = x2i - x3i;
                    const a1r = x0r + c1 * t1r + c2 * t2r,
                        a1i = x0i + c1 * t1i + c2 * t2i;
                    const a2r = x0r + c2 * t1r + c1 * t2r,
                        a2i = x0i + c2 * t1i + c1 * t2i;
                    const b1r = s1 * t3r + s2 * t4r,
                        b1i = s1 * t3i + s2 * t4i;
                    const b2r = s2 * t3r - s1 * t4r,
                        b2i = s2 * t3i - s1 * t4i;
                    const o = q + s * 5 * p;
                    yr[o] = x0r + t1r + t2r;
                    yi[o] = x0i + t1i + t2i;
                    // y1 = a1 - i·b1, y2 = a2 - i·b2, y3 = a2 + i·b2, y4 = a1 + i·b1, then twiddles
                    let r = a1r + b1i,
                        i = a1i - b1r;
                    yr[o + s] = r * cos[t] - i * sin[t];
                    yi[o + s] = r * sin[t] + i * cos[t];
                    r = a2r + b2i;
                    i = a2i - b2r;
                    yr[o + 2 * s] = r * cos[t + 1] - i * sin[t + 1];
                    yi[o + 2 * s] = r * sin[t + 1] + i * cos[t + 1];
                    r = a2r - b2i;
                    i = a2i + b2r;
                    yr[o + 3 * s] = r * cos[t + 2] - i * sin[t + 2];
                    yi[o + 3 * s] = r * sin[t + 2] + i * cos[t + 2];
                    r = a1r - b1i;
                    i = a1i + b1r;
                    yr[o + 4 * s] = r * cos[t + 3] - i * sin[t + 3];
                    yi[o + 4 * s] = r * sin[t + 3] + i * cos[t + 3];
                }
            }
            return;
        }
        // generic small-prime butterfly (3)
        const wr = new Float64Array(radix);
        const wi = new Float64Array(radix);
        for (let k = 0; k < radix; k++) {
            wr[k] = Math.cos((-2 * Math.PI * k) / radix);
            wi[k] = Math.sin((-2 * Math.PI * k) / radix);
        }
        const inR = new Float64Array(radix);
        const inI = new Float64Array(radix);
        for (let p = 0; p < m; p++) {
            for (let q = 0; q < s; q++) {
                const i0 = q + s * p;
                for (let j = 0; j < radix; j++) {
                    inR[j] = xr[i0 + j * step];
                    inI[j] = xi[i0 + j * step];
                }
                const o = q + s * radix * p;
                for (let k = 0; k < radix; k++) {
                    let r = 0,
                        i = 0;
                    for (let j = 0; j < radix; j++) {
                        const w = (j * k) % radix;
                        r += inR[j] * wr[w] - inI[j] * wi[w];
                        i += inR[j] * wi[w] + inI[j] * wr[w];
                    }
                    if (k > 0) {
                        const t = p * (radix - 1) + k - 1;
                        const tr = r * cos[t] - i * sin[t];
                        i = r * sin[t] + i * cos[t];
                        r = tr;
                    }
                    yr[o + k * s] = r;
                    yi[o + k * s] = i;
                }
            }
        }
    }
}
