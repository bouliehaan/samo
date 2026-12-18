import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MobilePlayableAudio } from '@samo/core/mobile';

import type { AndroidPlaybackState } from '../types/playback';

import {
    getResumePositionSeconds,
    mergePreparedQueueItem,
    rebaseAudiobookItemToFile,
    refreshPlayableResumeFromServer,
} from './playback-resume';

// vitest hoists vi.hoisted + vi.mock above the imports above, so these apply.
const { getNativeResumeProgressMock, isOfflineNowMock, loadCurrentPlaybackProgressMock } =
    vi.hoisted(() => ({
        getNativeResumeProgressMock: vi.fn(),
        isOfflineNowMock: vi.fn(() => false),
        loadCurrentPlaybackProgressMock: vi.fn(),
    }));

vi.mock('../state/network-state', () => ({
    isOfflineNow: isOfflineNowMock,
}));

vi.mock('../services/playback-progress', () => ({
    loadCurrentPlaybackProgress: loadCurrentPlaybackProgressMock,
}));

vi.mock('./native-resume', () => ({
    getNativeResumeProgress: getNativeResumeProgressMock,
}));

vi.mock('@samo/core/server', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@samo/core/server')>();
    return {
        ...actual,
        ensureSamoStreamToken: async () => undefined,
        findServerAuthenticationForSource: () => ({
            credential: 'tok',
            type: 'samo',
            url: 'https://samo',
        }),
    };
});

const baseItem = (overrides: Partial<MobilePlayableAudio> = {}): MobilePlayableAudio => ({
    id: 'samo:https://samo:music:track-1',
    quality: {
        deliveryKind: 'unknown',
        losslessRequired: false,
        serverTranscodeRequested: false,
    },
    source: 'music',
    title: 'Track One',
    url: 'https://samo/api/v1/music/tracks/track-1/stream?stream_token=old',
    ...overrides,
});

describe('mergePreparedQueueItem', () => {
    it('adopts refreshed URLs without inheriting the session start position', () => {
        // The regression this locks: a mid-track recovery restart prepared the
        // item with initialPositionSeconds=10 and wrote it back into the queue
        // slot — after which EVERY entry into that slot (native auto-advance,
        // lock-screen skip, Prev) started the song 10 seconds in.
        const original = baseItem();
        const prepared = baseItem({
            artworkUrl: 'https://samo/api/v1/music/albums/a1/cover?stream_token=fresh',
            initialPositionSeconds: 10,
            url: 'https://samo/api/v1/music/tracks/track-1/stream?stream_token=fresh',
        });

        const merged = mergePreparedQueueItem(original, prepared);

        expect(merged.url).toBe(prepared.url);
        expect(merged.artworkUrl).toBe(prepared.artworkUrl);
        expect(merged.initialPositionSeconds).toBeUndefined();
    });

    it('keeps the build-time resume the queue slot was created with', () => {
        // Podcast/audiobook slots legitimately carry a resume point from queue
        // build time; a session-level refresh must not clobber it (the slot is
        // durable, the session position is transient).
        const original = baseItem({
            initialPositionSeconds: 1700,
            source: 'podcast',
        });
        const prepared = baseItem({
            initialPositionSeconds: 1800,
            source: 'podcast',
            url: 'https://samo/api/v1/podcasts/episodes/e1/stream?stream_token=fresh',
        });

        const merged = mergePreparedQueueItem(original, prepared);

        expect(merged.initialPositionSeconds).toBe(1700);
        expect(merged.url).toBe(prepared.url);
    });

    it('returns the prepared item untouched when start positions already agree', () => {
        const original = baseItem({ initialPositionSeconds: 42 });
        const prepared = baseItem({
            initialPositionSeconds: 42,
            url: 'https://samo/api/v1/music/tracks/track-1/stream?stream_token=fresh',
        });

        expect(mergePreparedQueueItem(original, prepared)).toBe(prepared);
    });

    it('strips a transient resume even when the original never had one', () => {
        const original = baseItem();
        const prepared = baseItem({ initialPositionSeconds: 130 });

        const merged = mergePreparedQueueItem(original, prepared);

        expect('initialPositionSeconds' in merged).toBe(false);
    });
});

