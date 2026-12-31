import { useEffect, useRef } from 'react';

import { rememberMusicPlaybackSession } from '/@/renderer/store/last-playback-session.store';
import { usePlaybackOwnerStore } from '/@/renderer/store/playback-owner.store';
import {
    getQueue,
    subscribeCurrentTrack,
    subscribePlayerStatus,
    usePlayerStoreBase,
} from '/@/renderer/store/player.store';
import { subscribePlayerProgress, useTimestampStoreBase } from '/@/renderer/store/timestamp.store';
import { PlayerStatus } from '/@/shared/types/types';

// How far the song may have moved from its saved position, in seconds. Nothing is saved on the
// way out, so this is what a quit can lose. A seek is further than this and is saved at once.
const POSITION_STEP_S = 2;

/**
 * Keeps `last-playback-session-store.session` in sync with what's actually playing in the
 * music source so a relaunch can resume the same track at the same position. Three signals
 * drive a write:
 *
 *   1. The current track changes → stamp the new `songRef` and reset `position` to 0.
 *      This carries the queue's current selection across launches even when the queue
 *      itself isn't persisted (kind: 'song' lifeboat).
 *   2. The active source flips to/away from `music` → flush on entry so radio→music
 *      handoffs don't strand a stale audiobook session as "the last thing you played".
 *      Also clear the queue when switching away from music.
 *   3. The position has moved by `POSITION_STEP_S`, or the song is paused → save it.
 *
 * The hook is renderless and lives in the player tree alongside other always-on hooks.
 */
export const useRememberMusicSession = () => {
    // We don't want the periodic flush to fire when audiobook/podcast/radio owns playback —
    // those sources do their own session bookkeeping and the music timestamp is stale.
    const isMusicSourceRef = useRef(usePlaybackOwnerStore.getState().source === 'music');

    useEffect(() => {
        let savedPosition = 0;

        const unsubSource = usePlaybackOwnerStore.subscribe((state, prev) => {
            const isMusic = state.source === 'music';
            const wasMusic = prev.source === 'music';
            isMusicSourceRef.current = isMusic;

            // Stamp on entry so the session reflects "you were last in music" the moment
            // the source claims it, even before the next song change.
            if (isMusic && !wasMusic) {
                writeSessionFromStore();
            }

            // Clear the music queue when switching away from music
            if (wasMusic && !isMusic) {
                usePlayerStoreBase.getState().clearQueue();
            }
        });

        const unsubTrack = subscribeCurrentTrack(({ song }) => {
            if (!isMusicSourceRef.current) return;
            if (!song?.id || !song?._serverId) return;
            savedPosition = 0;
            const context = usePlayerStoreBase.getState().player.context;
            rememberMusicPlaybackSession({
                context,
                position: 0,
                songRef: { serverId: song._serverId, songId: song.id },
            });
        });

        const unsubProgress = subscribePlayerProgress(({ timestamp }) => {
            if (!isMusicSourceRef.current) return;
            if (Math.abs(timestamp - savedPosition) < POSITION_STEP_S) return;
            savedPosition = timestamp;
            writeSessionFromStore();
        });

        const unsubStatus = subscribePlayerStatus(({ status }) => {
            if (!isMusicSourceRef.current || status !== PlayerStatus.PAUSED) return;
            writeSessionFromStore();
        });

        return () => {
            unsubSource();
            unsubTrack();
            unsubProgress();
            unsubStatus();
        };
    }, []);
};

const writeSessionFromStore = () => {
    const player = usePlayerStoreBase.getState();
    const queue = getQueue(undefined, player);
    const song = queue.items[player.player.index];
    if (!song?.id || !song?._serverId) return;

    const position = useTimestampStoreBase.getState().timestamp;
    rememberMusicPlaybackSession({
        context: player.player.context,
        position,
        songRef: { serverId: song._serverId, songId: song.id },
    });
};

export const RememberMusicSessionHook = () => {
    useRememberMusicSession();
    return null;
};
