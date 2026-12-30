import { type DownloadEntry } from '../services/download-manager';
import { getDownloadedCollectionKey, getDownloadedTrackKey } from './download-keys';
import {
    type DownloadProgressSummary,
    EMPTY_DOWNLOAD_TALLY,
    getEntryProgress,
    summarizeDownloadTally,
} from './download-progress';

/** What native sends when the registry moves: only the rows that did. */
export interface DownloadRegistryChange {
    removedIds: string[];
    upserts: DownloadEntry[];
}

export interface DownloadsChange {
    /** Rows that arrived or moved. */
    changed: readonly DownloadEntry[];
    /** Collections with a row in this change, by `getDownloadedCollectionKey`. */
    collectionKeys: ReadonlySet<string>;
    /**
     * Nothing but byte counts moved: no row arrived, left, changed status or
     * changed file. A listener that only cares what is downloaded can skip it.
     */
    progressOnly: boolean;
}

export type DownloadedCollectionSummary = {
    collection: DownloadEntry['collection'];
    latestCompletedAt: number;
};

const finishedAt = (entry: DownloadEntry) => entry.completedAt ?? entry.enqueuedAt;
const isLive = (entry: DownloadEntry) =>
    entry.status === 'queued' || entry.status === 'downloading';

/** One playlist's (or album's, book's, show's) rows, and running totals of them. */
class CollectionDownloads {
    readonly rows = new Map<string, DownloadEntry>();
    private listed: DownloadEntry[] | null = null;
    /** Newest row per song: a retried song leaves more than one behind. */
    private latest = new Map<string, DownloadEntry>();
    private finished = 0;
    private newestFinished: DownloadEntry | null = null;
    private summary: DownloadedCollectionSummary | null = null;
    private tally = { ...EMPTY_DOWNLOAD_TALLY };
    private unfinished = 0;
    /** The totals no longer follow from the last change; count again when asked. */
    private stale = false;

    put(entry: DownloadEntry) {
        const held = this.rows.get(entry.id);
        this.rows.set(entry.id, entry);
        this.listed = null;
        if (!this.stale) this.count(entry, held);
    }

    delete(id: string) {
        this.rows.delete(id);
        this.listed = null;
        this.stale = true;
    }

    list(): DownloadEntry[] {
        this.listed ??= [...this.rows.values()];
        return this.listed;
    }

    latestPerTrack(): ReadonlyMap<string, DownloadEntry> {
        this.refresh();
        return this.latest;
    }

    /** Everything it still waits for is here: what the downloaded tick promises. */
    isComplete(): boolean {
        this.refresh();
        return this.finished > 0 && this.unfinished === 0;
    }

    /** The same object until something in it changes. */
    getSummary(): DownloadedCollectionSummary | null {
        this.refresh();
        const newest = this.newestFinished;
        if (!newest) {
            this.summary = null;
        } else if (
            this.summary?.collection !== newest.collection ||
            this.summary.latestCompletedAt !== finishedAt(newest)
        ) {
            this.summary = {
                collection: newest.collection,
                latestCompletedAt: finishedAt(newest),
            };
        }
        return this.summary;
    }

    getProgress(expectedCount?: number): DownloadProgressSummary {
        this.refresh();
        return summarizeDownloadTally(this.tally, { expectedCount });
    }

    private refresh() {
        if (!this.stale) return;
        this.latest = new Map();
        this.finished = 0;
        this.newestFinished = null;
        this.tally = { ...EMPTY_DOWNLOAD_TALLY };
        this.unfinished = 0;
        this.stale = false;
        for (const entry of this.rows.values()) this.count(entry, undefined);
    }

    private count(entry: DownloadEntry, held: DownloadEntry | undefined) {
        if (held) this.countStatus(held, -1);
        this.countStatus(entry, 1);

        if (entry.status === 'completed') {
            if (
                !this.newestFinished ||
                finishedAt(entry) > finishedAt(this.newestFinished) ||
                (entry.id === this.newestFinished.id &&
                    finishedAt(entry) === finishedAt(this.newestFinished))
            ) {
                this.newestFinished = entry;
            } else if (entry.id === this.newestFinished.id) {
                this.stale = true;
            }
        } else if (entry.id === this.newestFinished?.id) {
            this.stale = true;
        }

        const current = this.latest.get(entry.trackId);
        if (held && held.trackId !== entry.trackId) {
            this.stale = true;
        } else if (!current || entry.enqueuedAt > current.enqueuedAt) {
            if (current) this.countLatest(current, -1);
            this.countLatest(entry, 1);
            this.latest.set(entry.trackId, entry);
        } else if (current.id === entry.id) {
            if (entry.enqueuedAt < current.enqueuedAt) {
                // An older row of the same song may be the newest one now.
                this.stale = true;
            } else {
                this.countLatest(current, -1);
                this.countLatest(entry, 1);
                this.latest.set(entry.trackId, entry);
            }
        }
    }

    private countStatus(entry: DownloadEntry, by: 1 | -1) {
        // One the user cancelled is not being waited for.
        if (entry.status === 'completed') this.finished += by;
        else if (entry.status !== 'canceled') this.unfinished += by;
    }

    private countLatest(entry: DownloadEntry, by: 1 | -1) {
        this.tally.count += by;
        if (entry.status === 'completed') this.tally.completed += by;
        if (isLive(entry)) this.tally.pending += by;
        this.tally.progress += by * getEntryProgress(entry);
    }
}