describe('getResumePositionSeconds', () => {
    // THE fundamental bug: returning to an audiobook from radio. The live
    // playback state is the RADIO (playing, different id), so the playhead-reuse
    // guard fails. The audiobook branch used to `return 0` here — discarding the
    // resume position that refreshPlayableResumeFromServer / the queue build had
    // baked into item.initialPositionSeconds. So the value reached the progress
    // writer but never became a seek, and the book played from 0.
    it('honors the item resume position for an audiobook when not reusing the playhead', () => {
        const item = baseItem({
            id: 'samo:https://samo:audiobook:book-7:file:mf-3',
            initialPositionSeconds: 2526,
            progressOffsetSeconds: 0,
            source: 'audiobook',
        });
        const playingRadio = {
            item: baseItem({ id: 'samo:https://samo:internet-radio:r1', source: 'radio' }),
            positionMs: 5_000,
            status: 'playing',
        } as unknown as AndroidPlaybackState;

        expect(getResumePositionSeconds(item, playingRadio)).toBe(2526);
    });

    it('still reuses the live playhead for an audiobook paused on the same item', () => {
        const item = baseItem({
            id: 'samo:https://samo:audiobook:book-7:file:mf-3',
            progressOffsetSeconds: 0,
            source: 'audiobook',
        });
        const pausedSame = {
            item,
            positionMs: 90_000,
            status: 'paused',
        } as unknown as AndroidPlaybackState;

        expect(getResumePositionSeconds(item, pausedSame)).toBe(90);
    });
});

