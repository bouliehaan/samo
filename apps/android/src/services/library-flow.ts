import { type MobileFullCollectionVariant } from '@samo/core/mobile';

import { getAppNavigation, setMediaTypeCollections } from '../state/app-navigation';
import { getAuthSession } from '../state/auth-session';
import {
    EMPTY_MEDIA_TYPE_COLLECTIONS,
    MEDIA_TYPE_COLLECTION_KEYS,
    type MediaTypeCollectionKey,
} from '../types/library-tab';
import { type CatalogItemOrdering } from './catalog/catalog-repository';
import { loadAndroidFullCollection } from './full-collection';

// Race guards: a slow read that lands after a newer request (or a reset on
// disconnect) is dropped instead of clobbering fresher state.
const mediaTypeCollectionFetchTokens: Record<MediaTypeCollectionKey, number> = {
    audiobooks: 0,
    podcasts: 0,
};

const MEDIA_TYPE_COLLECTION_VARIANT: Record<
    MediaTypeCollectionKey,
    MobileFullCollectionVariant
> = {
    audiobooks: 'audiobook',
    podcasts: 'podcast',
};

/** The order each tab's grid opens in — deliberately the SAME ordering the
 *  type's Home shelf uses (books newest-first, shows A–Z by sort_name), so the
 *  grid reads as that shelf continued rather than a reshuffle of it. */
const MEDIA_TYPE_COLLECTION_ORDERING: Record<MediaTypeCollectionKey, CatalogItemOrdering> = {
    audiobooks: { direction: 'desc', sort: 'added' },
    podcasts: { direction: 'asc', sort: 'title' },
};

// None of the loads in this module touch the network: every one reads the
// on-device catalog mirror. Being offline is not a reason to stop reading local
// data — bailing out when offline is what once emptied these grids the moment
// the Wi-Fi dropped.

/**
 * The COMPLETE mirror collection behind an Audiobooks / Podcasts tab grid.
 * Those grids used to be derived from the Home shelves, which are capped at
 * HOME_SECTION_ITEM_LIMIT (24) — so the tabs could never list more than 24
 * books/shows however big the library was. The tab is a browse surface: it
 * reads the whole type, like View All does.
 */
export const startMediaTypeCollectionLoad = (mediaType: MediaTypeCollectionKey): void => {
    const serverConnection = getAuthSession().serverConnection;
    if (!serverConnection) {
        return;
    }

    // Leaving 'idle' is what marks the tab as opened, so post-sync refreshes
    // keep it fresh. The grid keeps painting from the Home shelf slice while
    // this lands — the read widens the grid, it never empties it.
    setMediaTypeCollections((current) =>
        current[mediaType].status === 'loaded'
            ? current
            : { ...current, [mediaType]: { status: 'loading' } },
    );

    const requestId = (mediaTypeCollectionFetchTokens[mediaType] += 1);
    void (async () => {
        const next = await loadAndroidFullCollection(
            serverConnection,
            MEDIA_TYPE_COLLECTION_VARIANT[mediaType],
            MEDIA_TYPE_COLLECTION_ORDERING[mediaType],
        );
        if (mediaTypeCollectionFetchTokens[mediaType] !== requestId) {
            return;
        }
        setMediaTypeCollections((current) => ({ ...current, [mediaType]: next }));
    })();
};

/** Post-sync re-derive for the media-type tabs the user has actually opened
 *  (anything past 'idle'); a never-visited tab stays cold. 'loading' counts —
 *  that's a tab opened while its mirror rows hadn't landed yet. */
export const refreshLibraryFromMirror = (): void => {
    if (!getAuthSession().serverConnection) {
        return;
    }
    const collections = getAppNavigation().mediaTypeCollections;
    for (const mediaType of MEDIA_TYPE_COLLECTION_KEYS) {
        if (collections[mediaType].status !== 'idle') {
            startMediaTypeCollectionLoad(mediaType);
        }
    }
};

/** No server: clear the media-type grids and invalidate any in-flight loads so
 *  a late response can't repopulate them. */
export const resetLibraryContent = (): void => {
    for (const mediaType of MEDIA_TYPE_COLLECTION_KEYS) {
        mediaTypeCollectionFetchTokens[mediaType] += 1;
    }
    setMediaTypeCollections(EMPTY_MEDIA_TYPE_COLLECTIONS);
};
