import { describe, expect, it, vi } from 'vitest';

// The module's imports reach stores that read localStorage at load.
vi.hoisted(() => {
    const memory = new Map<string, string>();
    Object.assign(globalThis, {
        localStorage: {
            getItem: (key: string) => memory.get(key) ?? null,
            removeItem: (key: string) => memory.delete(key),
            setItem: (key: string, value: string) => memory.set(key, value),
        },
    });
});

vi.mock('/@/renderer/utils/sanitize', () => ({}));
vi.mock('idb-keyval', () => ({ del: vi.fn(), delMany: vi.fn(), get: vi.fn(), set: vi.fn() }));

import { samoPodcastEpisodeToAbsEpisode } from '/@/renderer/api/samo/samo-long-form';

describe('samoPodcastEpisodeToAbsEpisode', () => {
    // The shape samo-server sends: `durationSeconds`, never `duration`. Reading
    // the wrong one gave every podcast a length of 0 and a dead seek bar.
    it('takes the length from durationSeconds', () => {
        const episode = samoPodcastEpisodeToAbsEpisode({
            durationSeconds: 9182,
            id: 'episode-1',
            progress: { progressSeconds: 6656 },
            title: 'Best of',
        });

        expect(episode.duration).toBe(9182);
        expect(episode.audioFile?.duration).toBe(9182);
        expect(episode.progressSeconds).toBe(6656);
    });

    it('still accepts the older duration field', () => {
        expect(samoPodcastEpisodeToAbsEpisode({ duration: 60, id: 'episode-1' }).duration).toBe(60);
    });
});
