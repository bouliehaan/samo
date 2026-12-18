import {
    type MobileMediaDetail,
    MobileMediaDetailType,
} from '@samo/core/mobile';
import {
    ensureSamoStreamToken,
    findServerAuthenticationForSource,
    getSamoAudiobookStreamUrl,
    getSamoBearerToken,
    getSamoPodcastEpisodeStreamUrl,
    type ServerAuthenticationResult,
} from '@samo/core/server';
import * as FileSystem from 'expo-file-system/legacy';
import { safeParseJson } from '../utils/json';
import { DeviceEventEmitter, NativeModules } from 'react-native';

import {
    type CardFile,
    type CardIndex,
    findCardFile,
    findSpareCopies,
    getCardFileName,
    holdAgainstCard,
    indexCardFiles,
    isResurrectableSidecarEntry,
    isSidecarRecoverable,
    REGISTRY_SIDECAR_FILENAME,
} from '../utils/download-reconcile';

import {
    applyDownloadRegistryChange,
    type DownloadRegistryChange,
} from '../utils/download-registry-change';
import { fsDeleteItem, fsGetItem, fsSetItem } from './fs-storage';
import { androidLog } from '../utils/log';
import {
    deleteSafDocuments,
    listSafDownloadAudioFiles,
    readSafTextDocument,
    streamCopyToSaf,
    writeSafTextDocument,
} from './saf-copy';

// Persistent storage *preference* still lives in JS — the SAF permission flow
// requires JS to drive an Activity result, and the sidecar/discovery passes
// that depend on it are likewise easier to express in JS where the expo-file-
// system bridge is available. Everything *runtime* about a download (queue
// state, lifecycle, byte transfer, throttle, persistence of the registry
// itself) now lives in native via `SamoDownloads` so it survives Doze, screen
// sleep, and process death.

const STORAGE_LOCATION_KEY = 'samo.android.downloads.storage-location.v1';

export interface DownloadCollectionInfo {
    artworkImageId?: string;
    artworkUrl?: string;
    id: string;
    sourceId: string;
    subtitle?: string;
    title: string;
    type: 'album' | 'playlist' | 'audiobook' | 'podcast';
}

export type DownloadStatus = 'queued' | 'downloading' | 'completed' | 'failed' | 'canceled';

/**
 * For audiobooks split into multiple files. Captures where this file sits in
 * the overall book (in seconds) so we can map "book time → file + local
 * offset" at playback time and stream the right file from disk.
 */
export interface AudiobookFileSegment {
    durationSeconds?: number;
    index: number;
    startOffsetSeconds: number;
}

export interface DownloadEntry {
    audiobookSegment?: AudiobookFileSegment;
    bytesDownloaded?: number;
    collection: DownloadCollectionInfo;
    completedAt?: number;
    enqueuedAt: number;
    errorMessage?: string;
    id: string;
    localUri?: string;
    progress?: number;
    /** Auth context for worker-side token freshness (samo entries only). */
    serverBearer?: string;
    serverUrl?: string;
    sourceUrl: string;
    status: DownloadStatus;
    title: string;
    totalBytes?: number;
    trackId: string;
    trackSubtitle?: string;
    /** Queued, but the device holds no session for its server; resumes on sign-in. */
    waitingForSignIn?: boolean;
}

// ---------- Native bridge ----------

interface SamoDownloadsNative {
    cancel(id: string): Promise<void>;
    clearAll(): Promise<void>;
    /** Queues all of them at once; says how many are not on the phone yet. */
    enqueue(entries: Partial<DownloadEntry>[]): Promise<number>;
    getDownloadsRootUri(): Promise<string>;
    list(): Promise<DownloadEntry[]>;
    localUriForTrack(trackId: string, sourceId: string): Promise<string | null>;
    patchLocalUri(id: string, localUri: string): Promise<void>;
    remove(id: string): Promise<void>;
    /** Fetches [missingIds] again; gives the rows in [moved], by id, the file they
     *  are really in; files [recovered] under rows of their own. */
    reconcile(
        missingIds: string[],
        moved: Record<string, string>,
        recovered: DownloadEntry[],
    ): Promise<void>;
    retry(id: string): Promise<void>;
    retryAllFailed(): Promise<void>;
}

const native: SamoDownloadsNative | undefined =
    (NativeModules as Record<string, unknown>).SamoDownloads as
        | SamoDownloadsNative
        | undefined;

const assertNative = (): SamoDownloadsNative => {
    if (!native) {
        throw new Error('SamoDownloads native module is not available; rebuild the dev client.');
    }
    return native;
};

// Mirror the most recent native snapshot in-process so synchronous reads
// (downloaded-collections snapshot signature, has-this-track-been-downloaded
// checks) don't have to bounce to native every call. The mirror is populated
// by the changed-event listener and overwritten on every native push.
let cachedRegistry: DownloadEntry[] | null = null;

/**
 * `progressOnly` means nothing but byte counts moved since the last call, so a
 * listener that only cares which tracks are downloaded can return early.
 */
export type DownloadsListener = (
    entries: DownloadEntry[],
    change: { progressOnly: boolean },
) => void;

const listeners = new Set<DownloadsListener>();
let nativeSubscriptionInstalled = false;

