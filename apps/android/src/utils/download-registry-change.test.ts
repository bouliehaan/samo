import { describe, expect, it } from 'vitest';

import { type DownloadEntry } from '../services/download-manager';
import { applyDownloadRegistryChange } from './download-registry-change';

const entry = (id: string, overrides: Partial<DownloadEntry> = {}): DownloadEntry => ({
    collection: { id: 'album', sourceId: 'samo:1', title: 'Album', type: 'album' },
    enqueuedAt: 1,
    id,
    sourceUrl: 'http://server/stream',
    status: 'completed',
    title: id,
    trackId: id,
    ...overrides,
});

describe('applyDownloadRegistryChange', () => {
    it('replaces only the rows that moved and keeps the rest by identity', () => {
        const a = entry('a');
        const b = entry('b', { progress: 0.1, status: 'downloading' });
        const moved = entry('b', { progress: 0.2, status: 'downloading' });

        const result = applyDownloadRegistryChange([a, b], { removedIds: [], upserts: [moved] });

        expect(result.entries).toEqual([a, moved]);
        expect(result.entries[0]).toBe(a);
        expect(result.progressOnly).toBe(true);
    });

    it('reports a status change, a moved file, an added row and a removed row', () => {
        const a = entry('a', { localUri: 'file:///a', status: 'completed' });
        const b = entry('b', { status: 'downloading' });

        const finished = applyDownloadRegistryChange([a, b], {
            removedIds: [],
            upserts: [entry('b', { localUri: 'file:///b' })],
        });
        const relocated = applyDownloadRegistryChange([a, b], {
            removedIds: [],
            upserts: [entry('a', { localUri: 'content://a' })],
        });
        const added = applyDownloadRegistryChange([a, b], {
            removedIds: [],
            upserts: [entry('c', { status: 'queued' })],
        });
        const removed = applyDownloadRegistryChange([a, b], { removedIds: ['a'], upserts: [] });

        expect(finished.progressOnly).toBe(false);
        expect(relocated.progressOnly).toBe(false);
        expect(added.progressOnly).toBe(false);
        expect(added.entries.map((row) => row.id)).toEqual(['a', 'b', 'c']);
        expect(removed.progressOnly).toBe(false);
        expect(removed.entries).toEqual([b]);
    });
});
