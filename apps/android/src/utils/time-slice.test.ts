import { describe, expect, it } from 'vitest';

import { createBreather, mapInSlices } from './time-slice';

const work = (ms: number) => {
    const until = performance.now() + ms;
    while (performance.now() < until) {
        // busy
    }
};

describe('mapInSlices', () => {
    it('keeps the order and leaves out what maps to nothing', async () => {
        expect(await mapInSlices([1, 2, 3, 4], (n) => (n % 2 ? n * 10 : null))).toEqual([10, 30]);
        expect(await mapInSlices([], () => 1)).toEqual([]);
    });

    it('lets what is waiting go first instead of holding the thread to the end', async () => {
        const order: string[] = [];
        setTimeout(() => order.push('tap'), 0);
        await mapInSlices(Array.from({ length: 20 }), () => {
            work(2);
            return 1;
        });
        order.push('done');
        expect(order).toEqual(['tap', 'done']);
    });

    it('does not wait at all for a short list', () => {
        expect(createBreather()()).toBeUndefined();
    });
});
