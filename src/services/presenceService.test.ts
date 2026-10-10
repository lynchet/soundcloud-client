import { describe, it, expect } from 'vitest';
import { parseTimeToMs } from './presenceService';

describe('parseTimeToMs', () => {
    it('parses M:SS and H:MM:SS', () => {
        expect(parseTimeToMs('3:45')).toBe(225_000);
        expect(parseTimeToMs('1:02:03')).toBe(3_723_000);
    });

    it('keeps the sign of remaining-time readouts', () => {
        expect(parseTimeToMs('-2:31')).toBe(-151_000);
    });

    it('treats junk as zero', () => {
        expect(parseTimeToMs('')).toBe(0);
        expect(parseTimeToMs('abc')).toBe(0);
    });
});
