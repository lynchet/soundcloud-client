/* global AudioWorkletProcessor, registerProcessor, sampleRate */
// Shifts pitch without touching speed, WSOLA style. One read head sweeps a delay line at
// the pitch ratio. When it runs out of room it jumps about 40 ms, to the spot within
// ±12 ms whose waveform best matches what it is playing now, and crossfades there over
// 10 ms. Because the two heads line up, the crossfade neither dips in level nor combs.
// Pitch-up is band-limited before it is written, so reading faster can't alias, and reads
// use 4-point Hermite interpolation. At ratio 1 it fades back to the untouched input.

const SECTION_Q = [0.5097956, 0.6013449, 0.8999762, 2.5629154]; // 8th-order Butterworth as four biquads

class PitchShifter extends AudioWorkletProcessor {
    static get parameterDescriptors() {
        return [{ name: 'ratio', defaultValue: 1, minValue: 0.25, maxValue: 4, automationRate: 'k-rate' }];
    }

    constructor() {
        super();
        const ms = (v) => Math.round((sampleRate * v) / 1000);
        let size = 1;
        while (size < sampleRate * 0.6) size <<= 1;
        this.mask = size - 1;
        this.size = size;
        this.bufs = [new Float32Array(size), new Float32Array(size)];
        this.mono = new Float32Array(size);
        this.w = 0;
        this.xfade = ms(10);
        this.jump = ms(40);
        this.seek = ms(12);
        this.corrLen = ms(16);
        this.ref = new Float32Array(this.corrLen);
        this.curve = Float32Array.from(
            { length: this.xfade },
            (_, i) => 0.5 - 0.5 * Math.cos((Math.PI * i) / this.xfade),
        );
        this.ratio = 1;
        this.lo = 0;
        this.hi = 0;
        this.setBounds(1);
        this.d = this.lo + this.jump;
        this.d2 = 0;
        this.fade = -1;
        this.mix = 0;
        // anti-alias filter: coefficients per section, state per channel and section
        this.coef = new Float64Array(5 * SECTION_Q.length);
        this.z = new Float64Array(2 * 2 * SECTION_Q.length);
        this.setFilter(1);
    }

    setBounds(ratio) {
        // the correlation looks corrLen samples ahead of a head, which must already be written
        this.lo = Math.ceil(this.corrLen * Math.max(1, ratio)) + 8;
        this.hi = this.lo + this.jump + this.seek;
    }

    setFilter(ratio) {
        const fc = sampleRate * Math.min(0.49, 0.46 / Math.max(1, ratio));
        const w0 = (2 * Math.PI * fc) / sampleRate;
        const cos = Math.cos(w0);
        for (let s = 0; s < SECTION_Q.length; s++) {
            const alpha = Math.sin(w0) / (2 * SECTION_Q[s]);
            const a0 = 1 + alpha;
            const c = this.coef;
            const o = 5 * s;
            c[o] = (1 - cos) / 2 / a0;
            c[o + 1] = (1 - cos) / a0;
            c[o + 2] = c[o];
            c[o + 3] = (-2 * cos) / a0;
            c[o + 4] = (1 - alpha) / a0;
        }
    }

    filter(ch, x) {
        const c = this.coef;
        const z = this.z;
        for (let s = 0; s < SECTION_Q.length; s++) {
            const o = 5 * s;
            const zi = 2 * (ch * SECTION_Q.length + s);
            const y = c[o] * x + z[zi];
            z[zi] = c[o + 1] * x - c[o + 3] * y + z[zi + 1];
            z[zi + 1] = c[o + 2] * x - c[o + 4] * y;
            x = y;
        }
        return x;
    }

    read(b, pos) {
        const m = this.mask;
        const p = pos + this.size;
        const i = p | 0;
        const f = p - i;
        const xm1 = b[(i - 1) & m];
        const x0 = b[i & m];
        const x1 = b[(i + 1) & m];
        const x2 = b[(i + 2) & m];
        const c1 = 0.5 * (x1 - xm1);
        const c2 = xm1 - 2.5 * x0 + 2 * x1 - 0.5 * x2;
        const c3 = 0.5 * (x2 - xm1) + 1.5 * (x0 - x1);
        return ((c3 * f + c2) * f + c1) * f + x0;
    }

    /** Delay for the incoming head: the candidate whose upcoming waveform best matches the playing head's. */
    bestDelay(dir) {
        const b = this.mono;
        const m = this.mask;
        const r = this.ratio;
        const n = this.corrLen;
        const ref = this.ref;
        const base = this.w - this.d + this.size + 0.5;
        for (let k = 0; k < n; k++) ref[k] = b[((base + k * r) | 0) & m];
        let best = 0;
        let top = -Infinity;
        for (let pass = 0; pass < 2; pass++) {
            const stride = pass === 0 ? 3 : 1;
            const from = pass === 0 ? -this.seek : Math.max(-this.seek, best - 3);
            const to = pass === 0 ? this.seek : Math.min(this.seek, best + 3);
            top = -Infinity;
            for (let off = from; off <= to; off += stride) {
                const start = this.w - (this.d + dir * (this.jump + off)) + this.size + 0.5;
                let xy = 0;
                let yy = 1e-9;
                for (let k = 0; k < n; k += stride) {
                    const y = b[((start + k * r) | 0) & m];
                    xy += ref[k] * y;
                    yy += y * y;
                }
                const score = xy / Math.sqrt(yy);
                if (score > top) {
                    top = score;
                    best = off;
                }
            }
        }
        return this.d + dir * (this.jump + best);
    }

    process(inputs, outputs, params) {
        const input = inputs[0];
        const output = outputs[0];
        const ratio = params.ratio[0];
        if (ratio !== this.ratio) {
            this.ratio = ratio;
            this.setBounds(ratio);
            this.setFilter(ratio);
        }
        const target = Math.abs(ratio - 1) < 1e-4 ? 0 : 1;
        const n = output[0].length;
        const chans = output.length;
        const step = 1 - ratio;
        const X = this.xfade;
        for (let i = 0; i < n; i++) {
            this.mix += (target - this.mix) * 0.002;
            const w = this.w;
            let sum = 0;
            for (let c = 0; c < chans; c++) {
                const src = input[c] || input[0];
                const x = src ? src[i] : 0;
                const b = this.bufs[c] || (this.bufs[c] = new Float32Array(this.mask + 1));
                const y = this.filter(Math.min(c, 1), x);
                b[w] = y;
                sum += y;
            }
            this.mono[w] = sum / chans;

            if (this.fade < 0) {
                if (this.d < this.lo) {
                    this.d2 = this.bestDelay(1);
                    this.fade = 0;
                } else if (this.d > this.hi) {
                    this.d2 = this.bestDelay(-1);
                    this.fade = 0;
                }
            }
            const g = this.fade < 0 ? 0 : this.curve[this.fade];

            for (let c = 0; c < chans; c++) {
                const src = input[c] || input[0];
                const x = src ? src[i] : 0;
                if (this.mix < 1e-4) {
                    output[c][i] = x;
                    continue;
                }
                const b = this.bufs[c];
                let shifted = this.read(b, w - this.d);
                if (g > 0) shifted += (this.read(b, w - this.d2) - shifted) * g;
                output[c][i] = x + (shifted - x) * this.mix;
            }

            this.d += step;
            if (this.fade >= 0) {
                this.d2 += step;
                if (++this.fade >= X) {
                    this.d = this.d2;
                    this.fade = -1;
                }
            }
            this.w = (w + 1) & this.mask;
        }
        return true;
    }
}

registerProcessor('pitch-shifter', PitchShifter);
