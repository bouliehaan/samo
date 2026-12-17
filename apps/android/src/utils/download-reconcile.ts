import { type DownloadEntry } from '../services/download-manager';

// Pure helpers for holding the downloads registry against the files that are
// actually on the SD card. All I/O (listing the tree, checking a path) is the
// caller's, so this module stays unit-testable with no native dependency.

/** A file in the user's SD card folder. `size` is -1 when the card won't say. */
export interface CardFile {
    name: string;
    size: number;
    uri: string;
}

export const sanitizeForPath = (value: string): string =>
    value.replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 80) || 'item';

/** The one name a song has on the card. */
export const getCardFileName = (trackId: string): string => `${sanitizeForPath(trackId)}.audio`;

/** Android calls a second file of the same name "x.audio (1)". */
const stripCopyNumber = (name: string): string => name.replace(/ \(\d+\)$/, '');

const decode = (value: string): string => {
    try {
        return decodeURIComponent(value);
    } catch {
        return value;
    }
};

/**
 * The card's files by address. One document can be written down with or without
 * percent-encoding, and by its whole URI or only the document id at its end, so
 * each file is filed under all of these.
 */
export type CardIndex = Map<string, CardFile>;

const getUriKeys = (uri: string): string[] => {
    const tail = uri.split('/').pop() ?? uri;
    return [uri, decode(uri), tail, decode(tail)];
};

export const indexCardFiles = (files: CardFile[]): CardIndex => {
    const index: CardIndex = new Map();
    for (const file of files) {
        for (const key of getUriKeys(file.uri)) index.set(key, file);
    }
    return index;
};

export const findCardFile = (index: CardIndex, uri: string): CardFile | undefined => {
    for (const key of getUriKeys(uri)) {
        const file = key ? index.get(key) : undefined;
        if (file) return file;
    }
    return undefined;
};

/**
 * Whether a sidecar row is eligible to be recovered back into the registry.
 * Only FINISHED downloads qualify: a queued / downloading / failed / canceled
 * row has no file to recover, so resurrecting it would just revive an entry the
 * user already removed (and it would slip past the file-existence prune, which
 * only judges `completed` rows). This is the guard that stops failed/canceled
 * "phantoms" from reappearing on every Downloads-screen mount.
 */
export const isResurrectableSidecarEntry = (entry: DownloadEntry): boolean =>
    entry.status === 'completed';

/**
 * Rows the sidecar manifest should persist: completed downloads that point at a
 * file. Keeping anything else out of the manifest means there's nothing for
 * discovery to wrongly recover in the first place.
 */
export const isSidecarRecoverable = (entry: DownloadEntry): boolean =>
    entry.status === 'completed' && !!entry.localUri;

const isInTree = (uri: string, treeUri: string): boolean =>
    decode(uri).startsWith(`${decode(treeUri)}/document/`);

/** All of the song is in `file`. A card that filled up holds empty and cut ones. */
const isWhole = (file: CardFile, entry: DownloadEntry): boolean => {
    const expected = entry.totalBytes ?? entry.bytesDownloaded;
    return file.size !== 0 && (file.size < 0 || !expected || file.size === expected);
};

/** samo's own list of what is downloaded, kept next to the songs. */
export const REGISTRY_SIDECAR_FILENAME = 'samo-download-registry.json';

/**
 * Hold the downloads against the files in the SD card folder `treeUri`.
 *
 * `moved` gives rows the address of a whole copy of their song, if it is not the
 * one they name: that file is gone or damaged, or it is a duplicate, or the song
 * is still in the phone's own storage, or the row is waiting to download a song
 * the card has. `missingIds` are the rows the card should have a file for and
 * doesn't. A file in another folder, from before the user
 * picked this one, was not looked for and is not missed.
 */
export const holdAgainstCard = (
    entries: DownloadEntry[],
    treeUri: string,
    files: CardFile[],
): { missingIds: string[]; moved: Record<string, string> } => {
    const index = indexCardFiles(files);
    // A folder that failed to be read can look like an empty one. Our own list is
    // always in there, so a listing without it does not say what is gone.
    const canTellGone = files.some((file) => file.name === REGISTRY_SIDECAR_FILENAME);
    const copies = new Map<string, CardFile[]>();
    for (const file of files) {
        const name = stripCopyNumber(file.name);
        const held = copies.get(name);
        if (held) held.push(file);
        else copies.set(name, [file]);
    }
    // The plain name first, so every row of a song settles on the same file.
    for (const held of copies.values()) {
        held.sort((a, b) => a.name.length - b.name.length || (a.name < b.name ? -1 : 1));
    }

    const missingIds: string[] = [];
    const moved: Record<string, string> = {};
    for (const entry of entries) {
        const best = copies
            .get(getCardFileName(entry.trackId))
            ?.find((file) => isWhole(file, entry));
        if (entry.status === 'queued' || entry.status === 'failed') {
            // Waiting to be downloaded, with the song on the card all along. Its
            // length has to be known, or a cut file would pass for the song.
            if (best && entry.totalBytes) moved[entry.id] = best.uri;
            continue;
        }
        if (entry.status !== 'completed' || !entry.localUri) continue;
        const own = isInTree(entry.localUri, treeUri)
            ? findCardFile(index, entry.localUri)
            : undefined;
        if (best) {
            if (best !== own) moved[entry.id] = best.uri;
        } else if (
            canTellGone &&
            isInTree(entry.localUri, treeUri) &&
            !(own && isWhole(own, entry))
        ) {
            missingIds.push(entry.id);
        }
    }
    return { missingIds, moved };
};

/**
 * Files on the card that no download uses, of songs that have a whole file of
 * their own there. Songs with no download at all are left alone.
 */
export const findSpareCopies = (entries: DownloadEntry[], files: CardFile[]): CardFile[] => {
    const index = indexCardFiles(files);
    const used = new Set<CardFile>();
    const safeSongs = new Set<string>();
    for (const entry of entries) {
        const own = entry.localUri ? findCardFile(index, entry.localUri) : undefined;
        if (!own) continue;
        used.add(own);
        if (entry.status === 'completed' && isWhole(own, entry)) {
            safeSongs.add(stripCopyNumber(own.name));
        }
    }
    return files.filter((file) => !used.has(file) && safeSongs.has(stripCopyNumber(file.name)));
};
