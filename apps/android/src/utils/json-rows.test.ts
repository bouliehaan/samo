import { describe, expect, it } from 'vitest';

import { parseRows, stringifyRows } from './json-rows';

const rows = [
    { id: 'a', title: 'one,\n[two]\n]' },
    { id: 'b', list: [1, { c: null }] },
];

describe('json rows', () => {
    it('writes ordinary JSON', async () => {
        expect(JSON.parse(await stringifyRows(rows))).toEqual(rows);
        expect(JSON.parse(await stringifyRows([]))).toEqual([]);
    });

    it('reads back its own layout and any other', async () => {
        expect(await parseRows(await stringifyRows(rows))).toEqual(rows);
        expect(await parseRows(JSON.stringify(rows))).toEqual(rows);
        expect(await parseRows(JSON.stringify(rows, null, 2))).toEqual(rows);
        expect(await parseRows('[]')).toEqual([]);
    });

    it('has nothing to give for a broken file', async () => {
        expect(await parseRows('')).toBeNull();
        expect(await parseRows('{"a":1}')).toBeNull();
        expect(await parseRows((await stringifyRows(rows)).slice(0, -9))).toBeNull();
    });
});
