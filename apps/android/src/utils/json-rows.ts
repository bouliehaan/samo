import { safeParseJson } from './json';
import { mapInSlices } from './time-slice';

// A long list as ordinary JSON, laid out with one row to a line. `JSON.parse`
// and `JSON.stringify` of a few thousand rows hold the JS thread, and so every
// tap, until they are through. A row at a time they can be done in slices, and
// a line break is never part of a row: JSON writes one inside a string as \n.

const START = '[\n';
const BETWEEN = ',\n';
const END = '\n]';

export const stringifyRows = async (rows: readonly unknown[]): Promise<string> =>
    rows.length === 0
        ? '[]'
        : START + (await mapInSlices(rows, (row) => JSON.stringify(row))).join(BETWEEN) + END;

/** Null when `raw` holds no list. Reads a list laid out any other way too. */
export const parseRows = async (raw: string): Promise<null | unknown[]> => {
    const text = raw.trim();
    if (text.startsWith(START) && text.endsWith(END)) {
        const lines = text.slice(START.length, -END.length).split(BETWEEN);
        const rows = await mapInSlices(lines, (line) => safeParseJson<unknown>(line));
        // Laid out by something else after all, if a line is not a whole row.
        if (rows.length === lines.length) return rows;
    }
    const parsed = safeParseJson<unknown>(text);
    return Array.isArray(parsed) ? parsed : null;
};
