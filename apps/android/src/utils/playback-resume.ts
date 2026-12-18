import {
    applySamoPodcastStreamResume,
    type MobilePlayableAudio,
    parsePodcastPlaybackEpisodeId,
    parsePodcastPlaybackShowId,
    parseSamoAudiobookIdFromPlaybackId,
} from '@samo/core/mobile';
import { resolveLongFormResumeSeconds } from '@samo/core/playback';
import {
    ensureSamoStreamToken,
    findServerAuthenticationForSource,
    type ServerAuthenticationResult,
} from '@samo/core/server';

import {
    type LoadedPlaybackProgress,
    loadCurrentPlaybackProgress,
} from '../services/playback-progress';
import { samoFetch } from '../services/samo-fetch';
import { isOfflineNow } from '../state/network-state';
import { type AndroidPlaybackState } from '../types/playback';

import { getNativeResumeProgress, type SamoResumeKind } from './native-resume';
import { isSamoAudiobookPlayback } from './samo-audiobook-playback';

/**
 * Where to start `item`, in seconds from the start of its own stream: resume
 * from the live playhead when restarting the same item after a blip.
 */
export const getResumePositionSeconds = (
    item: MobilePlayableAudio,
    playbackState: AndroidPlaybackState,
): number | undefined => {
    const canReusePlayhead =
        playbackState.status === 'paused' ||
        playbackState.status === 'error' ||
        playbackState.status === 'buffering';

    // A book file's playhead counts from the start of the stream that is open,
    // which sits at `progressOffsetSeconds` on the book's timeline: the file's
    // own start, or a later second when the server opened an MP3 mid-file. So
    // the live playhead goes through book time to count from `item`'s start.
    if (isSamoAudiobookPlayback(item)) {
        if (
            canReusePlayhead &&
            playbackState.item.id === item.id &&
            (playbackState.positionMs ?? 0) > 0
        ) {
            const bookSeconds =
                (playbackState.item.progressOffsetSeconds ?? 0) +
                (playbackState.positionMs ?? 0) / 1000;
            const seconds = Math.floor(bookSeconds - (item.progressOffsetSeconds ?? 0));
            if (seconds > 0) {
                return seconds;
            }
        }

        // Not reusing the LIVE playhead (e.g. returning to the book from radio, or
        // a fresh open): honor the resume position baked into the item by the queue
        // build / refreshPlayableResumeFromServer, exactly like the music path
        // below. Returning 0 here was THE bug — the recovered position reached the
        // progress writer (the "started" write logged the right seconds) but never
        // became an actual seek, so the book played from 0 and then overwrote the
        // saved position with ~0.
        if (item.initialPositionSeconds && item.initialPositionSeconds > 0) {
            return item.initialPositionSeconds;
        }

        return 0;
    }

    if (
        canReusePlayhead &&
        playbackState.item.id === item.id &&
        (playbackState.positionMs ?? 0) > 0
    ) {
        return Math.floor((playbackState.positionMs ?? 0) / 1000);
    }

    // Music tracks always start at 0 — never honor a stale
    // initialPositionSeconds that leaked in via error recovery or queue
    // merging.  This matches the Kotlin side (SamoAudioEngine) which
    // enforces resumeMs = 0L for music on every native transition.
    // Long-form content (podcast/audiobook) is handled by the
    // isSamoAudiobookPlayback branch above and by
    // refreshPlayableResumeFromServer, so this path is only reached by
    // music and radio.
    if (
        item.source !== 'music' &&
        item.source !== 'radio' &&
        item.initialPositionSeconds &&
        item.initialPositionSeconds > 0
    ) {
        return item.initialPositionSeconds;
    }

    return undefined;
};

export const withResumePosition = (
    item: MobilePlayableAudio,
    positionSeconds: number | undefined,
): MobilePlayableAudio => {
    if (!positionSeconds || positionSeconds <= 0) {
        return item;
    }

    return {
        ...item,
        initialPositionSeconds: positionSeconds,
    };
};

