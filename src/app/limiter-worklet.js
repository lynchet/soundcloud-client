/* global AudioWorkletProcessor, registerProcessor, sampleRate */
// The output stage: everything the player sends to the speakers passes through here last.
//
// 1. Boost relief. Input 0 is the signal with the equalizer's boosts, input 1 the same
//    signal without them. When the boosted signal would go over the ceiling, only what the
//    boosts added is turned down, just far enough and just for that moment. A bass boost
//    that doesn't fit gives some bass back; it never pushes the rest of the song down.
//    (Android's bass boost does the same: a gain control on the bass it adds, watching the
//    mixed output.)
// 2. Limiter. Whatever is still over the ceiling (a hot track, output gain, a normalisation
//    boost) is held under it by a look-ahead limiter, built the usual way: the lowest gain
//    needed over the next few milliseconds, an exponential release, then box-filter
//    smoothing, with the audio delayed to match. The gain is in place before the peak
//    arrives, is held across bass cycles so low notes keep their shape, and lets go over
//    about 100 ms. Peaks are measured between samples too (4x), so the ceiling holds after
//    the sound card's reconstruction filter and not only on the sample values.
//
// Under the ceiling the stage is a plain delay: samples come out bit for bit.

const ms = (v) => Math.max(1, Math.round((sampleRate * v) / 1000));

/** Look-ahead of each step; the smoothing takes exactly this long to get the gain down. */
const ATTACK_MS = 5;
/** Boost relief holds across the slowest bass cycle and lets go slowly: it changes tone, not just level. */
const RELIEF_HOLD_MS = 60;
const RELIEF_RELEASE_MS = 150;
/** The limiter holds for a 25 Hz half-cycle, then releases like Spotify's (100 ms). */
const LIMIT_HOLD_MS = 20;
const LIMIT_RELEASE_MS = 100;

// ---------------------------------------------------------------- inter-sample peaks

// 24 taps a phase reads within 0.05 dB on music and stays within the ceiling's 1 dB margin
// even on white noise and hard-clipped masters (12 taps under-read those by up to 1.4 dB)
const TP_TAPS = 24;
const TP_HALF = TP_TAPS / 2;

function besselI0(x) {
    let sum = 1;
    let term = 1;
    for (let k = 1; k < 32; k++) {
        term *= (x / (2 * k)) * (x / (2 * k));
        sum += term;
    }
    return sum;
}

/**
 * Three interpolators (Kaiser-windowed sinc) for the points a quarter, a half and three
 * quarters of the way from one sample to the next. Tap j weighs the sample j steps back.
 * `reach` is how far above the largest sample in its window an interpolated point can get
 * (the largest sum of tap magnitudes): windows whose samples are all smaller than the
 * ceiling divided by it need no interpolating.
 */
function interpolators() {
    const beta = 8;
    const norm = besselI0(beta);
    let reach = 1;
    const taps = [0.25, 0.5, 0.75].map((frac) => {
        const h = new Float64Array(TP_TAPS);
        let sum = 0;
        for (let j = 0; j < TP_TAPS; j++) {
            const u = TP_HALF - j - frac;
            const sinc = Math.sin(Math.PI * u) / (Math.PI * u);
            const edge = u / TP_HALF;
            h[j] = sinc * (besselI0(beta * Math.sqrt(Math.max(0, 1 - edge * edge))) / norm);
            sum += h[j];
        }
        let size = 0;
        for (let j = 0; j < TP_TAPS; j++) {
            h[j] /= sum;
            size += Math.abs(h[j]);
        }
        if (size > reach) reach = size;
        return h;
    });
    return { taps, reach };
}

// ---------------------------------------------------------------- gain envelope

/** Lowest of the last `size` values, in constant time per sample and without allocating. */
class MovingMin {
    constructor(size) {
        this.size = size;
        let cap = 1;
        while (cap < size + 1) cap <<= 1;
        this.mask = cap - 1;
        this.vals = new Float64Array(cap);
        this.at = new Float64Array(cap);
        this.head = 0;
        this.count = 0;
        this.n = 0;
    }

    push(v) {
        const mask = this.mask;
        let count = this.count;
        // anything waiting that isn't lower than the newcomer can never be the minimum again
        while (count > 0 && this.vals[(this.head + count - 1) & mask] >= v) count--;
        const i = (this.head + count) & mask;
        this.vals[i] = v;
        this.at[i] = this.n;
        count++;
        if (this.at[this.head] <= this.n - this.size) {
            this.head = (this.head + 1) & mask;
            count--;
        }
        this.count = count;
        this.n++;
        return this.vals[this.head];
    }
}

