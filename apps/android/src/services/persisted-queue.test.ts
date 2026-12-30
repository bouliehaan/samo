import { beforeEach, describe, expect, it, vi } from 'vitest';

const store = vi.hoisted(() => new Map<string, string>());

vi.mock('./fs-storage', () => ({
    fsDeleteItem: async (key: string) => void store.delete(key),
    fsGetItem: async (key: string) => store.get(key) ?? null,
    fsSetItem: async (key: string, value: string) => void store.set(key, value),
}));

const QUEUE_KEY = 'samo.android.play-queue.v1';
const INDEX_KEY = 'samo.android.play-queue-index.v1';

// Only for a write that never comes: a hot machine is paused for seconds at a time.
const PATIENCE = 20_000;

const queueOf = (length: number, index = 0) =>
    ({
        index,
        items: Array.from({ length }, (_, n) => ({
            id: `t${n}`,
            title: `"items":[\n${n}`,
            url: `http://x/${n}`,
        })),
        title: 'one, "items":[ two',
    }) as never;

const load = async () => ({
    ...(await import('./persisted-queue')),
    ...(await import('../state/playback-queue-store')),
});
type App = Awaited<ReturnType<typeof load>>;

const start = async (): Promise<App> => {
    vi.resetModules();
    const app = await load();
    await app.installPlaybackQueuePersistence();
    return app;
};

beforeEach(() => store.clear());

describe('the saved play queue', () => {
    it('comes back as it was, at the song it had got to', async () => {
        const app = await start();
        app.setPlaybackQueue(queueOf(3));
        await vi.waitFor(() => expect(store.has(INDEX_KEY)).toBe(true), PATIENCE);
        store.set(INDEX_KEY, '2');
        expect((await start()).getPlaybackQueue()).toEqual(queueOf(3, 2));
    });

    it('comes back from the way it used to be written', async () => {
        store.set(QUEUE_KEY, JSON.stringify(queueOf(3, 1)));
        expect((await start()).getPlaybackQueue()).toEqual(queueOf(3, 1));
    });

    it('is forgotten when it was cut off', async () => {
        const app = await start();
        app.setPlaybackQueue(queueOf(3));
        await vi.waitFor(() => expect(store.has(INDEX_KEY)).toBe(true), PATIENCE);
        store.set(QUEUE_KEY, store.get(QUEUE_KEY)!.slice(0, -20));
        expect((await start()).getPlaybackQueue()).toBeNull();
    });

    it('keeps the last queue when a short one follows a long one', async () => {
        const app = await start();
        app.setPlaybackQueue(queueOf(20_000));
        await new Promise((resolve) => setTimeout(resolve, 1005));
        app.setPlaybackQueue(queueOf(2, 1));
        await vi.waitFor(() => expect(store.get(INDEX_KEY)).toBe('1'), PATIENCE);
        expect((await start()).getPlaybackQueue()).toEqual(queueOf(2, 1));
    });
});
