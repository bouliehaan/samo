import { fsDeleteItem, fsGetItem, fsSetItem } from './fs-storage';
import {
    type AndroidPlaybackQueue,
    getPlaybackQueue,
    setPlaybackQueue,
    subscribePlaybackQueue,
} from '../state/playback-queue-store';
import { safeParseJson } from '../utils/json';

/**
 * The play queue, kept across the app being killed. Without it Play after a
 * restart found only the last item played: one song, then silence.
 *
 * The queue is written when its contents change and its place in it on its
 * own, a few bytes: a long queue rewritten at every song would be megabytes a
 * few minutes apart for as long as music plays.
 */
const QUEUE_KEY = 'samo.android.play-queue.v1';
const INDEX_KEY = 'samo.android.play-queue-index.v1';
const WRITE_DELAY_MS = 1000;

type Contents = Pick<AndroidPlaybackQueue, 'editablePlaylist' | 'items'> | null;

let installed = false;
let saved: Contents = null;
let savedIndex = -1;
let timer: ReturnType<typeof setTimeout> | undefined;

const contentsOf = (queue: AndroidPlaybackQueue | null): Contents =>
    queue && queue.items.length > 0
        ? { editablePlaylist: queue.editablePlaylist, items: queue.items }
        : null;

const sameContents = (left: Contents, right: Contents): boolean =>
    left === right ||
    (left !== null &&
        right !== null &&
        left.items === right.items &&
        left.editablePlaylist === right.editablePlaylist);

const isSaved = (queue: AndroidPlaybackQueue | null): boolean =>
    sameContents(contentsOf(queue), saved) && (queue === null || queue.index === savedIndex);

const write = (): void => {
    timer = undefined;
    const queue = getPlaybackQueue();
    const contents = contentsOf(queue);
    if (!sameContents(contents, saved)) {
        saved = contents;
        if (!queue || !contents) {
            savedIndex = -1;
            void fsDeleteItem(QUEUE_KEY);
            void fsDeleteItem(INDEX_KEY);
            return;
        }
        void fsSetItem(QUEUE_KEY, JSON.stringify(queue));
    }
    if (queue && queue.index !== savedIndex) {
        savedIndex = queue.index;
        void fsSetItem(INDEX_KEY, String(queue.index));
    }
};

const scheduleWrite = (): void => {
    if (timer === undefined && !isSaved(getPlaybackQueue())) {
        timer = setTimeout(write, WRITE_DELAY_MS);
    }
};

const isStoredQueue = (value: unknown): value is AndroidPlaybackQueue => {
    if (typeof value !== 'object' || value === null) {
        return false;
    }
    const { index, items } = value as Partial<AndroidPlaybackQueue>;
    return (
        Array.isArray(items) &&
        items.length > 0 &&
        typeof index === 'number' &&
        items.every(
            (item: unknown) =>
                typeof item === 'object' &&
                item !== null &&
                typeof (item as { id?: unknown }).id === 'string' &&
                typeof (item as { url?: unknown }).url === 'string',
        )
    );
};

/** Puts back the queue a previous run left, then keeps it saved. Once, at boot. */
export const installPlaybackQueuePersistence = async (): Promise<void> => {
    if (installed) {
        return;
    }
    installed = true;

    const [rawQueue, rawIndex] = await Promise.all([fsGetItem(QUEUE_KEY), fsGetItem(INDEX_KEY)]);
    const stored = rawQueue ? safeParseJson<unknown>(rawQueue) : null;
    // Something started playing while the files were read: its queue is the one.
    if (isStoredQueue(stored) && getPlaybackQueue() === null) {
        const index = Number(rawIndex ?? stored.index);
        const queue = {
            ...stored,
            index: Number.isInteger(index)
                ? Math.min(Math.max(0, index), stored.items.length - 1)
                : 0,
        };
        setPlaybackQueue(queue);
        saved = contentsOf(queue);
        savedIndex = queue.index;
    }

    subscribePlaybackQueue(scheduleWrite);
    scheduleWrite();
};
