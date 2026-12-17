import { describe, expect, it } from 'vitest';

import { type DownloadEntry, type DownloadStatus } from '../services/download-manager';

import { buildDownloadedCollectionSnapshot } from './downloaded-collections';
import { getDownloadedCollectionKey } from './download-keys';

const entry = (
    over: Omit<Partial<DownloadEntry>, 'collection'> &
        Pick<DownloadEntry, 'id'> & { collection?: Partial<DownloadEntry['collection']> },
): DownloadEntry => ({
    ...over,
    collection: {
        id: 'playlist-1',
        sourceId: 'samo:https://host',
        title: 'Playlist',
        type: 'playlist',
        ...over.collection,
    },
    enqueuedAt: 1,
    sourceUrl: 'https://host/stream',
    status: (over.status ?? 'completed') as DownloadStatus,
    title: over.title ?? 'Track',
    trackId: over.trackId ?? over.id,
});

describe('buildDownloadedCollectionSnapshot', () => {
    const playlistKey = getDownloadedCollectionKey('samo:https://host', 'playlist-1');

    it('ticks a playlist only when every song it waits for is here', () => {
        const done = entry({ id: 'a' });
        expect(buildDownloadedCollectionSnapshot([done]).keys.has(playlistKey)).toBe(true);
        for (const status of ['queued', 'downloading', 'failed'] as DownloadStatus[]) {
            const { collections, keys, trackKeys } = buildDownloadedCollectionSnapshot([
                done,
                entry({ id: 'b', status }),
            ]);
            expect(keys.has(playlistKey)).toBe(false);
            expect(collections).toHaveLength(1);
            expect(trackKeys.size).toBe(1);
        }
    });

    it('does not wait for a song the user cancelled', () => {
        const entries = [entry({ id: 'a' }), entry({ id: 'b', status: 'canceled' })];
        expect(buildDownloadedCollectionSnapshot(entries).keys.has(playlistKey)).toBe(true);
    });

    it('says so when only the tick changed', () => {
        const before = buildDownloadedCollectionSnapshot([entry({ id: 'a' })]);
        const after = buildDownloadedCollectionSnapshot([
            entry({ id: 'a' }),
            entry({ id: 'b', status: 'queued' }),
        ]);
        expect(after.signature).not.toBe(before.signature);
    });
});
