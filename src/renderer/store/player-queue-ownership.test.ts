import { beforeEach, describe, expect, it, vi } from 'vitest';

import { playQueueAfterLongForm } from '/@/renderer/features/player/utils/play-queue-after-long-form';
import { usePlaybackOwnerStore } from '/@/renderer/store/playback-owner.store';
import { addToQueueByData, usePlayerStoreBase } from '/@/renderer/store/player.store';
import { Song } from '/@/shared/types/domain-types';
import { Play, PlayerStatus } from '/@/shared/types/types';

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
const source = () => usePlaybackOwnerStore.getState().source;
const player = () => usePlayerStoreBase.getState();

describe('queueing music while something else is playing', () => {
    beforeEach(() => {
        player().clearQueue();
        player().setPauseOnNextSongEnd(false);
        usePlaybackOwnerStore.getState().claim('podcast', { engine: 'web', mediaKey: 'episode' });
    });

    it.each([Play.LAST, Play.LAST_SHUFFLE, Play.NEXT, Play.NEXT_SHUFFLE])(
        'leaves the podcast playing when songs are added with %s',
        (type) => {
            const { session } = usePlaybackOwnerStore.getState();
            player().addToQueueByType([song('a'), song('b')], type);

            expect(usePlaybackOwnerStore.getState().session).toBe(session);
            expect(player().queue.default).toHaveLength(2);
        },
    );

    it('leaves the podcast playing when songs are dropped into the queue', async () => {
        await addToQueueByData(Play.LAST, [song('a')]);
        await addToQueueByData({ edge: 'bottom', uniqueId: player().queue.default[0] }, [
            song('b'),
        ]);

        expect(source()).toBe('podcast');
        expect(player().queue.default).toHaveLength(2);
    });

    it('still switches to music when a song is played now', () => {
        player().addToQueueByType([song('a')], Play.NOW);

        expect(source()).toBe('music');
        expect(player().player.status).toBe(PlayerStatus.PLAYING);
    });

    it('still takes over when nothing is playing', () => {
        usePlaybackOwnerStore.getState().release('podcast');
        player().addToQueueByType([song('a')], Play.LAST);

        expect(source()).toBe('music');
    });

    it('plays the queued music once the podcast ends', () => {
        player().addToQueueByType([song('a'), song('b')], Play.LAST);
        usePlaybackOwnerStore.getState().release('podcast');
        playQueueAfterLongForm();

        expect(source()).toBe('music');
        expect(player().player.index).toBe(0);
        expect(player().player.status).toBe(PlayerStatus.PLAYING);
    });

    it.each(['mediaPlay', 'mediaTogglePlayPause'] as const)(
        'starts the waiting queue with %s after the podcast was stopped',
        (press) => {
            player().addToQueueByType([song('a'), song('b')], Play.LAST);
            player()[press]();
            expect(source()).toBe('podcast');

            player().mediaPause();
            usePlaybackOwnerStore.getState().release('podcast');
            player()[press]();
            expect(source()).toBe('music');
            expect(player().player.index).toBe(0);
            expect(player().player.status).toBe(PlayerStatus.PLAYING);
        },
    );

    it('stays quiet at the end when the sleep timer says so, or nothing is queued', () => {
        usePlaybackOwnerStore.getState().release('podcast');
        playQueueAfterLongForm();
        expect(source()).toBeNull();

        usePlaybackOwnerStore.getState().claim('podcast');
        player().addToQueueByType([song('a')], Play.LAST);
        player().setPauseOnNextSongEnd(true);
        usePlaybackOwnerStore.getState().release('podcast');
        playQueueAfterLongForm();
        expect(source()).toBeNull();
    });
});