describe('refreshPlayableResumeFromServer', () => {
    beforeEach(() => {
        loadCurrentPlaybackProgressMock.mockReset();
        getNativeResumeProgressMock.mockReset();
        getNativeResumeProgressMock.mockResolvedValue(null);
    });

    // THE regression: audiobook queue ids are the per-file form
    // `…:audiobook:<bookId>:file:<mediaFileId>`, but resume used a bare
    // `/:audiobook:([^:]+)$/` that never matched it → the server position was
    // never loaded → every book resumed at 0 (and looked like "no cross-device
    // sync" even though the native writer had saved progress).
    it('loads + applies server resume for a per-file audiobook id', async () => {
        loadCurrentPlaybackProgressMock.mockResolvedValue({
            currentTimeSeconds: 1234,
            isFinished: false,
        });

        const item = baseItem({
            contentSourceId: 'samo:https://samo',
            id: 'samo:https://samo:audiobook:book-7:file:mf-3',
            source: 'audiobook',
            url: 'https://samo/api/v1/audiobooks/book-7/stream?mediaFileId=mf-3',
        });

        const result = await refreshPlayableResumeFromServer(item, null);

        // Keyed on the BOOK id, not the per-file id.
        expect(loadCurrentPlaybackProgressMock).toHaveBeenCalledWith(expect.anything(), 'book-7');
        expect(result.initialPositionSeconds).toBe(1234);
    });

    it('leaves the item untouched when the server has no progress and no cache', async () => {
        loadCurrentPlaybackProgressMock.mockResolvedValue(null);

        const item = baseItem({
            contentSourceId: 'samo:https://samo',
            id: 'samo:https://samo:audiobook:book-7:file:mf-3',
            source: 'audiobook',
        });

        const result = await refreshPlayableResumeFromServer(item, null);

        expect(result.initialPositionSeconds).toBeUndefined();
    });

    // The flaky-LAN fix: when the live server read fails (returns null), resume
    // from the native local cache instead of restarting the book at 0 — which is
    // what then overwrote the good server position. Repro: scrub to 42 min →
    // switch to radio → switch back during a momentary LAN drop → reset to 0.
    it('falls back to the native resume cache when the server read fails', async () => {
        loadCurrentPlaybackProgressMock.mockResolvedValue(null);
        getNativeResumeProgressMock.mockResolvedValue({
            completed: false,
            progressSeconds: 2526,
        });

        const item = baseItem({
            contentSourceId: 'samo:https://samo',
            id: 'samo:https://samo:audiobook:book-7:file:mf-3',
            source: 'audiobook',
        });

        const result = await refreshPlayableResumeFromServer(item, null);

        expect(getNativeResumeProgressMock).toHaveBeenCalledWith('audiobook', 'book-7');
        expect(result.initialPositionSeconds).toBe(2526);
    });

    const book = () =>
        baseItem({
            contentSourceId: 'samo:https://samo',
            id: 'samo:https://samo:audiobook:book-7:file:mf-3',
            source: 'audiobook',
        });

    it('prefers the server position when the cache has no stamp to beat it with', async () => {
        loadCurrentPlaybackProgressMock.mockResolvedValue({
            currentTimeSeconds: 1234,
            isFinished: false,
            updatedAtMs: Date.parse('2026-10-31T03:26:00Z'),
        });
        getNativeResumeProgressMock.mockResolvedValue({
            completed: false,
            progressSeconds: 9999,
        });

        const result = await refreshPlayableResumeFromServer(book(), null);

        expect(result.initialPositionSeconds).toBe(1234);
    });

    it('prefers the server position when another device wrote it after the phone', async () => {
        loadCurrentPlaybackProgressMock.mockResolvedValue({
            currentTimeSeconds: 5000,
            isFinished: false,
            updatedAtMs: Date.parse('2026-10-31T18:00:00Z'),
        });
        getNativeResumeProgressMock.mockResolvedValue({
            completed: false,
            progressSeconds: 1700,
            updatedAtMs: Date.parse('2026-10-31T04:10:00Z'),
        });

        const result = await refreshPlayableResumeFromServer(book(), null);

        expect(result.initialPositionSeconds).toBe(5000);
    });

    // A server row left behind in the prologue while the phone's journal holds
    // a later spot. Starting from the server's played the prologue again, and
    // the next write saved it over the phone's.
    it('prefers the phone position when the phone saved it after the server', async () => {
        loadCurrentPlaybackProgressMock.mockResolvedValue({
            currentTimeSeconds: 632,
            isFinished: false,
            updatedAtMs: Date.parse('2026-10-31T03:26:00Z'),
        });
        getNativeResumeProgressMock.mockResolvedValue({
            completed: false,
            progressSeconds: 1724,
            updatedAtMs: Date.parse('2026-10-31T04:10:00Z'),
        });

        const result = await refreshPlayableResumeFromServer(book(), null);

        expect(getNativeResumeProgressMock).toHaveBeenCalledWith('audiobook', 'book-7');
        expect(result.initialPositionSeconds).toBe(1724);
    });
});

