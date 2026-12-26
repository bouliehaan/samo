import { useAudiobookStore } from '/@/renderer/store/audiobook.store';
import { usePlaybackOwnerStore } from '/@/renderer/store/playback-owner.store';
import { usePodcastStore } from '/@/renderer/store/podcast.store';

/**
 * A podcast or audiobook restored at launch is on screen but has no stream yet, so
 * setting the player to "playing" alone makes no sound. Every way of pressing play goes
 * through here first: button, keyboard, media keys, headphones, menu and remote.
 *
 * Returns true when this took care of the press, also while the stream is still loading.
 */
export const startRestoredLongForm = (): boolean => {
    const { source } = usePlaybackOwnerStore.getState();

    if (source === 'audiobook') {
        const { actions, contentUrl, isLoading, item, server } = useAudiobookStore.getState();
        if (contentUrl) return false;
        if (isLoading) return true;
        if (!item || !server) return false;

        void actions.play(server, item);
        return true;
    }

    if (source === 'podcast') {
        const { actions, contentUrl, episode, isLoading, item, server } =
            usePodcastStore.getState();
        if (contentUrl) return false;
        if (isLoading) return true;
        if (!item || !server || !episode) return false;

        void actions.play(server, item, episode);
        return true;
    }

    return false;
};