/** Moving average. The running sum is rebuilt once per pass so rounding can't build up. */
class Box {
    constructor(length) {
        this.buf = new Float64Array(length).fill(1);
        this.length = length;
        this.i = 0;
        this.sum = length;
    }

    push(v) {
        this.sum += v - this.buf[this.i];
        this.buf[this.i] = v;
        if (++this.i === this.length) {
            this.i = 0;
            let sum = 0;
            for (let k = 0; k < this.length; k++) sum += this.buf[k];
            this.sum = sum;
        }
        return this.sum / this.length;
    }
}

/**
 * Turns "the gain this sample needs" into the gain to apply `attack` samples later.
 * The moving minimum sees every need `attack` samples before the audio gets there (plus a
 * hold); the release lets the gain rise again; two box filters, together `attack` samples
 * long, round the steps off. An average of values that are all at or below a need is itself
 * at or below it, so the smoothed gain is always low enough by the time the peak arrives.
 */
class Envelope {
    constructor(attack, hold, release) {
        const first = Math.ceil((attack + 2) / 2);
        this.min = new MovingMin(attack + 1 + hold);
        this.box1 = new Box(first);
        this.box2 = new Box(attack + 2 - first);
        this.rise = 1 - Math.exp(-1 / release);
        this.gain = 1;
        // true while every stored value is exactly 1: nothing is held, so nothing needs working out
        this.resting = true;
    }

    next(need) {
        if (need >= 1 && this.resting) return 1;
        const low = this.min.push(need);
        if (low < this.gain) this.gain = low;
        else {
            this.gain += (low - this.gain) * this.rise;
            // a release only ever approaches 1; this close is 1, so the envelope can come to rest
            if (low >= 1 && this.gain > 0.999999) this.gain = 1;
        }
        const out = this.box2.push(this.box1.push(this.gain));
        this.resting = out >= 1;
        return out < 1 ? out : 1;
    }
}

// ---------------------------------------------------------------- the stage

/** How much of a boost fits under the ceiling at this sample: 1 = all of it, 0 = none. */
function fit(boosted, plain, ceiling) {
    const sign = boosted < 0 ? -1 : 1;
    if (sign * boosted <= ceiling) return 1;
    // what the boost adds in the direction of this peak; if it pulls the other way, it isn't the cause
    const added = sign * (boosted - plain);
    if (added <= 0) return 1;
    const g = (ceiling - sign * plain) / added;
    return g <= 0 ? 0 : g >= 1 ? 1 : g;
}

const clean = (v) => (v > -64 && v < 64 ? v : 0);