describe('replaying a finished podcast episode', () => {
    beforeEach(() => {
        loadCurrentPlaybackProgressMock.mockReset();
        getNativeResumeProgressMock.mockReset();
        getNativeResumeProgressMock.mockResolvedValue(null);
    });

    const finishedEpisode = () =>
        baseItem({
            contentSourceId: 'samo:https://samo',
            durationSeconds: 1800,
            // Built from a mirror row synced before the listen ended, so it
            // still carries the outro as its start position.
            initialPositionSeconds: 1798,
            id: 'samo:https://samo:podcast:show-1:episode-1',
            source: 'podcast',
            url: 'https://samo/api/v1/podcasts/episodes/episode-1/stream',
        });

    // THE regression: the refresh only ever declined to MOVE a resume it did
    // not like, and returned the item untouched — leaving the build-time outro
    // position in place. Nothing downstream reconsiders it, so a favourite
    // episode replayed from its last few seconds every time.
    it('clears the stale build-time resume when the server says finished', async () => {
        loadCurrentPlaybackProgressMock.mockResolvedValue({
            currentTimeSeconds: 0,
            isFinished: true,
        });

        const result = await refreshPlayableResumeFromServer(finishedEpisode(), null);

        expect(loadCurrentPlaybackProgressMock).toHaveBeenCalledWith(
            expect.anything(),
            'show-1',
            'episode-1',
        );
        expect(result.initialPositionSeconds).toBeUndefined();
    });

    it('clears it when only the local cache knows the episode finished', async () => {
        loadCurrentPlaybackProgressMock.mockResolvedValue(null);
        getNativeResumeProgressMock.mockResolvedValue({
            completed: true,
            progressSeconds: 1798,
        });

        const result = await refreshPlayableResumeFromServer(finishedEpisode(), null);

        expect(result.initialPositionSeconds).toBeUndefined();
    });

    it('keeps the resume when neither source can answer at all', async () => {
        // Silence is not "finished" — a LAN blip must not throw away a real
        // position the item already carries.
        loadCurrentPlaybackProgressMock.mockResolvedValue(null);
        getNativeResumeProgressMock.mockResolvedValue(null);

        const result = await refreshPlayableResumeFromServer(finishedEpisode(), null);

        expect(result.initialPositionSeconds).toBe(1798);
    });

    it('still applies a real mid-episode server position', async () => {
        loadCurrentPlaybackProgressMock.mockResolvedValue({
            currentTimeSeconds: 640,
            isFinished: false,
        });

        const result = await refreshPlayableResumeFromServer(finishedEpisode(), null);

        expect(result.initialPositionSeconds).toBe(640);
    });
});

describe('replaying a finished audiobook', () => {
    beforeEach(() => {
        loadCurrentPlaybackProgressMock.mockReset();
        getNativeResumeProgressMock.mockReset();
        getNativeResumeProgressMock.mockResolvedValue(null);
    });

    // A multi-file queue item's `durationSeconds` is only the CURRENT FILE's
    // length; the saved position is book-global. Measuring the near-end test
    // against the file would read almost every mid-book position as "past the
    // end" and restart the whole book — so it has to use the timeline.
    const midBookFile = () =>
        baseItem({
            contentSourceId: 'samo:https://samo',
            durationSeconds: 1800,
            id: 'samo:https://samo:audiobook:book-7:file:mf-3',
            progressOffsetSeconds: 3600,
            source: 'audiobook',
            timelineDurationSeconds: 40 * 3600,
        });

    // The saved spot is a second of the BOOK; the item's start counts from
    // the start of its own file (3600 s into the book here).
    it('resumes a book-global position counted from the start of the file', async () => {
        loadCurrentPlaybackProgressMock.mockResolvedValue({
            currentTimeSeconds: 4200,
            isFinished: false,
        });

        const result = await refreshPlayableResumeFromServer(midBookFile(), null);

        expect(result.initialPositionSeconds).toBe(600);
    });

    it('leaves the item alone when the saved spot is in another file', async () => {
        for (const currentTimeSeconds of [1000, 6000]) {
            loadCurrentPlaybackProgressMock.mockResolvedValue({
                currentTimeSeconds,
                isFinished: false,
            });
            const item = { ...midBookFile(), initialPositionSeconds: 30 };

            const result = await refreshPlayableResumeFromServer(item, null);

            expect(result).toBe(item);
        }
    });

    it('clears a stale resume when the server says the book is finished', async () => {
        loadCurrentPlaybackProgressMock.mockResolvedValue({
            currentTimeSeconds: 0,
            isFinished: true,
        });

        const item = { ...midBookFile(), initialPositionSeconds: 143_900 };
        const result = await refreshPlayableResumeFromServer(item, null);

        expect(result.initialPositionSeconds).toBeUndefined();
    });

    it('restarts a book left inside the last two minutes with no completed flag', async () => {
        // 40h book, so the near-end window is capped at the 120s ceiling.
        loadCurrentPlaybackProgressMock.mockResolvedValue({
            currentTimeSeconds: 40 * 3600 - 30,
            isFinished: false,
        });

        const result = await refreshPlayableResumeFromServer(midBookFile(), null);

        expect(result.initialPositionSeconds).toBeUndefined();
    });

    it('keeps resuming just outside that window', async () => {
        loadCurrentPlaybackProgressMock.mockResolvedValue({
            currentTimeSeconds: 40 * 3600 - 200,
            isFinished: false,
        });
        const lastFile = { ...midBookFile(), progressOffsetSeconds: 40 * 3600 - 1800 };

        const result = await refreshPlayableResumeFromServer(lastFile, null);

        expect(result.initialPositionSeconds).toBe(1600);
    });
});

