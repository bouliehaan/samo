import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
    moveMusicStartPosition,
    setMusicStartPosition,
    takeMusicStartPosition,
} from '/@/renderer/store/music-start-position';
import { usePlayerStoreBase } from '/@/renderer/store/player.store';
import { useTimestampStoreBase } from '/@/renderer/store/timestamp.store';
import { Song } from '/@/shared/types/domain-types';

// Read at import time by the logger, and by zustand's storage.
vi.hoisted(() => {
    const store = new Map<string, string>();
    (globalThis as unknown as { localStorage: Storage }).localStorage = {
        clear: () => store.clear(),
        getItem: (key: string) => store.get(key) ?? null,
        key: (index: number) => [...store.keys()][index] ?? null,
        get length() {
            return store.size;
        },
        removeItem: (key: string) => void store.delete(key),
        setItem: (key: string, value: string) => void store.set(key, String(value)),
    } as Storage;
});

// Its schemas run DOMPurify on import, which needs a real page.
vi.mock('/@/renderer/utils/sanitize', () => ({ sanitize: (html: string) => html }));
vi.mock('idb-keyval', () => ({ del: vi.fn(), get: vi.fn(), set: vi.fn() }));

const song = (id: string) => ({ _serverId: 'server', id, name: id }) as Song;
const player = () => usePlayerStoreBase.getState();
const current = () => player().queue.default[player().player.index];

describe('where a restored song begins', () => {
    beforeEach(() => setMusicStartPosition(undefined, 0));

    it('waits for the song however long the engine takes, and is used once', () => {
        player().setQueue([song('a')], 0, 45, undefined, false);

        expect(useTimestampStoreBase.getState().timestamp).toBe(45);
        expect(takeMusicStartPosition(current())).toBe(45);
        expect(takeMusicStartPosition(current())).toBe(0);
    });

    it('is not given to another song', () => {
        setMusicStartPosition('a', 45);
        expect(takeMusicStartPosition('b')).toBe(0);
        expect(takeMusicStartPosition('a')).toBe(0);
    });

    it('follows a seek made before the song is loaded', () => {
        setMusicStartPosition('a', 45);
        expect(moveMusicStartPosition('a', 0)).toBe(true);
        expect(moveMusicStartPosition('a', 70)).toBe(true);
        expect(takeMusicStartPosition('a')).toBe(70);
    });

    it('leaves seeks alone once the song is loaded', () => {
        setMusicStartPosition('a', 45);
        takeMusicStartPosition('a');
        expect(moveMusicStartPosition('a', 70)).toBe(false);
    });

    it('is dropped when a song is picked to play from its beginning', () => {
        player().setQueue([song('a')], 0, 45, undefined, false);
        player().mediaPlayByIndex(0);
        expect(takeMusicStartPosition(current())).toBe(0);
    });
});
