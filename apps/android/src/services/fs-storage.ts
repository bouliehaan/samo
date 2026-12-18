// Filesystem-backed key/value storage for the app's own settings and small
// lists: where downloads go, the offline switch, saved server addresses,
// favourites, recents. SecureStore is the right home for secrets, but it warns
// above 2KB and is slow to write.
//
// Everything in this folder is something the user would notice losing, so
// nothing here is ever cleaned up by age or size.

import * as FileSystem from 'expo-file-system/legacy';

const DIR_NAME = 'samo-cache';

/**
 * Caches that older builds kept in this folder, now kept in the catalog
 * database. They can be hundreds of files; nothing reads them any more.
 */
const RETIRED_CACHE_PREFIXES = [
    'samo.android.detail-cache.',
    'samo.android.home-cache.',
    'samo.catalog.sync.derived-watermark.',
];

const getDir = () => `${FileSystem.documentDirectory ?? ''}${DIR_NAME}/`;

let dirReady: Promise<string> | null = null;

const ensureDir = (): Promise<string> => {
    dirReady ??= (async () => {
        const dir = getDir();
        const info = await FileSystem.getInfoAsync(dir);
        if (!info.exists) {
            await FileSystem.makeDirectoryAsync(dir, { intermediates: true });
        }
        return dir;
    })().catch((error: unknown) => {
        dirReady = null;
        throw error;
    });
    return dirReady;
};

const legacySanitizeKey = (key: string): string => key.replace(/[^a-zA-Z0-9._-]+/g, '_');

const sanitizeKey = (key: string): string => legacySanitizeKey(key).slice(0, 48) || 'key';

const hashKey = (key: string): string => {
    let first = 0x811c9dc5;
    let second = 0x9e3779b9;

    for (let index = 0; index < key.length; index += 1) {
        const code = key.charCodeAt(index);
        first = Math.imul(first ^ code, 0x01000193) >>> 0;
        second = Math.imul(second ^ code, 0x85ebca6b) >>> 0;
    }

    return `${first.toString(36)}${second.toString(36)}${key.length.toString(36)}`;
};

const uriFor = (key: string): string => `${getDir()}${sanitizeKey(key)}.${hashKey(key)}.json`;

const tempUriFor = (key: string): string => `${getDir()}${sanitizeKey(key)}.${hashKey(key)}.tmp`;

const legacyUriFor = (key: string): string => `${getDir()}${legacySanitizeKey(key)}.json`;

/**
 * The last write asked for, per key. Writes to one key run one after another:
 * they share a temp file, and two at once could leave the key holding neither
 * value. Never rejects.
 */
const pendingWrites = new Map<string, Promise<void>>();

const enqueueWrite = (key: string, write: () => Promise<void>): Promise<void> => {
    const previous = pendingWrites.get(key) ?? Promise.resolve();
    const next = previous.then(write).catch(() => {
        // Best-effort. The app still works without persistence; the value just
        // won't survive a restart.
    });
    pendingWrites.set(key, next);
    void next.then(() => {
        if (pendingWrites.get(key) === next) {
            pendingWrites.delete(key);
        }
    });
    return next;
};

export const fsGetItem = async (key: string): Promise<string | null> => {
    try {
        await pendingWrites.get(key);
        for (const uri of [uriFor(key), legacyUriFor(key)]) {
            const info = await FileSystem.getInfoAsync(uri);
            if (info.exists) {
                return await FileSystem.readAsStringAsync(uri);
            }
        }
        return null;
    } catch {
        return null;
    }
};

export const fsSetItem = (key: string, value: string): Promise<void> =>
    enqueueWrite(key, async () => {
        await ensureDir();
        const tempUri = tempUriFor(key);
        await FileSystem.writeAsStringAsync(tempUri, value);
        // A rename: it replaces the old file in one step, so there is no
        // moment, and no crash, in which the key has no value.
        await FileSystem.moveAsync({ from: tempUri, to: uriFor(key) });
    });

export const fsDeleteItem = (key: string): Promise<void> =>
    enqueueWrite(key, async () => {
        await Promise.allSettled([
            FileSystem.deleteAsync(uriFor(key), { idempotent: true }),
            FileSystem.deleteAsync(tempUriFor(key), { idempotent: true }),
            FileSystem.deleteAsync(legacyUriFor(key), { idempotent: true }),
        ]);
    });

/** Removes what older builds cached here. Cheap once it has run: one listing. */
export const fsRemoveRetiredCaches = async (): Promise<void> => {
    try {
        const dir = getDir();
        const names = await FileSystem.readDirectoryAsync(dir);
        for (const name of names) {
            if (RETIRED_CACHE_PREFIXES.some((prefix) => name.startsWith(prefix))) {
                await FileSystem.deleteAsync(`${dir}${name}`, { idempotent: true });
            }
        }
    } catch {
        // Nothing to clean, or the next launch tries again.
    }
};
