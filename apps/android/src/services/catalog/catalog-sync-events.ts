import { AppState, DeviceEventEmitter } from 'react-native';

import { safeParseJson } from '../../utils/json';
import { fsGetItem, fsSetItem } from '../fs-storage';
import {
    applyNativeCatalogSyncEvent,
    refreshCatalogSyncStateFromDb,
    type CatalogSyncState,
    type NativeCatalogSyncEvent,
} from './catalog-sync-state';

// Glue between the Kotlin sync engine and the JS world. One install per app
// lifetime (App.tsx effect): forwards SamoCatalogSyncState device events into
// the sync-state store for the Settings panel, reconciles that store against
// the table on launch, on every foreground and at the end of every run, and
// fans out a "this source's mirror changed" callback that post-sync hooks
// (artwork prefetch, Home re-derive) subscribe to — so those behaviors live in
// ONE place instead of trailing every caller that used to await the old JS
// sync engine.

type SyncCompletedListener = (sourceId: string) => void;

const completedListeners = new Set<SyncCompletedListener>();
let installed = false;

/*
 * THE CHANGE WATERMARK.
 *
 * The device event is a BEST-EFFORT notification, not the record of a sync. It
 * is emitted only while a React instance is alive to receive it
 * (SamoCatalogSyncModule gates on `hasActiveReactInstance`) — and the entire
 * point of moving the sync into a Kotlin WorkManager job was that it runs while
 * the app is backgrounded or dead. So the ordinary case, the periodic
 * 30-minute refresh, emitted into nothing and every post-sync hook simply never
 * ran: cover art was never warmed in bulk, and Home and Library never
 * re-derived from the rows that had just landed. The foreground refresh looked
 * like it covered this, but it only fed the Settings panel — it never reached
 * these listeners.
 *
 * Kotlin writes the durable version of the fact into `catalog_sync_state`:
 * `changedAt`, stamped at the end of any run that changed what the mirror
 * holds, errored runs included. Persisting the last stamp we have already
 * acted on turns "did the library change?" into a question that survives
 * process death, so a run that completed while the app was not running is
 * picked up on the next launch instead of being lost — and a run that changed
 * nothing, which is nearly every run, re-derives nothing. (Keyed on the attempt
 * stamp, every sync re-derived Home and Library from an unchanged mirror, and a
 * sync now starts every time the app comes back to the front.)
 */
const WATERMARK_STORAGE_KEY = 'samo.catalog.sync.change-watermark.v1';

type WatermarkMap = Record<string, number>;

let watermark: WatermarkMap = {};
let watermarkLoaded: null | Promise<void> = null;

const loadWatermark = (): Promise<void> => {
    if (!watermarkLoaded) {
        watermarkLoaded = (async () => {
            const raw = await fsGetItem(WATERMARK_STORAGE_KEY).catch(() => null);
            const parsed = raw ? safeParseJson<unknown>(raw) : null;
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                const next: WatermarkMap = {};
                for (const [sourceId, value] of Object.entries(parsed as WatermarkMap)) {
                    if (typeof value === 'number' && Number.isFinite(value)) {
                        next[sourceId] = value;
                    }
                }
                watermark = next;
            }
        })();
    }
    return watermarkLoaded;
};

const persistWatermark = (): void => {
    void fsSetItem(WATERMARK_STORAGE_KEY, JSON.stringify(watermark)).catch(() => undefined);
};

/** When this source's mirror last changed, or 0 while a run is still in
 *  flight: deriving Home from a half-written mirror is the cold-boot
 *  deload-then-reload flash this app has already paid for once. */
const changeStamp = (state: CatalogSyncState): number => {
    if (state.status !== 'synced' && state.status !== 'error') {
        return 0;
    }
    return state.changedAt ?? 0;
};

const fanOut = (sourceId: string): void => {
    completedListeners.forEach((listener) => {
        try {
            listener(sourceId);
        } catch {
            // a post-sync hook must never break the bridge
        }
    });
};

/** Record that this source's completion has been acted on, so the live path and
 *  the durable path never both fire for the same run. */
const advanceWatermark = (sourceId: string, stamp: number): void => {
    if (stamp <= 0 || watermark[sourceId] === stamp) {
        return;
    }
    watermark[sourceId] = stamp;
    persistWatermark();
};

export const subscribeCatalogSyncCompleted = (
    listener: SyncCompletedListener,
): (() => void) => {
    completedListeners.add(listener);
    return () => {
        completedListeners.delete(listener);
    };
};

/**
 * Re-read the sync table and fan out for any source whose mirror changed since
 * that was last acted on. The one path: on launch and on every foreground it is
 * what makes a background sync visible, and at the end of a run in front it
 * answers the live event. Whichever call sees a change first advances the
 * watermark, and any other then finds nothing to do.
 */
export const reconcileCatalogSyncCompletion = async (): Promise<void> => {
    await loadWatermark();
    const states = await refreshCatalogSyncStateFromDb();
    for (const state of states) {
        const stamp = changeStamp(state);
        if (stamp > 0 && watermark[state.sourceId] !== stamp) {
            advanceWatermark(state.sourceId, stamp);
            fanOut(state.sourceId);
        }
    }
};

export const installCatalogSyncEventBridge = (): (() => void) => {
    if (installed) {
        return () => undefined;
    }
    installed = true;

    // Pick up anything that completed while this process was not running. The
    // periodic worker fires every ~30 minutes whether or not the app is alive,
    // so on an ordinary cold launch there is usually a completed run that
    // nothing has ever derived from — which is why a warm library still fetched
    // every cover over the network on startup.
    void reconcileCatalogSyncCompletion();

    const eventSubscription = DeviceEventEmitter.addListener(
        'SamoCatalogSyncState',
        (event: NativeCatalogSyncEvent) => {
            applyNativeCatalogSyncEvent(event);
            // BOTH terminal states count: an errored run may still have
            // committed plenty (items land per-variant), and the mirror-backed
            // surfaces should render whatever exists rather than wait for a
            // perfect pass. The table says whether the run changed anything;
            // its rows are visible to the next bridge read at once.
            if (event.status === 'synced' || event.status === 'error') {
                void reconcileCatalogSyncCompletion().catch(() => undefined);
            }
        },
    );

    const appStateSubscription = AppState.addEventListener('change', (next) => {
        if (next === 'active') {
            void reconcileCatalogSyncCompletion();
        }
    });

    return () => {
        installed = false;
        eventSubscription.remove();
        appStateSubscription.remove();
    };
};
