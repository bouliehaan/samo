import {
    loadSamoRecentlyPlayedHomeItems,
    type MobileHomeContent,
    type MobileHomeItem,
} from '@samo/core/mobile';
import { type ServerAuthenticationResult } from '@samo/core/server';

import {
    type AndroidRecentContentItem,
    getRecentContentItemKey,
    isEligibleRecentlyPlayedSurfaceItem,
} from './recent-content';
import { samoFetch } from './samo-fetch';

const SERVER_RECENTS_LIMIT = 48;

/** What was played last, on any device. Details come from Home where it has the
 *  same item, being the newer copy. */
export const loadServerRecents = async (
    authentication: ServerAuthenticationResult,
    home: MobileHomeContent,
): Promise<AndroidRecentContentItem[]> => {
    const onHome = new Map<string, MobileHomeItem>(
        home.sections.flatMap((section) =>
            section.items.map((item) => [getRecentContentItemKey(item), item] as const),
        ),
    );
    const played = await loadSamoRecentlyPlayedHomeItems(
        authentication,
        samoFetch,
        SERVER_RECENTS_LIMIT,
    );
    return played.flatMap((serverItem) => {
        const key = getRecentContentItemKey(serverItem);
        const item = onHome.get(key) ?? serverItem;
        return isEligibleRecentlyPlayedSurfaceItem(item) && item.lastPlayedAt
            ? [{ item, key, selectedAt: item.lastPlayedAt }]
            : [];
    });
};

/**
 * Add what was played elsewhere to what was played here.
 *
 * Items already on screen keep their place and are refreshed in it, so the shelf
 * never reshuffles under somebody looking at it.
 */
export const mergeServerRecents = (
    current: AndroidRecentContentItem[],
    played: AndroidRecentContentItem[],
): AndroidRecentContentItem[] => {
    const merged = new Map(
        current
            .filter((entry) =>
                isEligibleRecentlyPlayedSurfaceItem(entry.item, { directSong: entry.directSong }),
            )
            .map((entry) => [entry.key, entry]),
    );
    for (const entry of played) {
        const existing = merged.get(entry.key);
        if (!existing || entry.selectedAt >= existing.selectedAt) {
            merged.set(entry.key, { ...existing, ...entry });
        }
    }
    return [...merged.values()];
};
