import { describe, expect, it } from 'vitest';

import { type DownloadEntry, type DownloadStatus } from '../services/download-manager';

import {
    type CardFile,
    findSpareCopies,
    holdAgainstCard,
    isResurrectableSidecarEntry,
    isSidecarRecoverable,
    REGISTRY_SIDECAR_FILENAME,
} from './download-reconcile';

const entry = (over: Partial<DownloadEntry> & Pick<DownloadEntry, 'id'>): DownloadEntry => ({
    collection: {
        id: 'col',
        sourceId: 'samo:https://host',
        title: 'Collection',
        type: 'podcast',
    },
    enqueuedAt: 1,
    sourceUrl: 'https://host/stream',
    status: 'completed' as DownloadStatus,
    title: over.title ?? 'Track',
    trackId: over.trackId ?? over.id,
    ...over,
});

// A SAF document URI as Android hands them back for a file in the chosen tree —
// the same shape both the entry's localUri and the tree listing carry.
const treeDoc = (name: string): string =>
    'content://com.android.externalstorage.documents/tree/6886-6631%3AMusic' +
    `/document/6886-6631%3AMusic%2F${name}.audio`;

describe('sidecar eligibility', () => {
    // The round-2 bug: "Doomsday (instrumental)" + 2 Johnny Dollar episodes sat
    // in a failed/canceled state, Remove worked, but they came back on the next
    // mount because discovery recovered them from the sidecar. Only completed
    // rows may be recovered, and only completed+file rows may be written.
    it('never resurrects non-completed sidecar rows', () => {
        for (const status of ['queued', 'downloading', 'failed', 'canceled'] as DownloadStatus[]) {
            expect(
                isResurrectableSidecarEntry(
                    entry({ id: status, status, localUri: 'content://x/doc/1.audio' }),
                ),
            ).toBe(false);
        }
        expect(
            isResurrectableSidecarEntry(
                entry({ id: 'c', status: 'completed', localUri: 'content://x/doc/1.audio' }),
            ),
        ).toBe(true);
    });

    it('writes only completed rows that have a file into the manifest', async () => {
        const rows = [
            entry({ id: 'done', status: 'completed', localUri: 'content://x/doc/1.audio' }),
            entry({ id: 'done-nofile', status: 'completed', localUri: undefined }),
            entry({ id: 'failed', status: 'failed' as DownloadStatus }),
            entry({ id: 'canceled', status: 'canceled' as DownloadStatus }),
            entry({ id: 'queued', status: 'queued' as DownloadStatus }),
        ];
        expect(rows.filter(isSidecarRecoverable).map((e) => e.id)).toEqual(['done']);
    });
});

const tree = 'content://com.android.externalstorage.documents/tree/ABCD-1234%3Asamo';
const at = (name: string) => `${tree}/document/ABCD-1234%3Asamo%2F${encodeURIComponent(name)}`;
const file = (name: string, size = 100): CardFile => ({ name, size, uri: at(name) });
const song = (over: Partial<DownloadEntry> = {}) =>
    entry({ id: 'row', totalBytes: 100, trackId: 'a', localUri: at('a.audio'), ...over });

