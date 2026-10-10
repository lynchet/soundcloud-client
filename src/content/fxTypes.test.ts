import { describe, it, expect } from 'vitest';
import { FX_DEFAULTS, FX_PRESETS, sanitizeFxState } from './fxTypes';

describe('sanitizeFxState', () => {
    it('clamps out-of-range values', () => {
        const s = sanitizeFxState({ speed: 9, bass: -99, reverbMix: 2, midFreq: 1 });
        expect(s.speed).toBe(1.5);
        expect(s.bass).toBe(-15);
        expect(s.reverbMix).toBe(1);
        expect(s.midFreq).toBe(400);
    });

    it('ignores garbage and keeps the base', () => {
        const s = sanitizeFxState({ speed: 'fast', treble: NaN, enabled: 'yes' }, { ...FX_DEFAULTS, speed: 0.8 });
        expect(s.speed).toBe(0.8);
        expect(s.treble).toBe(0);
        expect(s.enabled).toBe(true);
    });

    it('ships presets that survive sanitizing unchanged', () => {
        for (const preset of FX_PRESETS) {
            const merged = { ...FX_DEFAULTS, ...preset.values };
            expect(sanitizeFxState(merged)).toEqual(merged);
        }
    });
});
