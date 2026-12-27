import { usePlayerStoreBase } from '/@/renderer/store/player.store';

/**
 * Music queued while a podcast or audiobook was playing starts once that reaches its
 * end, unless the sleep timer is set to stop there.
 */
export const playQueueAfterLongForm = () => {
    const { mediaPlayByIndex, player, queue } = usePlayerStoreBase.getState();

    if (queue.default.length === 0 || player.pauseOnNextSongEnd) {
        return;
    }

    mediaPlayByIndex(Math.max(0, player.index));
};
