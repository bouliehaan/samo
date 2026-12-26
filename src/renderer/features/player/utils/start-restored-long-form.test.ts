import { beforeEach, describe, expect, it, vi } from 'vitest';

import { startRestoredLongForm } from './start-restored-long-form';

const { audiobook, owner, podcast } = vi.hoisted(() => ({
    audiobook: { state: {} as Record<string, unknown> },
    owner: { source: null as null | string },
    podcast: { state: {} as Record<string, unknown> },
}));

vi.mock('/@/renderer/store/audiobook.store', () => ({
    useAudiobookStore: { getState: () => audiobook.state },
}));
vi.mock('/@/renderer/store/podcast.store', () => ({
    usePodcastStore: { getState: () => podcast.state },
}));
vi.mock('/@/renderer/store/playback-owner.store', () => ({
    usePlaybackOwnerStore: { getState: () => owner },
}));

const server = { id: 'server' };
const item = { id: 'item' };
const episode = { id: 'episode' };
const restored = () => ({
    actions: { play: vi.fn() },
    contentUrl: null,
    episode,
    isLoading: false,
    item,
    server,
});

describe('startRestoredLongForm', () => {
    beforeEach(() => {
        owner.source = null;
        audiobook.state = restored();
        podcast.state = restored();
    });

    it('starts a restored podcast episode', () => {
        owner.source = 'podcast';

        expect(startRestoredLongForm()).toBe(true);
        expect((podcast.state as ReturnType<typeof restored>).actions.play).toHaveBeenCalledWith(
            server,
            item,
            episode,
        );
    });

    it('starts a restored audiobook', () => {
        owner.source = 'audiobook';

        expect(startRestoredLongForm()).toBe(true);
        expect((audiobook.state as ReturnType<typeof restored>).actions.play).toHaveBeenCalledWith(
            server,
            item,
        );
    });

    it.each(['podcast', 'audiobook'])('does not start a %s twice while it loads', (source) => {
        owner.source = source;
        audiobook.state = { ...restored(), isLoading: true };
        podcast.state = { ...restored(), isLoading: true };

        expect(startRestoredLongForm()).toBe(true);
        expect(
            (audiobook.state as ReturnType<typeof restored>).actions.play,
        ).not.toHaveBeenCalled();
        expect((podcast.state as ReturnType<typeof restored>).actions.play).not.toHaveBeenCalled();
    });

    it.each(['podcast', 'audiobook'])('leaves a loaded %s to plain play and pause', (source) => {
        owner.source = source;
        audiobook.state = { ...restored(), contentUrl: 'stream' };
        podcast.state = { ...restored(), contentUrl: 'stream' };

        expect(startRestoredLongForm()).toBe(false);
    });

    it.each(['music', 'radio', null])('leaves %s alone', (source) => {
        owner.source = source;

        expect(startRestoredLongForm()).toBe(false);
        expect((podcast.state as ReturnType<typeof restored>).actions.play).not.toHaveBeenCalled();
    });
});