/**
 * Drop a resume position the item was BUILT with, for when a fresher source
 * says there is nothing to resume to.
 *
 * `withResumePosition(item, 0)` cannot express this — it returns the item
 * untouched, because "no position to apply" and "start from the top" are the
 * same argument to it. That ambiguity is what let a finished episode keep its
 * end-of-file start position: nothing downstream ever looked at the resume
 * again, it just honored `initialPositionSeconds`.
 */
export const withoutResumePosition = (item: MobilePlayableAudio): MobilePlayableAudio => {
    if (item.initialPositionSeconds === undefined) {
        return item;
    }
    const { initialPositionSeconds: _finished, ...rest } = item;
    return rest;
};

/**
 * A book file's item counted from the start of the file. An item handed back
 * from a session (the one playing, a recovery) may describe an MP3 stream the
 * server opened mid-file: its `progressOffsetSeconds` is where that stream
 * starts on the book's timeline, and its start position counts from there. The
 * queue slot for the same file counts from the file's own start.
 */
export const rebaseAudiobookItemToFile = (
    item: MobilePlayableAudio,
    slot: MobilePlayableAudio | undefined,
): MobilePlayableAudio => {
    if (!isSamoAudiobookPlayback(item) || !slot || slot.id !== item.id) {
        return item;
    }
    const fileStart = slot.progressOffsetSeconds ?? 0;
    const streamStart = item.progressOffsetSeconds ?? 0;
    if (streamStart === fileStart) {
        return item;
    }
    const { initialPositionSeconds, ...rest } = item;
    const seconds = streamStart - fileStart + (initialPositionSeconds ?? 0);
    return {
        ...rest,
        ...(seconds > 0 ? { initialPositionSeconds: seconds } : {}),
        progressOffsetSeconds: fileStart,
    };
};

/**
 * Merge a session-prepared playable back into its durable queue slot WITHOUT
 * the session's transient start position.
 *
 * playQueuedItem prepares the played item (fresh stream/artwork URLs — those
 * SHOULD flow back into the queue so native auto-advance gets current tokens)
 * but it also stamps `initialPositionSeconds` via withResumePosition when the
 * session resumes mid-track (error recovery, foreground catch-up, toggle
 * restart). Writing that transient value into the queue turned a one-off
 * resume into the slot's permanent start position: every later entry into the
 * slot — native auto-advance, lock-screen skip, Prev — started the track at
 * the stale timestamp. The queue keeps the resume semantics it was BUILT with
 * (podcast/audiobook build-time resume points stay); the session start
 * position travels only in the play() payload.
 */
export const mergePreparedQueueItem = (
    original: MobilePlayableAudio,
    prepared: MobilePlayableAudio,
): MobilePlayableAudio => {
    if (
        prepared.initialPositionSeconds === original.initialPositionSeconds &&
        prepared.progressOffsetSeconds === original.progressOffsetSeconds
    ) {
        return prepared;
    }
    // Where the session's stream starts is the session's too: an MP3 the server
    // opened mid-file must not move the file's own start in the queue, which
    // every seek and file step of the book is measured against.
    const { initialPositionSeconds: _transient, progressOffsetSeconds: _origin, ...rest } =
        prepared;
    // Its address too, which asks the server for that mid-file start.
    const originMoved =
        (prepared.progressOffsetSeconds ?? 0) !== (original.progressOffsetSeconds ?? 0);
    return {
        ...rest,
        ...(originMoved ? { url: original.url } : {}),
        ...(original.initialPositionSeconds !== undefined
            ? { initialPositionSeconds: original.initialPositionSeconds }
            : {}),
        ...(original.progressOffsetSeconds !== undefined
            ? { progressOffsetSeconds: original.progressOffsetSeconds }
            : {}),
    };
};

export interface ResumeProgress {
    completed: boolean;
    progressSeconds: number;
    updatedAtMs?: number;
}