const notifyListeners = (entries: DownloadEntry[], progressOnly: boolean) => {
    for (const listener of listeners) {
        try {
            listener(entries, { progressOnly });
        } catch {
            // never let a UI listener kill the bridge
        }
    }
};

// Changes that arrive while a full read is on its way. The read may have been
// taken before them, so they are applied again on top of it; re-applying one the
// read already covers is harmless.
let readsInFlight = 0;
let changesDuringReads: DownloadRegistryChange[] = [];

/** Read the whole registry from native and make it the in-process copy. */
const readRegistry = async (): Promise<DownloadEntry[]> => {
    if (!native) return cachedRegistry ?? [];
    if (readsInFlight === 0) changesDuringReads = [];
    const firstChange = changesDuringReads.length;
    readsInFlight += 1;
    try {
        const listed = await native.list();
        const entries = changesDuringReads
            .slice(firstChange)
            .reduce((held, change) => applyDownloadRegistryChange(held, change).entries, listed);
        cachedRegistry = entries;
        return entries;
    } finally {
        readsInFlight -= 1;
    }
};

const readRegistryAndNotify = () => {
    void readRegistry()
        .then((entries) => notifyListeners(entries, false))
        .catch((error) => androidLog.error('Could not read the downloads registry', { error }));
};

const installNativeSubscriptionIfNeeded = () => {
    if (nativeSubscriptionInstalled) return;
    nativeSubscriptionInstalled = true;
    DeviceEventEmitter.addListener(
        'SamoDownloadsChanged',
        (event: Partial<DownloadRegistryChange> | undefined) => {
            const change: DownloadRegistryChange = {
                removedIds: event?.removedIds ?? [],
                upserts: event?.upserts ?? [],
            };
            if (readsInFlight > 0) changesDuringReads.push(change);
            if (cachedRegistry === null) {
                // Nothing to merge into yet. The first read is bringing the
                // whole registry, this change included; if it failed, try again.
                if (readsInFlight === 0) readRegistryAndNotify();
                return;
            }
            const { entries, progressOnly } = applyDownloadRegistryChange(cachedRegistry, change);
            cachedRegistry = entries;
            notifyListeners(entries, progressOnly);
        },
    );
    // Prime the cache off the native source so the first synchronous reader
    // (e.g., the downloads-state useEffect) doesn't get an empty array.
    readRegistryAndNotify();
};

export const subscribeDownloads = (listener: DownloadsListener): (() => void) => {
    listeners.add(listener);
    installNativeSubscriptionIfNeeded();
    if (cachedRegistry !== null) {
        listener(cachedRegistry, { progressOnly: false });
    }
    return () => {
        listeners.delete(listener);
    };
};

export const listDownloads = (): Promise<DownloadEntry[]> => readRegistry();

// ---------- Enqueue helpers (orchestration only — native owns the queue) ----------

export interface EnqueueTrackInput {
    audiobookSegment?: AudiobookFileSegment;
    collection: DownloadCollectionInfo;
    sourceUrl: string;
    title: string;
    trackId: string;
    trackSubtitle?: string;
}

/** A collection goes over in one call: one per song took a minute for a long
 *  playlist, and only the songs sent by then were queued if the app was closed. */
const enqueueDownloads = async (
    inputs: EnqueueTrackInput[],
    authentication: ServerAuthenticationResult | null,
): Promise<{ enqueued: number; skipped: number }> => {
    const entries = inputs.map((input) => {
        const auth = findSamoAuth(authentication, input.collection.sourceId);
        // The sign-in goes along so the worker can get a fresh stream token when
        // the transfer starts; the one in sourceUrl lasts about 30 minutes.
        return {
            ...input,
            serverBearer: auth ? getSamoBearerToken(auth) : undefined,
            serverUrl: auth?.url,
        };
    });
    const enqueued = await assertNative().enqueue(entries);
    // Moves finished files to the SD card, if one is chosen. Native knows
    // nothing of it; its row is patched once the file has moved.
    installSafCopyDriver();
    return { enqueued, skipped: entries.length - enqueued };
};

export const enqueueCollectionDownload = async (
    detail: MobileMediaDetail,
    authentication: ServerAuthenticationResult | null,
): Promise<{ enqueued: number; reason?: string; skipped: number }> => {
    if (detail.type === MobileMediaDetailType.AUDIOBOOK) {
        return enqueueAudiobookDownload(detail, authentication);
    }
    if (detail.type === MobileMediaDetailType.PODCAST) {
        return enqueuePodcastDownload(detail, authentication);
    }
    return enqueueMusicCollectionDownload(detail, authentication);
};

const enqueueMusicCollectionDownload = async (
    detail: MobileMediaDetail,
    authentication: ServerAuthenticationResult | null,
): Promise<{ enqueued: number; reason?: string; skipped: number }> => {
    const downloadable = detail.tracks.filter((track) => track.playback?.url);
    if (downloadable.length === 0) {
        return { enqueued: 0, skipped: 0 };
    }

    const collection: DownloadCollectionInfo = {
        artworkImageId: detail.artworkImageId,
        artworkUrl: detail.artworkUrl,
        id: detail.id,
        sourceId: detail.source.id,
        subtitle: detail.subtitle,
        title: detail.title,
        type: collectionTypeForDetail(detail.type),
    };

    return enqueueDownloads(
        downloadable.map((track) => ({
            collection,
            sourceUrl: track.playback!.url!,
            title: track.title,
            trackId: track.id,
            trackSubtitle: track.subtitle,
        })),
        authentication,
    );
};

