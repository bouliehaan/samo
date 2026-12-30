import { describe, expect, it } from 'vitest';

import { type DownloadEntry, type DownloadStatus } from '../services/download-manager';
import { getDownloadedCollectionKey, getDownloadedTrackKey } from './download-keys';
import { getEntryProgress, summarizeDownloadEntries } from './download-progress';
import { DownloadRegistry } from './download-registry';

const SOURCE = 'samo:1';
const entry = (id: string, over: Partial<DownloadEntry> = {}): DownloadEntry => ({
    collection: { id: 'list', sourceId: SOURCE, title: 'List', type: 'playlist' },
    enqueuedAt: 1,
    id,
    localUri: over.status && over.status !== 'completed' ? undefined : `file:///${id}`,
    sourceUrl: 'http://server/stream',
    status: 'completed',
    title: id,
    trackId: id,
    ...over,
});
const inCollection = (id: string): DownloadEntry['collection'] => ({
    id,
    sourceId: SOURCE,
    title: id,
    type: 'album',
});
const LIST = getDownloadedCollectionKey(SOURCE, 'list');
const upsert = (...upserts: DownloadEntry[]) => ({ removedIds: [], upserts });

describe('DownloadRegistry', () => {
    it('replaces only the rows that moved and keeps the rest by identity and in place', () => {
        const [a, b] = [entry('a', { status: 'downloading' }), entry('b')];
        const registry = new DownloadRegistry([a, b]);
        const moved = entry('a', { progress: 0.2, status: 'downloading' });

        const change = registry.apply(upsert(moved));

        expect(change.progressOnly).toBe(true);
        expect([...change.collectionKeys]).toEqual([LIST]);
        expect(registry.list()).toEqual([moved, b]);
        expect(registry.list()[1]).toBe(b);
        expect(registry.list()).toBe(registry.list());
    });

    it('reports a status change, a moved file, an added row and a removed row', () => {
        const rows = () =>
            new DownloadRegistry([entry('a'), entry('b', { status: 'downloading' })]);

        expect(rows().apply(upsert(entry('b'))).progressOnly).toBe(false);
        expect(rows().apply(upsert(entry('a', { localUri: 'content://a' }))).progressOnly).toBe(
            false,
        );
        expect(rows().apply(upsert(entry('c', { status: 'queued' }))).progressOnly).toBe(false);
        expect(rows().apply({ removedIds: ['a'], upserts: [] }).progressOnly).toBe(false);
        expect(rows().apply({ removedIds: ['gone'], upserts: [] }).progressOnly).toBe(true);
    });

    it('ticks a playlist only when every song it waits for is here', () => {
        const registry = new DownloadRegistry([entry('a')]);
        expect(registry.isCollectionDownloaded(LIST)).toBe(true);
        for (const status of ['queued', 'downloading', 'failed'] as DownloadStatus[]) {
            registry.apply(upsert(entry('b', { status })));
            expect(registry.isCollectionDownloaded(LIST)).toBe(false);
            expect(registry.isTrackDownloaded(getDownloadedTrackKey(SOURCE, 'a'))).toBe(true);
            expect(registry.isTrackDownloaded(getDownloadedTrackKey(SOURCE, 'b'))).toBe(false);
            expect(registry.listDownloadedCollections()).toHaveLength(1);
        }
        // One the user cancelled is not waited for.
        registry.apply(upsert(entry('b', { status: 'canceled' })));
        expect(registry.isCollectionDownloaded(LIST)).toBe(true);
    });

    it('keeps the list of downloaded collections until one of them changes', () => {
        const registry = new DownloadRegistry([
            entry('a', { completedAt: 5 }),
            entry('b', { status: 'downloading' }),
        ]);
        const before = registry.listDownloadedCollections();

        registry.apply(upsert(entry('b', { progress: 0.5, status: 'downloading' })));
        expect(registry.listDownloadedCollections()).toBe(before);

        registry.apply(upsert(entry('b', { completedAt: 9 })));
        expect(registry.listDownloadedCollections()[0]?.latestCompletedAt).toBe(9);

        registry.apply({ removedIds: ['b'], upserts: [] });
        expect(registry.listDownloadedCollections()[0]?.latestCompletedAt).toBe(5);

        registry.apply({ removedIds: ['a'], upserts: [] });
        expect(registry.listDownloadedCollections()).toEqual([]);
        expect(registry.size).toBe(0);
    });

    it('finds a finished copy of a song in any playlist, and only one with its file', () => {
        const registry = new DownloadRegistry([
            entry('1', { status: 'queued', trackId: 'song' }),
            entry('2', { collection: inCollection('album'), trackId: 'song' }),
        ]);
        expect(registry.findFinished('song', SOURCE)?.id).toBe('2');
        registry.apply(
            upsert(
                entry('2', {
                    collection: inCollection('album'),
                    localUri: undefined,
                    trackId: 'song',
                }),
            ),
        );
        expect(registry.findFinished('song', SOURCE)).toBeUndefined();
        expect(registry.findFinished('song', 'samo:other')).toBeUndefined();
    });

    it('follows a retried song by its newest row', () => {
        const registry = new DownloadRegistry([
            entry('old', { status: 'failed', trackId: 'song' }),
            entry('new', { enqueuedAt: 2, progress: 0.5, status: 'downloading', trackId: 'song' }),
        ]);
        const song = getDownloadedTrackKey(SOURCE, 'song');
        expect(registry.getTrackProgress(song)).toBe(0.5);
        expect(registry.getCollectionProgress(LIST)?.progress).toBe(0.5);
        registry.apply({ removedIds: ['new'], upserts: [] });
        expect(registry.getTrackProgress(song)).toBeNull();
        expect(registry.getCollectionProgress(LIST)?.active).toBe(false);
    });

    it('moves a row filed under another collection', () => {
        const registry = new DownloadRegistry([entry('a')]);
        const change = registry.apply(upsert(entry('a', { collection: inCollection('album') })));
        expect(change.progressOnly).toBe(false);
        expect(change.collectionKeys.size).toBe(2);
        expect(registry.isCollectionDownloaded(LIST)).toBe(false);
        expect(registry.listCollection(LIST)).toEqual([]);
    });

    // The totals are kept, not counted, so hold them against a full count after
    // every one of a long run of arbitrary changes.
    it('never drifts from a full count of its rows', () => {
        let seed = 7;
        const random = (below: number) => {
            seed = (seed * 1103515245 + 12345) % 2147483648;
            return Math.floor((seed / 2147483648) * below);
        };
        const statuses: DownloadStatus[] = [
            'queued',
            'downloading',
            'completed',
            'failed',
            'canceled',
        ];
        const registry = new DownloadRegistry();
        const held = new Map<string, DownloadEntry>();
        for (let step = 0; step < 400; step += 1) {
            const id = `row${random(24)}`;
            if (random(9) === 0) {
                registry.apply({ removedIds: [id], upserts: [] });
                held.delete(id);
            } else {
                const row = entry(id, {
                    collection: inCollection(`c${random(3)}`),
                    completedAt: random(2) ? random(50) : undefined,
                    // Mostly unchanged, as a row's progress is; never a tie.
                    enqueuedAt:
                        (random(4) && held.get(id)?.enqueuedAt) || random(1_000_000) + step / 5000,
                    progress: random(100) / 100,
                    status: statuses[random(5)],
                    trackId: `song${random(8)}`,
                });
                registry.apply(upsert(row));
                held.set(id, row);
            }

            const recount = new DownloadRegistry(registry.list());
            expect(new Set(registry.list())).toEqual(new Set(held.values()));
            expect(
                registry
                    .listDownloadedCollections()
                    .map((c) => c.latestCompletedAt)
                    .sort(),
            ).toEqual(
                recount
                    .listDownloadedCollections()
                    .map((c) => c.latestCompletedAt)
                    .sort(),
            );
            for (let c = 0; c < 3; c += 1) {
                const key = getDownloadedCollectionKey(SOURCE, `c${c}`);
                const rows = registry.listCollection(key);
                const waiting = rows.filter((row) => row.status !== 'canceled');
                expect(registry.isCollectionDownloaded(key)).toBe(
                    waiting.length > 0 && waiting.every((row) => row.status === 'completed'),
                );
                const latest = new Map<string, DownloadEntry>();
                for (const row of rows) {
                    const current = latest.get(row.trackId);
                    if (!current || row.enqueuedAt > current.enqueuedAt)
                        latest.set(row.trackId, row);
                }
                const expected = summarizeDownloadEntries([...latest.values()]);
                const actual = registry.getCollectionProgress(key);
                expect(actual?.active ?? false).toBe(expected.active);
                expect(actual?.completed ?? false).toBe(expected.completed);
                expect(actual?.progress ?? 0).toBeCloseTo(expected.progress, 8);
                for (const [trackId, row] of registry.latestPerTrack(key) ?? []) {
                    expect(row.enqueuedAt).toBe(latest.get(trackId)!.enqueuedAt);
                    expect(getEntryProgress(row)).toBe(getEntryProgress(latest.get(trackId)));
                }
            }
        }
    });

    it('takes a change in a long queue in a fraction of a frame', () => {
        const rows = Array.from({ length: 5000 }, (_, index) =>
            entry(`row${index}`, {
                completedAt: index,
                status: index < 2500 ? 'completed' : 'queued',
            }),
        );
        const registry = new DownloadRegistry(rows);
        registry.getCollectionProgress(LIST);
        const before = process.cpuUsage();
        for (let index = 2500; index < 4500; index += 1) {
            registry.apply(upsert(entry(`row${index}`, { completedAt: index })));
            registry.getCollectionProgress(LIST, 5000);
            registry.isCollectionDownloaded(LIST);
            registry.listDownloadedCollections();
        }
        // Processor time, so a paused machine does not count. Counting the rows
        // again for each took several seconds.
        const { system, user } = process.cpuUsage(before);
        expect((system + user) / 1000).toBeLessThan(1500);
    });
});