describe('holdAgainstCard', () => {
    const ourList = file(REGISTRY_SIDECAR_FILENAME, 2);
    const hold = (rows: DownloadEntry[], files: CardFile[]) =>
        holdAgainstCard(rows, tree, [...files, ourList]);
    const nothing = { missingIds: [], moved: {} };

    it('misses a download only when no copy of its song is there', async () => {
        expect(await hold([song()], [file('a.audio')])).toEqual(nothing);
        expect(await hold([song()], [file('b.audio')])).toEqual({ missingIds: ['row'], moved: {} });
    });

    // Seen on a phone: "a.audio (4)" was never listed, so every start
    // dropped the song and fetched it again, to be written as "a.audio (5)".
    it('knows the file of a name that was taken', async () => {
        const row = song({ localUri: at('a.audio (4)') });
        expect(await hold([row], [file('a.audio (4)')])).toEqual(nothing);
    });

    it('settles every row of a song on its plain file', async () => {
        const rows = [
            song({ id: 'one', localUri: at('a.audio (10)') }),
            song({ id: 'two', localUri: at('a.audio (2)') }),
        ];
        const files = [file('a.audio (10)'), file('a.audio (2)'), file('a.audio')];
        expect((await hold(rows, files)).moved).toEqual({ one: at('a.audio'), two: at('a.audio') });
        expect((await hold(rows, files.slice(0, 2))).moved).toEqual({ one: at('a.audio (2)') });
    });

    it('takes an empty or cut file for no file', async () => {
        expect((await hold([song()], [file('a.audio', 0)])).missingIds).toEqual(['row']);
        expect((await hold([song()], [file('a.audio', 60)])).missingIds).toEqual(['row']);
        expect(await hold([song()], [file('a.audio', 0), file('a.audio (1)')])).toEqual({
            missingIds: [],
            moved: { row: at('a.audio (1)') },
        });
        // The card will not say how long it is.
        expect(await hold([song()], [file('a.audio', -1)])).toEqual(nothing);
    });

    it('uses the copy on the card for a song still on the phone', async () => {
        const row = song({ localUri: 'file:///data/a.audio' });
        expect((await hold([row], [file('a.audio')])).moved).toEqual({ row: at('a.audio') });
        expect(await hold([row], [])).toEqual(nothing);
    });

    it('matches however the address is encoded', async () => {
        expect(
            await hold([song({ localUri: decodeURIComponent(at('a.audio')) })], [file('a.audio')]),
        ).toEqual(nothing);
    });

    it('lets go of nothing when the folder may not have been read', async () => {
        expect(await holdAgainstCard([song()], tree, [])).toEqual(nothing);
        expect(await holdAgainstCard([song()], tree, [file('b.audio')])).toEqual(nothing);
        // Good copies are still good news.
        const row = song({ localUri: at('a.audio (4)') });
        expect((await holdAgainstCard([row], tree, [file('a.audio')])).moved).toEqual({
            row: at('a.audio'),
        });
    });

    it('gives a waiting download the song that is on the card already', async () => {
        for (const status of ['queued', 'failed'] as const) {
            const row = song({ localUri: undefined, status });
            expect((await hold([row], [file('a.audio')])).moved).toEqual({ row: at('a.audio') });
            expect((await hold([row], [file('a.audio', 0), file('a.audio (2)')])).moved).toEqual({
                row: at('a.audio (2)'),
            });
            // Cut short, or nothing to measure it by.
            expect(await hold([row], [file('a.audio', 60)])).toEqual(nothing);
            expect(await hold([{ ...row, totalBytes: undefined }], [file('a.audio')])).toEqual(
                nothing,
            );
        }
        for (const status of ['downloading', 'canceled'] as const) {
            expect(await hold([song({ localUri: undefined, status })], [file('a.audio')])).toEqual(
                nothing,
            );
        }
    });

    it('leaves alone what was never in this folder, and what is not finished', async () => {
        const elsewhere = 'content://com.android.externalstorage.documents/tree/0000-0000%3Aold';
        expect(await hold([song({ localUri: `${elsewhere}/document/x.audio` })], [])).toEqual(
            nothing,
        );
        expect(await hold([song({ localUri: undefined, status: 'queued' })], [])).toEqual(nothing);
    });
});

describe('findSpareCopies', () => {
    const names = (rows: DownloadEntry[], files: CardFile[]) =>
        findSpareCopies(rows, files).map((spare) => spare.name);

    it('spares every file but the one in use', () => {
        const files = [file('a.audio'), file('a.audio (1)'), file('a.audio (2)', 0)];
        expect(names([song()], files)).toEqual(['a.audio (1)', 'a.audio (2)']);
    });

    it('keeps them all while the one in use is damaged or gone', () => {
        expect(names([song()], [file('a.audio', 0), file('a.audio (1)')])).toEqual([]);
        expect(names([song()], [file('a.audio (1)')])).toEqual([]);
    });

    it('does not judge songs that are not downloads', () => {
        expect(names([song()], [file('a.audio'), file('b.audio'), file('b.audio (1)')])).toEqual(
            [],
        );
    });
});