/**
 * The connection a download's source belongs to.
 *
 * This used to compare `type:url` against the sourceId, which silently stopped
 * matching whenever the connection's key was not its address — a server that
 * issues an identity, or one being reached on its remote endpoint rather than
 * its local one. A miss here is not loud: the download is enqueued with no
 * credentials and simply fails to transfer later.
 */
const findSamoAuth = (
    authentication: ServerAuthenticationResult | null,
    sourceId: string,
): ServerAuthenticationResult | undefined =>
    findServerAuthenticationForSource(authentication, { id: sourceId });

const buildPodcastCollection = (detail: MobileMediaDetail): DownloadCollectionInfo => ({
    artworkImageId: detail.artworkImageId,
    artworkUrl: detail.artworkUrl,
    id: detail.id,
    sourceId: detail.source.id,
    subtitle: detail.subtitle,
    title: detail.title,
    type: 'podcast',
});

const enqueueSamoPodcastDownload = async (
    detail: MobileMediaDetail,
    samoAuth: ServerAuthenticationResult,
    authentication: ServerAuthenticationResult | null,
): Promise<{ enqueued: number; reason?: string; skipped: number }> => {
    let streamToken: string | undefined;
    try {
        streamToken = await ensureSamoStreamToken(samoAuth);
    } catch (error) {
        androidLog.error('Failed to mint samo stream token for podcast download', {
            error,
            sourceId: samoAuth.url,
        });
        return {
            enqueued: 0,
            reason: 'Unable to start the download because the server authentication token could not be obtained.',
            skipped: 0,
        };
    }

    if (!streamToken) {
        return {
            enqueued: 0,
            reason: 'Unable to start the download because the server authentication token could not be obtained.',
            skipped: 0,
        };
    }

    const collection = buildPodcastCollection(detail);
    const inputs = detail.tracks.flatMap((episode): EnqueueTrackInput[] => {
        const episodeId = episode.episodeId ?? episode.id;
        if (!episodeId) return [];
        return [
            {
                collection,
                sourceUrl: getSamoPodcastEpisodeStreamUrl(samoAuth, episodeId, { streamToken }),
                title: episode.title,
                trackId: episodeId,
                trackSubtitle: episode.subtitle,
            },
        ];
    });
    if (inputs.length === 0) {
        return { enqueued: 0, reason: 'No episodes were found for this podcast.', skipped: 0 };
    }
    return enqueueDownloads(inputs, authentication);
};

const enqueueSamoSinglePodcastEpisode = async (
    detail: MobileMediaDetail,
    episodeId: string,
    title: string,
    subtitle: string | undefined,
    samoAuth: ServerAuthenticationResult,
    authentication: ServerAuthenticationResult | null,
): Promise<{ enqueued: boolean; reason?: string }> => {
    let streamToken: string | undefined;
    try {
        streamToken = await ensureSamoStreamToken(samoAuth);
    } catch (error) {
        androidLog.error('Failed to mint samo stream token for single podcast episode download', {
            error,
            sourceId: samoAuth.url,
        });
        return {
            enqueued: false,
            reason: 'Unable to start the download because the server authentication token could not be obtained.',
        };
    }

    if (!streamToken) {
        return {
            enqueued: false,
            reason: 'Unable to start the download because the server authentication token could not be obtained.',
        };
    }

    const { enqueued } = await enqueueDownloads(
        [
            {
                collection: buildPodcastCollection(detail),
                sourceUrl: getSamoPodcastEpisodeStreamUrl(
                    samoAuth,
                    episodeId,
                    streamToken ? { streamToken } : undefined,
                ),
                title,
                trackId: episodeId,
                trackSubtitle: subtitle,
            },
        ],
        authentication,
    );
    return { enqueued: enqueued > 0 };
};