/**
 * The phone's downloads, and the answers screens ask of them.
 *
 * A change costs what it touches, not what the phone holds. A playlist of a few
 * thousand songs reports a change twice a second for as long as it downloads,
 * and each one used to walk and sort every row several times over, on the thread
 * that answers taps.
 */
export class DownloadRegistry {
    private collections = new Map<string, CollectionDownloads>();
    private listed: DownloadEntry[] | null = null;
    private rows = new Map<string, DownloadEntry>();
    private summaries: DownloadedCollectionSummary[] = [];
    /** Rows by song. Two playlists with the same song hold a row each. */
    private tracks = new Map<string, Map<string, DownloadEntry>>();

    constructor(entries: readonly DownloadEntry[] = []) {
        for (const entry of entries) this.put(entry);
    }

    apply(change: DownloadRegistryChange): DownloadsChange {
        const collectionKeys = new Set<string>();
        let progressOnly = true;
        for (const id of change.removedIds) {
            const held = this.rows.get(id);
            if (!held) continue;
            progressOnly = false;
            collectionKeys.add(collectionKeyOf(held));
            this.drop(held);
        }
        for (const entry of change.upserts) {
            const held = this.rows.get(entry.id);
            if (!held || held.status !== entry.status || held.localUri !== entry.localUri) {
                progressOnly = false;
            }
            const key = collectionKeyOf(entry);
            if (held && (collectionKeyOf(held) !== key || held.trackId !== entry.trackId)) {
                progressOnly = false;
                collectionKeys.add(collectionKeyOf(held));
                this.drop(held);
            }
            collectionKeys.add(key);
            this.put(entry);
        }
        return { changed: change.upserts, collectionKeys, progressOnly };
    }

    /** What a listener is told when it knows nothing yet. */
    describeAll(): DownloadsChange {
        return {
            changed: this.list(),
            collectionKeys: new Set(this.collections.keys()),
            progressOnly: false,
        };
    }

    get size(): number {
        return this.rows.size;
    }

    get(id: string): DownloadEntry | undefined {
        return this.rows.get(id);
    }

    /** The same array until something changes. */
    list(): DownloadEntry[] {
        this.listed ??= [...this.rows.values()];
        return this.listed;
    }

    listCollection(key: string): DownloadEntry[] {
        return this.collections.get(key)?.list() ?? [];
    }

    latestPerTrack(collectionKey: string): ReadonlyMap<string, DownloadEntry> | undefined {
        return this.collections.get(collectionKey)?.latestPerTrack();
    }

    isCollectionDownloaded(key: string): boolean {
        return this.collections.get(key)?.isComplete() ?? false;
    }

    getCollectionProgress(key: string, expectedCount?: number): DownloadProgressSummary | null {
        return this.collections.get(key)?.getProgress(expectedCount) ?? null;
    }

    isTrackDownloaded(key: string): boolean {
        for (const entry of this.tracks.get(key)?.values() ?? []) {
            if (entry.status === 'completed') return true;
        }
        return false;
    }

    /** A finished download of this song that has its file. Any copy will do. */
    findFinished(trackId: string, sourceId: string): DownloadEntry | undefined {
        const rows = this.tracks.get(getDownloadedTrackKey(sourceId, trackId));
        for (const entry of rows?.values() ?? []) {
            if (entry.status === 'completed' && entry.localUri) return entry;
        }
        return undefined;
    }

    /** How far a song that is on its way has come; null when none is. */
    getTrackProgress(key: string): number | null {
        let progress: number | null = null;
        for (const entry of this.tracks.get(key)?.values() ?? []) {
            if (!isLive(entry)) continue;
            const latest = this.collections
                .get(collectionKeyOf(entry))
                ?.latestPerTrack()
                .get(entry.trackId);
            if (latest === entry) progress = getEntryProgress(entry);
        }
        return progress;
    }

    /** Collections with anything at all on the phone. The same array until one
     *  of them changes. */
    listDownloadedCollections(): DownloadedCollectionSummary[] {
        const next: DownloadedCollectionSummary[] = [];
        for (const collection of this.collections.values()) {
            const summary = collection.getSummary();
            if (summary) next.push(summary);
        }
        if (
            next.length !== this.summaries.length ||
            next.some((summary, index) => summary !== this.summaries[index])
        ) {
            this.summaries = next;
        }
        return this.summaries;
    }

    private put(entry: DownloadEntry) {
        this.rows.set(entry.id, entry);
        this.listed = null;

        const collectionKey = collectionKeyOf(entry);
        let collection = this.collections.get(collectionKey);
        if (!collection) {
            collection = new CollectionDownloads();
            this.collections.set(collectionKey, collection);
        }
        collection.put(entry);

        const trackKey = getDownloadedTrackKey(entry.collection.sourceId, entry.trackId);
        const track = this.tracks.get(trackKey);
        if (track) track.set(entry.id, entry);
        else this.tracks.set(trackKey, new Map([[entry.id, entry]]));
    }

    private drop(entry: DownloadEntry) {
        this.rows.delete(entry.id);
        this.listed = null;

        const collectionKey = collectionKeyOf(entry);
        const collection = this.collections.get(collectionKey);
        collection?.delete(entry.id);
        if (collection?.rows.size === 0) this.collections.delete(collectionKey);

        const trackKey = getDownloadedTrackKey(entry.collection.sourceId, entry.trackId);
        const track = this.tracks.get(trackKey);
        track?.delete(entry.id);
        if (track?.size === 0) this.tracks.delete(trackKey);
    }
}

const collectionKeyOf = (entry: DownloadEntry) =>
    getDownloadedCollectionKey(entry.collection.sourceId, entry.collection.id);