/**
 * The phone's own journal against the server's row: the one written later
 * wins. The server used to win whenever it answered at all, so a server row
 * that missed the end of last night's listening sent the book back to it, and
 * the next write saved that old spot over the one the phone still had. It
 * takes a stamp on both sides to overturn the server; a journal entry from an
 * older build has none.
 */
export const fresherResumeProgress = (
    server: LoadedPlaybackProgress | null,
    local: ResumeProgress | null,
): ResumeProgress | null => {
    const fromServer = server
        ? {
              completed: server.isFinished,
              progressSeconds: server.currentTimeSeconds,
              updatedAtMs: server.updatedAtMs,
          }
        : null;
    if (!fromServer || !local) {
        return fromServer ?? local;
    }
    return local.updatedAtMs !== undefined &&
        fromServer.updatedAtMs !== undefined &&
        local.updatedAtMs > fromServer.updatedAtMs
        ? local
        : fromServer;
};

/**
 * How long a tap may wait on the server-progress overlay before playing
 * without it. The overlay is a nicety (cross-device resume); the tap is the
 * job. An unbounded wait here is what made episode taps look completely dead
 * while the server was slow — and the queued-up dead taps then replayed in a
 * burst once it recovered. 4s was tuned assuming a LAN box; a samo Server
 * reached over the internet (Cloudflare Tunnel) can legitimately take longer
 * than that to answer, which silently dropped the resume position far more
 * often than a slow-but-healthy server should. 8s matches the interactive
 * budget already used for login (`AUTH_REQUEST_TIMEOUT_MS`) — still bounded,
 * just no longer tuned for LAN-only latency.
 */
export const RESUME_REFRESH_TIMEOUT_MS = 8000;

/**
 * The same budget when the item is on the phone: the sound is here, and only
 * a spot another device saved can be missed by not waiting.
 */
export const LOCAL_RESUME_REFRESH_TIMEOUT_MS = 1500;

/** [promise]'s answer, or [fallback] after [ms] or when it fails. */
const withinMs = async <T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([
            promise.catch(() => fallback),
            new Promise<T>((resolve) => {
                timer = setTimeout(() => resolve(fallback), Math.max(0, ms));
            }),
        ]);
    } finally {
        if (timer !== undefined) {
            clearTimeout(timer);
        }
    }
};

/**
 * Where a book or an episode was left: the server's record and the phone's
 * own journal, read side by side, the later one winning. The server gets
 * until [deadline], and is not asked at all offline or signed out; the
 * journal answers either way. A slow or absent server used to cost both the
 * wait and the spot: it was asked first, and running out of time dropped the
 * journal's answer with it.
 */
const readSavedProgress = async (
    readServer: (() => Promise<LoadedPlaybackProgress | null>) | null,
    kind: SamoResumeKind,
    targetId: string,
    deadline: number,
): Promise<ResumeProgress | null> => {
    const local = getNativeResumeProgress(kind, targetId);
    const server =
        readServer && !isOfflineNow()
            ? await withinMs(readServer(), deadline - Date.now(), null)
            : null;
    return fresherResumeProgress(server, await local);
};

/**
 * Reload long-form progress before starting an item (stream URLs do not carry
 * position). The server gets [serverBudgetMs] to answer: a tap is waiting.
 * Never fails: without an answer the item keeps its own start.
 */
export const refreshPlayableResumeFromServer = (
    item: MobilePlayableAudio,
    serverConnection: ServerAuthenticationResult | null,
    serverBudgetMs: number = RESUME_REFRESH_TIMEOUT_MS,
): Promise<MobilePlayableAudio> =>
    applySavedProgress(item, serverConnection, serverBudgetMs).catch(() => item);