const enqueueAudiobookDownload = async (
    detail: MobileMediaDetail,
    authentication: ServerAuthenticationResult | null,
): Promise<{ enqueued: number; reason?: string; skipped: number }> => {
    // samo audiobooks download per media file straight off the whole-file
    // stream route — the same per-file manifest playback uses, so offline
    // queue building (getOfflineAudiobookFiles → buildOfflineAudiobookPlayable)
    // and findLocalPlaybackUri agree on identity by construction. trackId is
    // `<bookId>:file:<mediaFileId>`: findLocalPlaybackUri looks an online
    // playable up by exactly that inner id, and getOfflineAudiobookFiles
    // recovers the mediaFileId via its split-pop.
    const auth = findSamoAuth(authentication, detail.source.id);
    if (!auth) {
        return {
            enqueued: 0,
            reason: 'The server for this book is no longer connected.',
            skipped: 0,
        };
    }

    const files = detail.audiobookFiles ?? [];
    if (files.length === 0) {
        return {
            enqueued: 0,
            reason: 'No audio files were reported for this book by the server.',
            skipped: 0,
        };
    }

    let streamToken: string | undefined;
    try {
        streamToken = await ensureSamoStreamToken(auth);
    } catch (error) {
        androidLog.error('Failed to mint samo stream token for audiobook download', {
            error,
            sourceId: auth.url,
        });
        return {
            enqueued: 0,
            reason: 'Unable to start the download because the server authentication token could not be obtained.',
            skipped: 0,
        };
    }

    if (!streamToken) {
        return {
            enqueued: 0,
            reason: 'Unable to start the download because the server authentication token could not be obtained.',
            skipped: 0,
        };
    }

    const collection: DownloadCollectionInfo = {
        artworkImageId: detail.artworkImageId,
        artworkUrl: detail.artworkUrl,
        id: detail.id,
        sourceId: detail.source.id,
        subtitle: detail.subtitle,
        title: detail.title,
        type: 'audiobook',
    };

    return enqueueDownloads(
        files.map((file, i) => ({
            audiobookSegment:
                files.length > 1
                    ? {
                          durationSeconds: file.durationSeconds,
                          index: i,
                          startOffsetSeconds: file.startOffsetSeconds ?? 0,
                      }
                    : undefined,
            collection,
            sourceUrl: getSamoAudiobookStreamUrl(auth, detail.id, {
                mediaFileId: file.mediaFileId,
                streamToken,
            }),
            title: files.length === 1 ? detail.title : `${detail.title} · Part ${i + 1}`,
            trackId: `${detail.id}:file:${file.mediaFileId}`,
            trackSubtitle: detail.subtitle,
        })),
        authentication,
    );
};

const enqueuePodcastDownload = async (
    detail: MobileMediaDetail,
    authentication: ServerAuthenticationResult | null,
): Promise<{ enqueued: number; reason?: string; skipped: number }> => {
    const samoAuth = findSamoAuth(authentication, detail.source.id);
    if (!samoAuth) {
        return {
            enqueued: 0,
            reason: 'The server for this podcast is no longer connected.',
            skipped: 0,
        };
    }
    return enqueueSamoPodcastDownload(detail, samoAuth, authentication);
};

export const enqueueSingleMusicTrackDownload = async (
    track: {
        album?: string;
        albumId?: string;
        artist?: string;
        id: string;
        playback?: { url?: string; source?: string };
        subtitle?: string;
        title: string;
    },
    source: { id: string; title?: string },
    artworkUrl: string | undefined,
    authentication: ServerAuthenticationResult | null,
): Promise<{ enqueued: boolean; reason?: string }> => {
    const url = track.playback?.url;
    if (!url || track.playback?.source !== 'music') {
        return {
            enqueued: false,
            reason: 'This track can’t be downloaded — only music tracks with a direct stream URL.',
        };
    }
    const collection: DownloadCollectionInfo = {
        artworkUrl,
        id: track.albumId ?? track.id,
        sourceId: source.id,
        subtitle: track.artist,
        title: track.album ?? track.title,
        type: 'album',
    };
    const { enqueued } = await enqueueDownloads(
        [
            {
                collection,
                sourceUrl: url,
                title: track.title,
                trackId: track.id,
                trackSubtitle: track.subtitle ?? track.artist,
            },
        ],
        authentication,
    );
    return { enqueued: enqueued > 0 };
};

export const enqueueSinglePodcastEpisodeDownload = async (
    detail: MobileMediaDetail,
    episodeTrack: {
        episodeId?: string;
        id: string;
        itemId?: string;
        publishedAt?: number;
        subtitle?: string;
        title: string;
    },
    authentication: ServerAuthenticationResult | null,
): Promise<{ enqueued: boolean; reason?: string }> => {
    const samoAuth = findSamoAuth(authentication, detail.source.id);
    const samoEpisodeId = episodeTrack.episodeId ?? episodeTrack.id;
    if (!samoAuth || !samoEpisodeId) {
        return {
            enqueued: false,
            reason: 'The server for this podcast is no longer connected.',
        };
    }
    return enqueueSamoSinglePodcastEpisode(
        detail,
        samoEpisodeId,
        episodeTrack.title,
        episodeTrack.subtitle,
        samoAuth,
        authentication,
    );
};

// ---------- Single-entry lifecycle (thin native passthroughs) ----------

export const cancelDownload = async (id: string): Promise<void> => {
    await assertNative().cancel(id);
};

export const removeDownload = async (id: string): Promise<void> => {
    // Native deletes file:// payloads but NOT SAF (content://) ones, so removing
    // a completed SD-card download would otherwise leave the file on disk — and
    // discovery then recovers the row from the sidecar (its file still exists)
    // on the next mount. Delete the SAF document here so the removal sticks.
    // Best-effort: the file-existence prune is the backstop either way.
    const entries = cachedRegistry ?? [];
    const localUri = entries.find((entry) => entry.id === id)?.localUri;
    // Two playlists with the same song play it from the same file.
    const isShared = entries.some((entry) => entry.id !== id && entry.localUri === localUri);
    if (localUri?.startsWith('content://') && !isShared) {
        try {
            await FileSystem.StorageAccessFramework.deleteAsync(localUri);
        } catch {
            // best-effort
        }
    }
    await assertNative().remove(id);
};