class OutputStage extends AudioWorkletProcessor {
    static get parameterDescriptors() {
        return [
            // dBFS the output may reach
            { name: 'ceiling', defaultValue: -1, minValue: -12, maxValue: 0, automationRate: 'k-rate' },
            // 1 = measure peaks between samples as well
            { name: 'truePeak', defaultValue: 1, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
        ];
    }

    constructor(options) {
        super();
        // the timings can be overridden when measuring; the app always runs the defaults above
        const tune = (options && options.processorOptions) || {};
        const attack = ms(tune.attack ?? ATTACK_MS);
        this.relief = new Envelope(
            attack,
            ms(tune.reliefHold ?? RELIEF_HOLD_MS),
            ms(tune.reliefRelease ?? RELIEF_RELEASE_MS),
        );
        this.limit = new Envelope(
            attack,
            ms(tune.limitHold ?? LIMIT_HOLD_MS),
            ms(tune.limitRelease ?? LIMIT_RELEASE_MS),
        );
        this.reliefDelay = attack;
        this.limitDelay = attack + TP_HALF;
        let size = 1;
        while (size < this.limitDelay + TP_TAPS + 2) size <<= 1;
        this.size = size;
        this.mask = size - 1;
        const ring = (length) => [new Float32Array(length), new Float32Array(length)];
        this.boosted = ring(size);
        this.plain = ring(size);
        // written twice, a ring apart, so the newest samples always sit side by side for the interpolators
        this.relieved = ring(size * 2);
        this.w = 0;
        const { taps, reach } = interpolators();
        this.taps = taps;
        this.reach = reach;
        // steps for which the interpolators' window still holds a sample big enough to matter
        this.hot = 0;
        // for the interface: the deepest each step went since the last report
        this.every = ms(100);
        this.since = 0;
        this.lowRelief = 1;
        this.lowLimit = 1;
        this.sentRelief = 0;
        this.sentLimit = 0;
        this.port.postMessage({ latency: (this.reliefDelay + this.limitDelay) / sampleRate });
    }

    /**
     * Largest magnitude from the sample TP_HALF steps before `newest` up to (not including)
     * the one after it. `newest` indexes the upper copy, so the window is one run of memory.
     */
    peakAround(buf, newest) {
        const centre = buf[newest - TP_HALF];
        let peak = centre < 0 ? -centre : centre;
        for (let f = 0; f < 3; f++) {
            const taps = this.taps[f];
            let v = 0;
            for (let j = 0; j < TP_TAPS; j++) v += taps[j] * buf[newest - j];
            if (v < 0) v = -v;
            if (v > peak) peak = v;
        }
        return peak;
    }

    process(inputs, outputs, params) {
        const out = outputs[0];
        const withBoosts = inputs[0];
        const without = inputs[1];
        const e0 = withBoosts[0];
        const e1 = withBoosts[1] || e0;
        const c0 = without && without.length ? without[0] : null;
        const c1 = c0 ? without[1] || c0 : null;
        const ceiling = Math.pow(10, params.ceiling[0] / 20);
        const truePeak = params.truePeak[0] >= 0.5;
        // below this, no point between samples can reach the ceiling, so there is nothing to interpolate
        const near = ceiling / this.reach;
        const mask = this.mask;
        const size = this.size;
        const frames = out[0].length;
        const o0 = out[0];
        const o1 = out[1];
        const b0 = this.boosted[0];
        const b1 = this.boosted[1];
        const p0 = this.plain[0];
        const p1 = this.plain[1];
        const r0 = this.relieved[0];
        const r1 = this.relieved[1];
        const relief = this.relief;
        const limit = this.limit;
        let w = this.w;
        let hot = this.hot;

        for (let i = 0; i < frames; i++) {
            const be0 = e0 ? clean(e0[i]) : 0;
            const be1 = e1 ? clean(e1[i]) : 0;
            const pl0 = c0 ? clean(c0[i]) : be0;
            const pl1 = c1 ? clean(c1[i]) : be1;
            b0[w] = be0;
            b1[w] = be1;
            p0[w] = pl0;
            p1[w] = pl1;

            // 1. give back as much of the boost as doesn't fit (both channels together)
            const f0 = fit(be0, pl0, ceiling);
            const f1 = fit(be1, pl1, ceiling);
            const keep = relief.next(f0 < f1 ? f0 : f1);
            const ra = (w - this.reliefDelay) & mask;
            let y0 = b0[ra];
            let y1 = b1[ra];
            if (keep < 1) {
                y0 -= (1 - keep) * (y0 - p0[ra]);
                y1 -= (1 - keep) * (y1 - p1[ra]);
            }
            r0[w] = r0[w + size] = y0;
            r1[w] = r1[w + size] = y1;

            // 2. limit what is still over
            const a0 = y0 < 0 ? -y0 : y0;
            const a1 = y1 < 0 ? -y1 : y1;
            if (a0 > near || a1 > near) hot = TP_TAPS;
            let peak;
            if (truePeak && hot > 0) {
                hot--;
                const t0 = this.peakAround(r0, w + size);
                const t1 = this.peakAround(r1, w + size);
                peak = t0 > t1 ? t0 : t1;
            } else {
                const s0 = r0[w + size - TP_HALF];
                const s1 = r1[w + size - TP_HALF];
                peak = Math.max(s0 < 0 ? -s0 : s0, s1 < 0 ? -s1 : s1);
            }
            const gain = limit.next(peak > ceiling ? ceiling / peak : 1);
            const rb = (w - this.limitDelay) & mask;
            o0[i] = r0[rb] * gain;
            if (o1) o1[i] = r1[rb] * gain;

            if (keep < this.lowRelief) this.lowRelief = keep;
            if (gain < this.lowLimit) this.lowLimit = gain;
            if (++this.since === this.every) this.report();
            w = (w + 1) & mask;
        }
        this.w = w;
        this.hot = hot;
        return true;
    }

    /** Tells the page how hard each step worked (dB of boost given back, dB limited), when it changes. */
    report() {
        const db = (g) => Math.round(-200 * Math.log10(Math.max(g, 1e-4))) / 10;
        // relief is a share of the boost, not a level: report the share given back
        const relief = Math.round((1 - this.lowRelief) * 100) / 100;
        const limit = db(this.lowLimit);
        if (relief !== this.sentRelief || limit !== this.sentLimit) {
            this.sentRelief = relief;
            this.sentLimit = limit;
            this.port.postMessage({ relief, limit });
        }
        this.since = 0;
        this.lowRelief = 1;
        this.lowLimit = 1;
    }
}

registerProcessor('output-stage', OutputStage);
