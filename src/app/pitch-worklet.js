/* global AudioWorkletProcessor, registerProcessor, sampleRate */
// Shifts pitch without touching speed. Two read heads sweep a short delay line at the
// pitch ratio and crossfade with complementary sin^2 windows (gains always sum to 1).
// At ratio 1 it fades back to the untouched input, hiding the ~25 ms latency.
class PitchShifter extends AudioWorkletProcessor {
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

registerProcessor('pitch-shifter', PitchShifter);
