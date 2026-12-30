import { describe, expect, it } from 'vitest';

import { compareText, compareTextLoosely } from './compare-text';

const WORDS = ['b', 'A', 'a', 'é', 'e', 'Z', '10', '9', '', 'the end', 'The End', 'zebra'];

describe('compare-text', () => {
    it('orders exactly as localeCompare does', () => {
        for (const left of WORDS) {
            for (const right of WORDS) {
                expect(Math.sign(compareText(left, right))).toBe(
                    Math.sign(left.localeCompare(right)),
                );
            }
        }
    });

    it('ignores case and accents when asked to', () => {
        expect(compareTextLoosely('The End', 'the end')).toBe(0);
        expect(compareTextLoosely('é', 'E')).toBe(0);
        expect(compareTextLoosely('a', 'b')).toBeLessThan(0);
    });
});
