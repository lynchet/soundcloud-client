/* global AudioWorkletProcessor, registerProcessor, sampleRate */
// Loudness meter (ITU-R BS.1770 / EBU R128). Passes nothing through: it K-weights the
// input (a high shelf for the head, a high-pass for the lowest bass), then every 100 ms
// posts [the mean square of the last 400 ms, summed over channels; the highest sample since
// the last post]. The page turns the blocks into a gated, integrated loudness per track,
// and keeps the peak so a quiet track is never lifted past its own headroom.

// K-weighting for any sample rate (the bilinear form libebur128 uses; at 48 kHz it gives
// the coefficients printed in BS.1770). Each filter is [b0, b1, b2, a1, a2].
function highShelf(fs) {
    const K = Math.tan((Math.PI * 1681.974450955533) / fs);
    const Q = 0.7071752369554196;
    const Vh = Math.pow(10, 3.999843853973347 / 20);
    const Vb = Math.pow(Vh, 0.4996667741545416);
    const a0 = 1 + K / Q + K * K;
    return [
        (Vh + (Vb * K) / Q + K * K) / a0,
        (2 * (K * K - Vh)) / a0,
        (Vh - (Vb * K) / Q + K * K) / a0,
        (2 * (K * K - 1)) / a0,
        (1 - K / Q + K * K) / a0,
    ];
}

function highPass(fs) {
    const K = Math.tan((Math.PI * 38.13547087602444) / fs);
    const Q = 0.5003270373238773;
    const a0 = 1 + K / Q + K * K;
    return [1, -2, 1, (2 * (K * K - 1)) / a0, (1 - K / Q + K * K) / a0];
}

class LoudnessMeter extends AudioWorkletProcessor {
    constructor() {
        super();
        this.coef = [highShelf(sampleRate), highPass(sampleRate)];
        this.z = [0, 1].map(() => [new Float64Array(2), new Float64Array(2)]);
        this.hop = Math.round(sampleRate / 10);
        this.n = 0;
        this.acc = 0;
        this.subs = [0, 0, 0, 0];
        this.filled = 0;
        this.peak = 0;
        this.port.onmessage = (e) => {
            if (e.data === 'reset') {
                this.subs.fill(0);
                this.filled = 0;
                this.acc = 0;
                this.n = 0;
                this.peak = 0;
            }
        };
    }

    weigh(ch, x) {
        const zs = this.z[ch];
        for (let s = 0; s < 2; s++) {
            const c = this.coef[s];
            const z = zs[s];
            const y = c[0] * x + z[0];
            z[0] = c[1] * x - c[3] * y + z[1];
            z[1] = c[2] * x - c[4] * y;
            x = y;
        }
        return x;
    }

    process(inputs) {
        const input = inputs[0];
        if (!input || input.length === 0) return true;
        const frames = input[0].length;
        const chans = Math.min(2, input.length);
        for (let i = 0; i < frames; i++) {
            let sq = 0;
            for (let c = 0; c < chans; c++) {
                const x = input[c][i];
                const a = x < 0 ? -x : x;
                if (a > this.peak) this.peak = a;
                const y = this.weigh(c, x);
                sq += y * y;
            }
            // a mono source is the same signal on both speakers
            this.acc += chans === 1 ? 2 * sq : sq;
            if (++this.n === this.hop) {
                this.subs.shift();
                this.subs.push(this.acc / this.hop);
                this.acc = 0;
                this.n = 0;
                if (this.filled < 4) this.filled++;
                if (this.filled === 4) {
                    const meanSquare = (this.subs[0] + this.subs[1] + this.subs[2] + this.subs[3]) / 4;
                    this.port.postMessage([meanSquare, this.peak]);
                    this.peak = 0;
                }
            }
        }
        return true;
    }
}

registerProcessor('loudness-meter', LoudnessMeter);
