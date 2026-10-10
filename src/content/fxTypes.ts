/** Shared between main, the shell renderer and the in-page audio engine. */
export interface FxState {
    enabled: boolean;
    /** Playback rate, 0.5 – 1.5 */
    speed: number;
    /** true = tape style (pitch drops with speed, the "slowed" sound) */
    pitchFollowsSpeed: boolean;
    /** Reverb wet amount, 0 – 1 */
    reverbMix: number;
    /** Reverb tail length in seconds, 0.4 – 8 */
    reverbDecay: number;
    /** Reverb pre-delay in ms, 0 – 120 */
    reverbPreDelay: number;
    /** Reverb tone, 0 (dark) – 1 (bright) */
    reverbTone: number;
    /** Low shelf gain in dB, ±15 */
    bass: number;
    /** High shelf gain in dB, ±15 */
    treble: number;
    low: number;
    lowFreq: number;
    mid: number;
    midFreq: number;
    high: number;
    highFreq: number;
    /** Output trim in dB, -12 – +6 */
    outputGain: number;
}

export interface FxEngineStatus {
    /** 'soundcloud' = spliced into SoundCloud's own WebAudio graph, 'direct' = engine-owned graph */
    route: 'soundcloud' | 'direct' | 'none';
    playing: boolean;
    reason?: string;
}

export const FX_DEFAULTS: FxState = {
    enabled: true,
    speed: 1,
    pitchFollowsSpeed: true,
    reverbMix: 0,
    reverbDecay: 2.8,
    reverbPreDelay: 20,
    reverbTone: 0.45,
    bass: 0,
    treble: 0,
    low: 0,
    lowFreq: 250,
    mid: 0,
    midFreq: 1000,
    high: 0,
    highFreq: 4000,
    outputGain: 0,
};

const RANGES: Record<keyof Omit<FxState, 'enabled' | 'pitchFollowsSpeed'>, [number, number]> = {
    speed: [0.5, 1.5],
    reverbMix: [0, 1],
    reverbDecay: [0.4, 8],
    reverbPreDelay: [0, 120],
    reverbTone: [0, 1],
    bass: [-15, 15],
    treble: [-15, 15],
    low: [-15, 15],
    lowFreq: [60, 600],
    mid: [-15, 15],
    midFreq: [400, 4000],
    high: [-15, 15],
    highFreq: [2000, 12000],
    outputGain: [-12, 6],
};

export function sanitizeFxState(input: unknown, base: FxState = FX_DEFAULTS): FxState {
    const out: FxState = { ...base };
    if (!input || typeof input !== 'object') return out;
    const src = input as Record<string, unknown>;
    if (typeof src.enabled === 'boolean') out.enabled = src.enabled;
    if (typeof src.pitchFollowsSpeed === 'boolean') out.pitchFollowsSpeed = src.pitchFollowsSpeed;
    for (const key of Object.keys(RANGES) as (keyof typeof RANGES)[]) {
        const value = Number(src[key]);
        if (src[key] === undefined || !isFinite(value)) continue;
        const [min, max] = RANGES[key];
        out[key] = Math.min(max, Math.max(min, value));
    }
    return out;
}

export interface FxPreset {
    id: string;
    name: string;
    values: Partial<FxState>;
}

const FLAT: Partial<FxState> = {
    speed: 1,
    pitchFollowsSpeed: true,
    reverbMix: 0,
    bass: 0,
    treble: 0,
    low: 0,
    mid: 0,
    high: 0,
    outputGain: 0,
};

export const FX_PRESETS: FxPreset[] = [
    { id: 'flat', name: 'Flat', values: { ...FLAT } },
    {
        id: 'slowed-reverb',
        name: 'Slowed + Reverb',
        values: {
            ...FLAT,
            speed: 0.82,
            reverbMix: 0.38,
            reverbDecay: 3.6,
            reverbPreDelay: 28,
            reverbTone: 0.35,
            bass: 3,
            treble: -2,
            outputGain: -1,
        },
    },
    {
        id: 'nightcore',
        name: 'Nightcore',
        values: { ...FLAT, speed: 1.25, treble: 2, bass: 1 },
    },
    {
        id: 'bass-boost',
        name: 'Bass Boost',
        values: { ...FLAT, bass: 9, low: 3, lowFreq: 120, mid: -1.5, outputGain: -4 },
    },
    {
        id: 'vocal',
        name: 'Vocal',
        values: { ...FLAT, bass: -3, low: -1.5, mid: 3.5, midFreq: 1800, high: 2, highFreq: 4500 },
    },
    {
        id: 'lofi',
        name: 'Lo-fi',
        values: {
            ...FLAT,
            speed: 0.94,
            reverbMix: 0.18,
            reverbDecay: 1.6,
            reverbTone: 0.2,
            bass: 2,
            treble: -9,
            high: -4,
            highFreq: 3500,
        },
    },
    {
        id: 'hall',
        name: 'Concert Hall',
        values: { ...FLAT, reverbMix: 0.32, reverbDecay: 5.5, reverbPreDelay: 45, reverbTone: 0.55 },
    },
];
