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
        getInfoAsync: call('getInfoAsync'),
        makeDirectoryAsync: call('makeDirectoryAsync'),
        moveAsync: call('moveAsync'),
        readAsStringAsync: call('readAsStringAsync'),
        readDirectoryAsync: call('readDirectoryAsync'),
        writeAsStringAsync: call('writeAsStringAsync'),
    };
});

let memory: Fs;

const load = async () => import('./fs-storage');

beforeEach(() => {
    vi.resetModules();
    memory = createMemoryFileSystem();
    fs.current = memory;
});

describe('fs-storage', () => {
    it('reads back what was written', async () => {
        const { fsGetItem, fsSetItem } = await load();
        await fsSetItem('a', 'one');
        expect(await fsGetItem('a')).toBe('one');
        expect(await fsGetItem('b')).toBeNull();
    });

    it('keeps the last of several values written at once', async () => {
        const { fsGetItem, fsSetItem } = await load();
        await Promise.all(['one', 'two', 'three'].map((value) => fsSetItem('a', value)));
        expect(await fsGetItem('a')).toBe('three');
        expect([...memory.files.keys()].filter((name) => name.endsWith('.tmp'))).toEqual([]);
    });

    it('reads a value whose write has not finished', async () => {
        const { fsGetItem, fsSetItem } = await load();
        void fsSetItem('a', 'one');
        expect(await fsGetItem('a')).toBe('one');
    });

    it('never leaves the key without a value while replacing it', async () => {
        const { fsSetItem } = await load();
        await fsSetItem('a', 'one');
        const uri = [...memory.files.keys()].find((name) => name.endsWith('.json'))!;
        const seen = new Set<string | undefined>();
        const watch = setInterval(() => seen.add(memory.files.get(uri)), 0);
        await fsSetItem('a', 'two');
        clearInterval(watch);
        expect(seen.has(undefined)).toBe(false);
        expect(memory.files.get(uri)).toBe('two');
    });

    it('keeps the old value when a write fails, and still takes the next one', async () => {
        const { fsGetItem, fsSetItem } = await load();
        await fsSetItem('a', 'one');
        const write = memory.writeAsStringAsync;
        memory.writeAsStringAsync = async () => {
            throw new Error('disk full');
        };
        await fsSetItem('a', 'two');
        expect(await fsGetItem('a')).toBe('one');
        memory.writeAsStringAsync = write;
        await fsSetItem('a', 'three');
        expect(await fsGetItem('a')).toBe('three');
    });

    it('keeps every setting however many there are, and drops only retired caches', async () => {
        const { fsGetItem, fsRemoveRetiredCaches, fsSetItem } = await load();
        for (let index = 0; index < 200; index += 1) {
            await fsSetItem(`setting-${index}`, String(index));
        }
        await fsSetItem('samo.android.detail-cache.v2.album-1', '{}');
        await fsRemoveRetiredCaches();
        expect(await fsGetItem('setting-0')).toBe('0');
        expect(await fsGetItem('setting-199')).toBe('199');
        expect(await fsGetItem('samo.android.detail-cache.v2.album-1')).toBeNull();
    });
});
