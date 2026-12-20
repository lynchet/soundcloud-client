/**
 * Volume normalisation, Spotify style: each track is measured (ITU-R BS.1770 integrated
 * loudness, in LUFS) and turned up or down to a common target, so quiet uploads stop
 * sounding weak next to loud ones. The meter runs while the track plays; a track played
 * before starts at its remembered loudness straight away.
 */

export type NormalizeMode = 'off' | 'quiet' | 'normal' | 'loud';

/** Spotify's three levels. SoundCloud masters are often louder than -14, so 'loud' is the default. */
export const NORMALIZE_TARGETS: Record<Exclude<NormalizeMode, 'off'>, number> = {
    quiet: -19,
    normal: -14,
    loud: -11,
};

export const NORMALIZE_MODES: NormalizeMode[] = ['off', 'quiet', 'normal', 'loud'];

/** Never turn a track down more than this, or up more than this (dB). */
export const MAX_CUT = 12;
export const MAX_BOOST = 9;
/** Where Quiet and Normal stop lifting a track: its highest peak may reach this (dBFS), no further. */
export const PEAK_CEILING = -1;
/** Loudness assumed for a track not heard yet, until the meter has enough of it. */
export const DEFAULT_LOUDNESS = -10;
/** Seconds of measured audio before the measurement fully replaces the starting guess. */
const TRUST_SECONDS = 15;
const BLOCKS_PER_SECOND = 10;

const ABSOLUTE_GATE = -70;
const RELATIVE_GATE = 10;

export const blockLoudness = (meanSquare: number) => -0.691 + 10 * Math.log10(meanSquare);

/** BS.1770 integrated loudness of 400 ms blocks (given as mean squares), or null if all are silent. */
export function integratedLoudness(blocks: ArrayLike<number>): number | null {
    let sum = 0;
    let n = 0;
    const floor = Math.pow(10, (ABSOLUTE_GATE + 0.691) / 10);
    for (let i = 0; i < blocks.length; i++) {
        if (blocks[i] > floor) {
            sum += blocks[i];
            n++;
        }
    }
    if (!n) return null;
    const gate = Math.pow(10, (blockLoudness(sum / n) - RELATIVE_GATE + 0.691) / 10);
    sum = 0;
    n = 0;
    for (let i = 0; i < blocks.length; i++) {
        if (blocks[i] > floor && blocks[i] > gate) {
            sum += blocks[i];
            n++;
        }
    }
    return n ? blockLoudness(sum / n) : null;
}

/**
 * Gain (dB) that brings a track of `loudness` LUFS to the mode's target. Quiet and Normal
 * stop where the track's own peaks (`peakDb`, dBFS) would reach the ceiling, so a soft,
 * dynamic track is never squeezed to hit the number; Loud is allowed past that and leans
 * on the limiter. Both are Spotify's published rules.
 */
export function gainFor(mode: NormalizeMode, loudness: number, peakDb?: number): number {
    if (mode === 'off') return 0;
    const gain = Math.max(-MAX_CUT, Math.min(MAX_BOOST, NORMALIZE_TARGETS[mode] - loudness));
    if (mode === 'loud' || gain <= 0 || peakDb === undefined) return gain;
    return Math.max(0, Math.min(gain, PEAK_CEILING - peakDb));
}

/** Blends the starting guess into the measurement as more of the track is heard. */
export function estimate(prior: number, measured: number | null, measuredBlocks: number): number {
    if (measured === null) return prior;
    const w = Math.min(1, measuredBlocks / (TRUST_SECONDS * BLOCKS_PER_SECOND));
    return prior + (measured - prior) * w;
}

/**
 * Remembered loudness (and peak, dBFS) per track, kept in localStorage, newest last, capped.
 * Stored as [id, loudness, peak]; entries from before peaks were kept have just two fields.
 */
export class LoudnessCache {
    private map: Map<string, [loudness: number, peak?: number]>;

    constructor(
        private readonly key = 'loudness-cache',
        private readonly limit = 3000,
        private readonly storage: Pick<Storage, 'getItem' | 'setItem'> | null = globalThis.localStorage ?? null,
    ) {
        this.map = new Map();
        const num = (v: unknown): v is number => typeof v === 'number' && isFinite(v);
        try {
            const raw = this.storage?.getItem(key);
            const entries: unknown = raw ? JSON.parse(raw) : [];
            if (Array.isArray(entries))
                for (const e of entries)
                    if (Array.isArray(e) && typeof e[0] === 'string' && num(e[1]))
                        this.map.set(e[0], num(e[2]) ? [e[1], e[2]] : [e[1]]);
        } catch {
            this.map.clear();
        }
    }

    get(id: string): number | undefined {
        return this.map.get(id)?.[0];
    }

    peak(id: string): number | undefined {
        return this.map.get(id)?.[1];
    }

    set(id: string, loudness: number, peakDb?: number): void {
        const round = (v: number) => Math.round(v * 10) / 10;
        this.map.delete(id);
        this.map.set(id, peakDb === undefined ? [round(loudness)] : [round(loudness), round(peakDb)]);
        while (this.map.size > this.limit) this.map.delete(this.map.keys().next().value as string);
        try {
            this.storage?.setItem(this.key, JSON.stringify([...this.map].map(([k, v]) => [k, ...v])));
        } catch {
            /* storage full or blocked: normalising still works, it just isn't remembered */
        }
    }

    /** Typical loudness of what has been played, as the guess for a new track. */
    typical(): number {
        const values = [...this.map.values()]
            .slice(-50)
            .map((v) => v[0])
            .sort((a, b) => a - b);
        return values.length ? values[Math.floor(values.length / 2)] : DEFAULT_LOUDNESS;
    }
}
