import {
    type DownloadEntry,
    getDownloadRegistry,
    subscribeDownloads,
} from '../services/download-manager';
import { getDownloadedCollectionKey, getDownloadedTrackKey } from '../utils/download-keys';
import { DOWNLOAD_PROGRESS_START } from '../utils/download-progress';
import { useStoreSelector } from './use-store-selector';

// ---------------------------------------------------------------------------
// In-flight download progress, keyed the same way the downloaded tick is.
//
// This is deliberately NOT a slice of downloads-state. That store publishes the
// *finished* picture, and is only written when a song lands. Progress arrives
// twice a second while a transfer runs. Here a component is woken only when the
// number it draws has moved, and each number is read straight from the registry,
// so a change costs the arcs on screen and not the length of the queue.
// ---------------------------------------------------------------------------

export type DownloadProgressScope = 'collection' | 'track';

const progressListeners = new Set<() => void>();

// Collections/tracks a download has been asked for, against the wall clock at
// the moment of the ask. The registry stamps `enqueuedAt` off the same clock
// (System.currentTimeMillis), so an entry at or after that mark is this
// request's own work arriving and the stand-in can stop covering for it. Older
// entries — the half of an album that was already on disk — must not retire it,
// or the arc would stay dark for the whole detail fetch.
const requestedCollections = new Map<string, number>();
const requestedTracks = new Map<string, number>();
/** Track counts the caller knew up front — see `summarizeDownloadEntries`. */
const collectionExpectations = new Map<string, number>();

// 1% steps: finer than the eye reads on a 16px ring, and the same resolution
// the native side already gates progress events at, so quantising here costs no
// fidelity and stops fractional jitter from re-rendering a tile.
const quantize = (progress: number) => Math.round(progress * 100) / 100;

const retireCoveredRequests = (entries: readonly DownloadEntry[]) => {
    if (requestedCollections.size === 0 && requestedTracks.size === 0) return;
    for (const entry of entries) {
        const collectionKey = getDownloadedCollectionKey(
            entry.collection.sourceId,
            entry.collection.id,
        );
        const collectionRequestedAt = requestedCollections.get(collectionKey);
        if (collectionRequestedAt !== undefined && entry.enqueuedAt >= collectionRequestedAt) {
            requestedCollections.delete(collectionKey);
        }
        const trackKey = getDownloadedTrackKey(entry.collection.sourceId, entry.trackId);
        const trackRequestedAt = requestedTracks.get(trackKey);
        if (trackRequestedAt !== undefined && entry.enqueuedAt >= trackRequestedAt) {
            requestedTracks.delete(trackKey);
        }
    }
};

const getCollectionProgress = (key: string): number => {
    const summary = getDownloadRegistry().getCollectionProgress(
        key,
        collectionExpectations.get(key),
    );
    // A finished collection hands over to the downloaded tick — one badge at a
    // time, and no arc left sitting at 100%.
    if (summary?.active && !summary.completed) return quantize(summary.progress);
    return requestedCollections.has(key) ? DOWNLOAD_PROGRESS_START : 0;
};

const getTrackProgress = (key: string): number => {
    const progress = getDownloadRegistry().getTrackProgress(key);
    if (progress !== null) return quantize(progress);
    return requestedTracks.has(key) ? DOWNLOAD_PROGRESS_START : 0;
};

const publish = () => {
    // An expectation only exists to steady an arc that is on screen.
    for (const key of collectionExpectations.keys()) {
        if (getCollectionProgress(key) === 0) collectionExpectations.delete(key);
    }
    progressListeners.forEach((listener) => listener());
};

subscribeDownloads(({ changed }) => {
    retireCoveredRequests(changed);
    publish();
});

const subscribeProgress = (listener: () => void): (() => void) => {
    progressListeners.add(listener);
    return () => {
        progressListeners.delete(listener);
    };
};

/**
 * Show an arc immediately, before the registry has an entry to drive it. The
 * gap is real: a collection download started from a tile has to load the detail
 * first, and a podcast episode has to mint a stream token.
 */
export const markDownloadRequested = (
    scope: DownloadProgressScope,
    key: string,
    expectedTrackCount?: number,
) => {
    if (scope === 'collection') {
        if (!requestedCollections.has(key)) {
            requestedCollections.set(key, Date.now());
        }
        if (expectedTrackCount && expectedTrackCount > 0) {
            collectionExpectations.set(key, expectedTrackCount);
        }
    } else if (!requestedTracks.has(key)) {
        requestedTracks.set(key, Date.now());
    }
    publish();
};

/**
 * Nothing was actually enqueued — no downloadable tracks, no server, an error,
 * or it was all on disk already. Take the arc back down instead of leaving it
 * stuck at its opening sliver.
 */
export const clearDownloadRequested = (scope: DownloadProgressScope, key: string) => {
    if (scope === 'collection') {
        requestedCollections.delete(key);
        collectionExpectations.delete(key);
    } else {
        requestedTracks.delete(key);
    }
    publish();
};

/**
 * How far along this collection/track is, 0 when nothing is in flight. A number,
 * not an object, so the selector bails out on every tick that didn't move THIS
 * item — see the note in `use-store-selector`.
 */
export const useDownloadProgress = (scope: DownloadProgressScope, key: string | null): number =>
    useStoreSelector(subscribeProgress, getDownloadRegistry, () => {
        if (!key) return 0;
        return scope === 'collection' ? getCollectionProgress(key) : getTrackProgress(key);
    });