const applySavedProgress = async (
    item: MobilePlayableAudio,
    serverConnection: ServerAuthenticationResult | null,
    serverBudgetMs: number,
): Promise<MobilePlayableAudio> => {
    if (item.source !== 'podcast' && item.source !== 'audiobook') {
        return item;
    }

    const deadline = Date.now() + serverBudgetMs;
    const authentication = findServerAuthenticationForSource(serverConnection, {
        id: item.contentSourceId,
    });

    if (item.source === 'podcast') {
        const episodeId = parsePodcastPlaybackEpisodeId(item.id);
        const showId = parsePodcastPlaybackShowId(item.id);
        if (!episodeId || !showId) {
            return item;
        }

        const progress = await readSavedProgress(
            authentication
                ? () => loadCurrentPlaybackProgress(authentication, showId, episodeId)
                : null,
            'podcast-episode',
            episodeId,
            deadline,
        );
        const resumeSeconds = progress
            ? resolveLongFormResumeSeconds({
                  completed: progress.completed,
                  durationSeconds: item.durationSeconds,
                  progressSeconds: progress.progressSeconds,
              })
            : 0;
        if (resumeSeconds > 0) {
            if (!authentication) {
                return withResumePosition(item, resumeSeconds);
            }
            const streamToken = isOfflineNow()
                ? undefined
                : await withinMs(
                      ensureSamoStreamToken(authentication, samoFetch),
                      deadline - Date.now(),
                      undefined,
                  );
            return applySamoPodcastStreamResume(item, resumeSeconds, authentication, streamToken);
        }
        // Nothing to resume to — most often because the episode is FINISHED.
        // Clearing is the point: returning the item untouched left whatever
        // build-time resume the episode was constructed with in place (a
        // mirror row synced before the listen ended still carries the outro
        // position), so a finished episode replayed at its end. No answer from
        // either source is silence, and silence must not throw away a resume
        // the item already carries.
        return progress ? withoutResumePosition(item) : item;
    }

    // Audiobook queue ids are the per-file form `…:audiobook:<bookId>:file:<mediaFileId>`
    // (see samoAudiobookFilePlaybackId). A bare `/:audiobook:([^:]+)$/` never
    // matched that, so this returned early and the server resume position was
    // NEVER loaded — every audiobook started at 0 even though the native writer
    // had saved progress. Use the shared parser that handles BOTH id shapes.
    const itemId = parseSamoAudiobookIdFromPlaybackId(item.id);
    if (!itemId) {
        return item;
    }

    // A book's saved position is BOOK-GLOBAL, so the near-end test has to
    // measure it against the whole timeline. `durationSeconds` on a multi-file
    // queue item is only the CURRENT FILE's length — comparing an 18-hour
    // position against a 40-minute file would read as "past the end" and
    // restart the entire book. See MobilePlayableAudio.timelineDurationSeconds.
    const bookDurationSeconds = item.timelineDurationSeconds ?? item.durationSeconds;

    const progress = await readSavedProgress(
        authentication ? () => loadCurrentPlaybackProgress(authentication, itemId) : null,
        'audiobook',
        itemId,
        deadline,
    );
    const resumeSeconds = progress
        ? resolveLongFormResumeSeconds({
              completed: progress.completed,
              durationSeconds: bookDurationSeconds,
              progressSeconds: progress.progressSeconds,
          })
        : 0;
    if (resumeSeconds > 0) {
        // The saved spot is a second of the BOOK; the item's start counts from
        // the start of its own stream. A spot in another file of the book says
        // nothing about where in this one to start.
        const seconds = resumeSeconds - (item.progressOffsetSeconds ?? 0);
        const fileSeconds = item.durationSeconds;
        if (seconds < 0 || (fileSeconds !== undefined && seconds >= fileSeconds)) {
            return item;
        }
        return seconds > 0 ? withResumePosition(item, seconds) : withoutResumePosition(item);
    }
    // Same asymmetry as the episode path above: "finished" from either source
    // clears a stale resume, but no answer at all is silence and must leave
    // the item's own resume alone.
    return progress ? withoutResumePosition(item) : item;
};