describe('a server that is slow or out of reach', () => {
    beforeEach(() => {
        loadCurrentPlaybackProgressMock.mockReset();
        getNativeResumeProgressMock.mockReset();
        isOfflineNowMock.mockReturnValue(false);
    });

    const book = () =>
        baseItem({
            contentSourceId: 'samo:https://samo',
            id: 'samo:https://samo:audiobook:book-7:file:mf-3',
            source: 'audiobook',
        });

    // Running out of time used to drop the phone's own answer with the
    // server's: the book started from whatever the item was built with.
    it("starts from the phone's own record when the server does not answer in time", async () => {
        loadCurrentPlaybackProgressMock.mockReturnValue(new Promise(() => {}));
        getNativeResumeProgressMock.mockResolvedValue({ completed: false, progressSeconds: 2526 });

        const result = await refreshPlayableResumeFromServer(book(), null, 20);

        expect(result.initialPositionSeconds).toBe(2526);
    });

    it('does not ask the server while offline', async () => {
        isOfflineNowMock.mockReturnValue(true);
        getNativeResumeProgressMock.mockResolvedValue({ completed: false, progressSeconds: 75 });

        const result = await refreshPlayableResumeFromServer(book(), null);

        expect(loadCurrentPlaybackProgressMock).not.toHaveBeenCalled();
        expect(result.initialPositionSeconds).toBe(75);
    });
});

describe('book items counted from their file', () => {
    const slot = baseItem({
        id: 'samo:https://samo:audiobook:book-7:file:mf-3',
        progressOffsetSeconds: 1000,
        source: 'audiobook',
        url: 'https://samo/api/v1/audiobooks/book-7/stream?mediaFileId=mf-3',
    });
    // The same file as an MP3 the server opened 300 s in.
    const prePositioned = {
        ...slot,
        progressOffsetSeconds: 1300,
        url: 'https://samo/api/v1/audiobooks/book-7/stream?mediaFileId=mf-3&offsetSeconds=1300',
    };

    it('rebases a pre-positioned item onto the start of its file', () => {
        expect(rebaseAudiobookItemToFile(prePositioned, slot)).toMatchObject({
            initialPositionSeconds: 300,
            progressOffsetSeconds: 1000,
        });
        expect(
            rebaseAudiobookItemToFile({ ...prePositioned, initialPositionSeconds: 20 }, slot),
        ).toMatchObject({ initialPositionSeconds: 320, progressOffsetSeconds: 1000 });
    });

    it('leaves an item that already counts from its file alone', () => {
        const item = { ...slot, initialPositionSeconds: 12 };
        expect(rebaseAudiobookItemToFile(item, slot)).toBe(item);
        expect(rebaseAudiobookItemToFile(prePositioned, { ...slot, id: 'other' })).toBe(
            prePositioned,
        );
    });

    // The session's stream start must not move the file's start in the queue:
    // every seek and file step of the book is measured from it.
    it('keeps the slot start and address when merging a pre-positioned session item', () => {
        const merged = mergePreparedQueueItem(slot, prePositioned);

        expect(merged.progressOffsetSeconds).toBe(1000);
        expect(merged.url).toBe(slot.url);
        expect(merged.initialPositionSeconds).toBeUndefined();
    });

    it('converts the live playhead of a pre-positioned stream through book time', () => {
        const playing = {
            item: prePositioned,
            positionMs: 60_000,
            status: 'paused',
        } as unknown as AndroidPlaybackState;

        // 1300 + 60 s into the book is 360 s into the file.
        expect(getResumePositionSeconds(slot, playing)).toBe(360);
    });
});