/** Re-queue every failed download in one tap. */
export const retryAllFailedDownloads = async (): Promise<void> => {
    await assertNative().retryAllFailed();
};

export const clearAllDownloads = async (): Promise<void> => {
    const onCard = new Set(
        (await readRegistry()).flatMap(({ localUri }) =>
            localUri?.startsWith('content://') ? [localUri] : [],
        ),
    );
    await assertNative().clearAll();
    // Native deletes the files in its own storage only.
    await deleteSafDocuments([...onCard]);
    // A deliberate clear must leave nothing for discovery to reconcile against.
    // The native registry is empty now, but the JS-exported sidecars (internal
    // copy + the SAF copy on the user's tree) still hold the just-cleared rows;
    // without wiping them, the next DownloadsScreen mount's
    // discoverDownloadsOnDisk() reads them back and puts every "deleted" entry
    // straight into the registry — the phantom-resurrection bug.
    await clearRegistrySidecars();
};

export const retryDownload = async (
    id: string,
    _authentication: ServerAuthenticationResult | null,
): Promise<void> => {
    await assertNative().retry(id);
};

// ---------- Lookups (synchronous-on-cache, async refresh) ----------

export const getLocalUriForTrack = async (
    trackId: string,
    sourceId: string,
): Promise<string | null> => {
    if (!native) return null;
    return native.localUriForTrack(trackId, sourceId);
};

// Finished downloads by server and track, for the lookups the play path makes
// once per queue item: scanning the whole registry for each of a few thousand
// items was millions of comparisons on every play. Rebuilt when the registry
// copy changes.
let finishedIndex: { byTrack: Map<string, DownloadEntry>; entries: DownloadEntry[] } | null =
    null;

const findFinishedDownload = (
    entries: DownloadEntry[],
    trackId: string,
    sourceId: string,
): DownloadEntry | undefined => {
    if (finishedIndex?.entries !== entries) {
        const byTrack = new Map<string, DownloadEntry>();
        for (const entry of entries) {
            const key = `${entry.collection.sourceId}\n${entry.trackId}`;
            if (entry.status === 'completed' && entry.localUri && !byTrack.has(key)) {
                byTrack.set(key, entry);
            }
        }
        finishedIndex = { byTrack, entries };
    }
    return finishedIndex.byTrack.get(`${sourceId}\n${trackId}`);
};

export const getLocalDownloadForTrack = async (
    trackId: string,
    sourceId: string,
): Promise<{ localUri: string; sourceUrl: string } | null> => {
    if (!native) return null;
    const entries = cachedRegistry ?? (await readRegistry());
    const match = findFinishedDownload(entries, trackId, sourceId);
    if (!match?.localUri) return null;
    return { localUri: match.localUri, sourceUrl: match.sourceUrl };
};

/**
 * Synchronous twin of {@link getLocalDownloadForTrack} for the playback choke
 * point: returns a completed download's local URI from the in-memory registry
 * without awaiting native.list(). A cold registry (not warmed yet) or no match
 * returns null, so callers simply keep the network URL — a cold lookup means
 * "stream this time", never a wrong file.
 */
export const peekLocalDownloadForTrack = (
    trackId: string,
    sourceId: string,
): string | null => {
    if (!cachedRegistry) return null;
    return findFinishedDownload(cachedRegistry, trackId, sourceId)?.localUri ?? null;
};

export interface OfflineAudiobookFile {
    durationSeconds?: number;
    index: number;
    ino: string;
    localUri: string;
    sourceUrl: string;
    startOffsetSeconds: number;
}

export const getOfflineAudiobookFiles = async (
    bookId: string,
    sourceId: string,
): Promise<OfflineAudiobookFile[]> => {
    if (!native) return [];
    const entries = cachedRegistry ?? (await readRegistry());
    const matches = entries.filter(
        (entry) =>
            entry.status === 'completed' &&
            entry.localUri &&
            entry.collection.sourceId === sourceId &&
            entry.collection.id === bookId &&
            entry.collection.type === 'audiobook',
    );
    if (matches.length === 0) return [];
    if (matches.length === 1) {
        const only = matches[0];
        return [
            {
                durationSeconds: only.audiobookSegment?.durationSeconds,
                index: 0,
                ino: only.trackId.includes(':')
                    ? (only.trackId.split(':').pop() ?? only.trackId)
                    : only.trackId,
                localUri: only.localUri!,
                sourceUrl: only.sourceUrl,
                startOffsetSeconds: 0,
            },
        ];
    }
    return matches
        .map((entry) => {
            const inoFromKey = entry.trackId.includes(':')
                ? (entry.trackId.split(':').pop() ?? entry.trackId)
                : entry.trackId;
            return {
                durationSeconds: entry.audiobookSegment?.durationSeconds,
                index: entry.audiobookSegment?.index ?? Number.MAX_SAFE_INTEGER,
                ino: inoFromKey,
                localUri: entry.localUri!,
                sourceUrl: entry.sourceUrl,
                startOffsetSeconds: entry.audiobookSegment?.startOffsetSeconds ?? 0,
            };
        })
        .sort(
            (left, right) =>
                left.startOffsetSeconds - right.startOffsetSeconds ||
                left.index - right.index,
        );
};

