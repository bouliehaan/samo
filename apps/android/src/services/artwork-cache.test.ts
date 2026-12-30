import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createMemoryFileSystem } from '../test-support/memory-file-system';

type Fs = ReturnType<typeof createMemoryFileSystem>;

const fs = vi.hoisted(() => ({ current: undefined as unknown }));

vi.mock('expo-file-system/legacy', () => {
    const call =
        (name: string) =>
        (...args: unknown[]) =>
            (fs.current as Record<string, (...values: unknown[]) => unknown>)[name]!(...args);
    return {
        deleteAsync: call('deleteAsync'),
        documentDirectory: 'file:///data/',
        downloadAsync: call('downloadAsync'),
        getInfoAsync: call('getInfoAsync'),
        makeDirectoryAsync: call('makeDirectoryAsync'),
        moveAsync: call('moveAsync'),
        readAsStringAsync: call('readAsStringAsync'),
        readDirectoryAsync: call('readDirectoryAsync'),
        writeAsStringAsync: call('writeAsStringAsync'),
    };
});
vi.mock('../utils/artwork-size', () => ({
    COVER_CACHE_WIDTH: 512,
    withArtworkWidth: (url: string, width: number | undefined) =>
        width === undefined ? url : `${url}?width=${width}`,
}));

const DIR = 'file:///data/samo-artwork/';
const INDEX = `${DIR}index.json`;
const COVER = 'https://music.example.com/api/v1/media/images/cover_a/image';
const OTHER = 'https://music.example.com/api/v1/media/images/cover_b/image';

let memory: Fs;

const load = async () => import('./artwork-cache');

beforeEach(() => {
    vi.resetModules();
    vi.useRealTimers();
    memory = createMemoryFileSystem();
    fs.current = memory;
});

describe('artwork cache', () => {
    it('keeps its covers when the index was cut off mid-write', async () => {
        const first = await load();
        await first.getArtworkLocalUri(COVER);
        await first.getArtworkLocalUri(OTHER);
        memory.files.set(INDEX, '{"entries":{"abc":{"byt');

        vi.resetModules();
        const second = await load();
        expect(await second.getArtworkCacheSizeBytes()).toBeGreaterThan(0);
        expect(second.peekArtworkLocalUri(COVER)).not.toBeNull();
        expect(second.peekArtworkLocalUri(OTHER)).not.toBeNull();
    });

    // The phone adds up every file in a folder to say anything about it, and this
    // one holds the whole library's covers.
    it('never asks about the folder itself, however many covers it fetches', async () => {
        const asked = vi.spyOn(memory, 'getInfoAsync');
        const { prefetchArtworkUrls } = await load();
        await prefetchArtworkUrls([{ uri: COVER }, { uri: OTHER }]);
        expect(
            [...memory.files.values()].filter((text) => text.startsWith('downloaded')),
        ).toHaveLength(2);
        expect(asked.mock.calls.map(([uri]) => uri)).not.toContain(DIR);
    });

    it('makes its folder again after it was cleared', async () => {
        const { clearArtworkCache, getArtworkLocalUri } = await load();
        await getArtworkLocalUri(COVER);
        await clearArtworkCache();
        expect(await getArtworkLocalUri(OTHER)).not.toBeNull();
        expect(memory.dirs.has(DIR)).toBe(true);
    });

    it('starts over for covers kept under another naming scheme', async () => {
        memory.dirs.add(DIR);
        memory.files.set(`${DIR}oldname`, 'cover');
        memory.files.set(INDEX, JSON.stringify({ entries: { oldname: { bytes: 5 } }, version: 1 }));
        const { getArtworkCacheSizeBytes } = await load();
        expect(await getArtworkCacheSizeBytes()).toBe(0);
        expect(memory.files.has(`${DIR}oldname`)).toBe(false);
    });

    it('does not take a half-downloaded cover for a whole one', async () => {
        memory.dirs.add(DIR);
        memory.files.set(`${DIR}abc.part`, 'half');
        const { getArtworkCacheSizeBytes } = await load();
        expect(await getArtworkCacheSizeBytes()).toBe(0);
    });

    it('leaves the cover it has when a new copy fails', async () => {
        const { getArtworkLocalUri, peekArtworkLocalUri, prefetchArtworkUrls } = await load();
        const uri = await getArtworkLocalUri(COVER);
        const kept = memory.files.get(uri!);
        memory.downloadAsync = async () => {
            throw new Error('connection reset');
        };
        await prefetchArtworkUrls([{ uri: COVER }]);
        expect(memory.files.get(uri!)).toBe(kept);
        expect(peekArtworkLocalUri(COVER)).toBe(uri);
    });

    it('tells only the views waiting for the cover that landed', async () => {
        const { getArtworkCacheSizeBytes, getArtworkLocalUri, subscribeArtworkCover } =
            await load();
        await getArtworkCacheSizeBytes();
        const waiting = vi.fn();
        const other = vi.fn();
        subscribeArtworkCover(COVER, waiting);
        subscribeArtworkCover(OTHER, other);
        await getArtworkLocalUri(COVER);
        expect(waiting).toHaveBeenCalledTimes(1);
        expect(other).not.toHaveBeenCalled();
    });

    it('tells every waiting view once the index has loaded', async () => {
        const { getArtworkCacheSizeBytes, subscribeArtworkCover } = await load();
        const waiting = vi.fn();
        const stop = subscribeArtworkCover(COVER, waiting);
        await getArtworkCacheSizeBytes();
        expect(waiting).toHaveBeenCalledTimes(1);
        stop();
    });
});
