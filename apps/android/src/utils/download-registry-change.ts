import { type DownloadEntry } from '../services/download-manager';

/** What native sends when the registry moves: only the rows that did. */
export interface DownloadRegistryChange {
    removedIds: string[];
    upserts: DownloadEntry[];
}

/**
 * Merge a native change into the registry we hold. Rows it doesn't mention keep
 * their identity, so memoized rows don't re-render for someone else's progress.
 *
 * `progressOnly` is true when nothing but byte counts moved: no row arrived,
 * left, changed status or changed file. Listeners that only care about what is
 * downloaded can skip those, which is nearly all of them during a transfer.
 */
export const applyDownloadRegistryChange = (
    current: DownloadEntry[],
    change: DownloadRegistryChange,
): { entries: DownloadEntry[]; progressOnly: boolean } => {
    const removed = new Set(change.removedIds);
    const upserts = new Map(change.upserts.map((entry) => [entry.id, entry]));
    let progressOnly = removed.size === 0;

    const entries: DownloadEntry[] = [];
    for (const entry of current) {
        if (removed.has(entry.id)) continue;
        const next = upserts.get(entry.id);
        if (!next) {
            entries.push(entry);
            continue;
        }
        upserts.delete(entry.id);
        if (next.status !== entry.status || next.localUri !== entry.localUri) {
            progressOnly = false;
        }
        entries.push(next);
    }
    for (const entry of upserts.values()) {
        progressOnly = false;
        entries.push(entry);
    }

    return { entries, progressOnly };
};