let cachedDownloadsRoot: string | null = null;
export const getDownloadsRootUri = (): string => {
    // Synchronous getter for legacy call sites. Returns the last known root
    // (refreshed below) or a sensible default while the native call is in
    // flight on launch.
    if (cachedDownloadsRoot) return cachedDownloadsRoot;
    void native?.getDownloadsRootUri().then((uri) => {
        cachedDownloadsRoot = uri;
    });
    return `${FileSystem.documentDirectory ?? ''}samo-downloads/`;
};

// ---------- Storage location (internal vs SD card via SAF) ----------

export interface StorageLocationPreference {
    label: string;
    treeUri?: string;
}

let storageLocationCache: StorageLocationPreference | null = null;
const storageLocationListeners = new Set<(pref: StorageLocationPreference) => void>();

const DEFAULT_STORAGE_LOCATION: StorageLocationPreference = {
    label: 'Internal storage',
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null;

const notifyStorageListeners = () => {
    const snapshot = storageLocationCache ?? DEFAULT_STORAGE_LOCATION;
    storageLocationListeners.forEach((listener) => {
        try {
            listener(snapshot);
        } catch {
            // ignore
        }
    });
};

export const getStorageLocation = async (): Promise<StorageLocationPreference> => {
    if (storageLocationCache !== null) {
        return storageLocationCache;
    }
    try {
        const raw = await fsGetItem(STORAGE_LOCATION_KEY);
        if (!raw) {
            storageLocationCache = DEFAULT_STORAGE_LOCATION;
            return storageLocationCache;
        }
        const parsed = safeParseJson<unknown>(raw);
        if (isRecord(parsed) && typeof parsed.treeUri === 'string') {
            storageLocationCache = {
                label:
                    typeof parsed.label === 'string' && parsed.label.length > 0
                        ? parsed.label
                        : 'SD card',
                treeUri: parsed.treeUri,
            };
            return storageLocationCache;
        }
    } catch {
        // fall through
    }
    storageLocationCache = DEFAULT_STORAGE_LOCATION;
    return storageLocationCache;
};

export const subscribeStorageLocation = (
    listener: (pref: StorageLocationPreference) => void,
): (() => void) => {
    storageLocationListeners.add(listener);
    if (storageLocationCache !== null) {
        listener(storageLocationCache);
    } else {
        void getStorageLocation().then((pref) => listener(pref));
    }
    return () => {
        storageLocationListeners.delete(listener);
    };
};

const persistStorageLocation = async (
    pref: StorageLocationPreference,
): Promise<void> => {
    storageLocationCache = pref;
    notifyStorageListeners();
    try {
        if (!pref.treeUri) {
            await fsDeleteItem(STORAGE_LOCATION_KEY);
            return;
        }
        await fsSetItem(STORAGE_LOCATION_KEY, JSON.stringify(pref));
        const entries = cachedRegistry ?? (await readRegistry());
        if (entries.length > 0) {
            void exportRegistrySidecar(entries);
        }
    } catch {
        // best-effort
    }
};

export const pickSdCardStorageLocation = async (): Promise<
    StorageLocationPreference | null
> => {
    try {
        const permission =
            await FileSystem.StorageAccessFramework.requestDirectoryPermissionsAsync();
        if (!permission.granted || !permission.directoryUri) {
            return null;
        }
        const decoded = decodeURIComponent(permission.directoryUri);
        const tailMatch = decoded.match(/[:/]([^:/]+)$/);
        const friendly = tailMatch?.[1] ?? 'SD card';
        const pref: StorageLocationPreference = {
            label: `SD card · ${friendly}`,
            treeUri: permission.directoryUri,
        };
        await persistStorageLocation(pref);
        await discoverDownloadsOnDisk();
        return pref;
    } catch {
        return null;
    }
};

export const resetStorageLocation = async (): Promise<void> => {
    await persistStorageLocation(DEFAULT_STORAGE_LOCATION);
};

// ---------- SAF post-copy (entries finish on internal, then optionally move) ----------

/** Files, not rows: playlists that share a song share its file. */
const safCopyAttempted = new Set<string>();
let safCopyDriverInstalled = false;
/** One thing at a time on the card. A whole library moving at once would leave
 *  it, and everything else that reads from it, no room to breathe. */
let cardWork: Promise<void> = Promise.resolve();

const queueMovesToCard = (entries: DownloadEntry[], change?: { progressOnly: boolean }) => {
    // Byte counts moving finish nothing; scanning thousands of rows for each
    // of them did nothing but use the phone.
    if (change?.progressOnly) return;
    for (const entry of entries) {
        if (
            entry.status === 'completed' &&
            entry.localUri &&
            !entry.localUri.startsWith('content://') &&
            !safCopyAttempted.has(entry.localUri)
        ) {
            safCopyAttempted.add(entry.localUri);
            cardWork = cardWork.then(() => moveToCard(entry)).then(
                () => undefined,
                (error) => androidLog.error('Could not move a download', { error }),
            );
        }
    }
};

const installSafCopyDriver = () => {
    if (safCopyDriverInstalled) return;
    safCopyDriverInstalled = true;
    subscribeDownloads(queueMovesToCard);
};

/** False when it stays where it is: no card, or no room on it. */
const moveToCard = async (entry: DownloadEntry): Promise<boolean> => {
    const { treeUri } = await getStorageLocation();
    if (!treeUri || !entry.localUri) return false;
    const cardUri = await streamCopyToSaf(
        entry.localUri,
        treeUri,
        getCardFileName(entry.trackId),
        'audio/*',
    );
    if (!cardUri) return false;
    // The registry first: at no moment may it name a file that is gone.
    await native?.patchLocalUri(entry.id, cardUri);
    await FileSystem.deleteAsync(entry.localUri, { idempotent: true }).catch(() => undefined);
    return true;
};

export const migrateCompletedDownloadsToStorage = async (): Promise<{
    failed: number;
    migrated: number;
    reason?: string;
    skipped: number;
}> => {
    const pref = await getStorageLocation();
    if (!pref.treeUri) {
        return {
            failed: 0,
            migrated: 0,
            reason: 'Pick an SD card folder before migrating downloads.',
            skipped: 0,
        };
    }

    const entries = await readRegistry();
    let failed = 0;
    let migrated = 0;
    let skipped = 0;

    for (const entry of entries) {
        if (entry.status !== 'completed' || !entry.localUri) {
            skipped += 1;
            continue;
        }
        if (entry.localUri.startsWith('content://')) {
            skipped += 1;
            continue;
        }
        safCopyAttempted.add(entry.localUri);
        if (await moveToCard(entry).catch(() => false)) {
            migrated += 1;
        } else {
            failed += 1;
        }
    }

    return { failed, migrated, skipped };
};

// ---------- Sidecar + discovery (best-effort reconciliation) ----------

const exportRegistrySidecar = async (entries: DownloadEntry[]): Promise<void> => {
    // The sidecar is a recovery manifest for completed, on-disk downloads only.
    // Persisting queued/failed/canceled rows would let discovery resurrect
    // entries the user removed — those rows have no file for the existence check
    // to prune — so the manifest carries just the completed+localUri set.
    const recoverable = entries.filter(isSidecarRecoverable);
    const payload = JSON.stringify(recoverable);
    try {
        const root = await ensureDownloadsDirectory();
        await FileSystem.writeAsStringAsync(
            `${root}${REGISTRY_SIDECAR_FILENAME}`,
            payload,
        );
    } catch {
        // best-effort
    }
    try {
        const storage = await getStorageLocation();
        if (storage.treeUri) {
            await writeSafTextDocument(
                storage.treeUri,
                REGISTRY_SIDECAR_FILENAME,
                payload,
            );
        }
    } catch {
        // best-effort
    }
};

const ensureDownloadsDirectory = async () => {
    const root = `${FileSystem.documentDirectory ?? ''}samo-downloads/`;
    const info = await FileSystem.getInfoAsync(root);
    if (!info.exists) {
        await FileSystem.makeDirectoryAsync(root, { intermediates: true });
    }
    return root;
};

const parseSidecarPayload = (raw: string): DownloadEntry[] => {
    const parsed = safeParseJson<unknown>(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((entry): entry is DownloadEntry => {
        if (!isRecord(entry)) return false;
        return (
            typeof entry.id === 'string' &&
            typeof entry.title === 'string' &&
            typeof entry.sourceUrl === 'string' &&
            typeof entry.trackId === 'string' &&
            typeof entry.enqueuedAt === 'number' &&
            isRecord(entry.collection)
        );
    });
};

/**
 * Best-effort wipe of the exported registry sidecars (internal copy + the SAF
 * copy on the user's chosen tree). There's no SAF "delete document" primitive
 * wired up, so the SAF copy is neutralized by overwriting it with an empty
 * array — which parses to zero entries and proposes nothing on the next pass.
 */
const clearRegistrySidecars = async (
    storage?: StorageLocationPreference,
): Promise<void> => {
    try {
        const root = await ensureDownloadsDirectory();
        await FileSystem.deleteAsync(`${root}${REGISTRY_SIDECAR_FILENAME}`, {
            idempotent: true,
        });
    } catch {
        // best-effort
    }
    try {
        const pref = storage ?? (await getStorageLocation());
        if (pref.treeUri) {
            await writeSafTextDocument(pref.treeUri, REGISTRY_SIDECAR_FILENAME, '[]');
        }
    } catch {
        // best-effort
    }
};

/** Whether the file a recovery manifest speaks of is really there. */
const isFileThere = async (uri: string, card: CardIndex): Promise<boolean> => {
    if (uri.startsWith('content://')) {
        const file = findCardFile(card, uri);
        return file !== undefined && file.size !== 0;
    }
    try {
        return (await FileSystem.getInfoAsync(uri)).exists;
    } catch {
        return false;
    }
};

let discoveryInFlight: Promise<void> | null = null;
let discoveredThisSession = false;

/**
 * Discovery for the Downloads screen. It reads every file on the device, and
 * nothing it looks for can appear while the app is running, so once is enough.
 */
export const discoverDownloadsOncePerSession = async (): Promise<void> => {
    if (discoveredThisSession) return;
    discoveredThisSession = true;
    await discoverDownloadsOnDisk();
};

/**
 * For downloads kept on an SD card: move over what finished while the app was
 * closed, and fetch again what has gone from the card.
 */
export const tendSdCardDownloads = async (): Promise<void> => {
    if (!(await getStorageLocation()).treeUri) return;
    // What is on the card already needs no moving there.
    await discoverDownloadsOncePerSession();
    installSafCopyDriver();
};

/**
 * Copies on the SD card that no download uses. Older versions wrote a song there
 * again under a new name each time they lost sight of it.
 */
export const findSpareDownloadCopies = async (): Promise<CardFile[]> => {
    const { treeUri } = await getStorageLocation();
    const files = treeUri ? await listSafDownloadAudioFiles(treeUri) : null;
    return files ? findSpareCopies(await readRegistry(), files) : [];
};

export const deleteSpareDownloadCopies = async (): Promise<void> => {
    await discoverDownloadsOnDisk();
    const work = cardWork.then(async () => {
        // Looked up here, with nothing else writing to the card.
        const spares = await findSpareDownloadCopies();
        await deleteSafDocuments(spares.map((file) => file.uri));
    });
    cardWork = work.catch(() => undefined);
    await work;
    // Downloads that found the card full have room now.
    safCopyAttempted.clear();
    queueMovesToCard(await readRegistry());
};

/**
 * Hold the registry against the files in the user's SD card folder, which only
 * JS can list. A download whose file is gone from it is fetched again; a file
 * whose row is gone, as after a reinstall, gets its row back. Runs once a launch
 * and after the user picks a folder. Files in internal storage are native's own
 * to check.
 */
export const discoverDownloadsOnDisk = async (): Promise<void> => {
    if (discoveryInFlight) {
        await discoveryInFlight;
        return;
    }

    discoveryInFlight = (async () => {
        const current = await readRegistry();
        const storage = await getStorageLocation();

        // Pull in any sidecar registry rows that aren't already represented
        // natively — gives the discovery pass a starting point for
        // "this orphaned file belonged to album X" before we resort to
        // synthetic placeholder entries.
        const sidecarEntries: DownloadEntry[] = [];
        try {
            const internalRoot = await ensureDownloadsDirectory();
            const internalSidecar = `${internalRoot}${REGISTRY_SIDECAR_FILENAME}`;
            const info = await FileSystem.getInfoAsync(internalSidecar);
            if (info.exists) {
                sidecarEntries.push(
                    ...parseSidecarPayload(
                        await FileSystem.readAsStringAsync(internalSidecar),
                    ),
                );
            }
        } catch {
            // best-effort
        }
        // Null means the card couldn't be read, and then nothing is missed on it.
        const files = storage.treeUri
            ? await listSafDownloadAudioFiles(storage.treeUri)
            : null;
        const sidecar = files?.find((file) => file.name === REGISTRY_SIDECAR_FILENAME);
        if (sidecar) {
            const raw = await readSafTextDocument(sidecar.uri);
            if (raw) sidecarEntries.push(...parseSidecarPayload(raw));
        }

        // A download that moved to the card while we were listing it was looked
        // for at its old address.
        const known = new Map((await readRegistry()).map((entry) => [entry.id, entry]));
        const unchanged = current.filter(
            (entry) => known.get(entry.id)?.localUri === entry.localUri,
        );
        const { missingIds, moved } =
            storage.treeUri && files
                ? holdAgainstCard(unchanged, storage.treeUri, files)
                : { missingIds: [], moved: {} };

        // The manifest holds finished downloads only. A row in any other state
        // has no file to recover, and bringing one back would revive something
        // the user removed.
        const card = indexCardFiles(files ?? []);
        const recovered = new Map<string, DownloadEntry>();
        for (const candidate of sidecarEntries) {
            if (known.has(candidate.id) || recovered.has(candidate.id)) continue;
            if (!candidate.localUri || !isResurrectableSidecarEntry(candidate)) continue;
            if (await isFileThere(candidate.localUri, card)) {
                recovered.set(candidate.id, candidate);
            }
        }

        if (missingIds.length > 0 || Object.keys(moved).length > 0 || recovered.size > 0) {
            androidLog.info('Held the downloads against the SD card', {
                missing: missingIds.length,
                moved: Object.keys(moved).length,
                recovered: recovered.size,
            });
            await native?.reconcile(missingIds, moved, [...recovered.values()]);
            void exportRegistrySidecar(await readRegistry());
        } else if (files && !sidecar && known.size > 0) {
            // The next pass needs our list there to tell an empty folder from an
            // unreadable one.
            void exportRegistrySidecar(await readRegistry());
        }
    })().finally(() => {
        discoveryInFlight = null;
    });

    await discoveryInFlight;
};

const collectionTypeForDetail = (
    detailType: MobileMediaDetail['type'],
): DownloadCollectionInfo['type'] => {
    switch (detailType) {
        case MobileMediaDetailType.PLAYLIST:
            return 'playlist';
        case MobileMediaDetailType.AUDIOBOOK:
            return 'audiobook';
        case MobileMediaDetailType.PODCAST:
            return 'podcast';
        default:
            return 'album';
    }
};
