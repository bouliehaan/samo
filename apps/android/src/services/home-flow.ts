import {
    getMobileContentSource,
    loadMobileDiscoveryForServers,
    loadMobilePodcastFeedForServers,
    loadMobileRadioForServers,
    type MobileHomeContent,
} from '@samo/core/mobile';
import { type ServerAuthenticationResult } from '@samo/core/server';

import { hydrateRecentContent } from '../handlers/recents';
import { getAppNavigation, setHomeContentState } from '../state/app-navigation';
import { setRecentContentItems } from '../state/app-session';
import { getAuthSession } from '../state/auth-session';
import { isOfflineNow } from '../state/network-state';
import { samoRadioReachFor, setSamoRadioReach } from '../state/samo-radio';
import { describeError } from '../utils/error-message';
import {
    collectFreshAlbumItems,
    reconcileRecentContentItemsIfChanged,
} from '../utils/recent-content-dedupe';
import { buildCatalogHomeContent, type HomeLiveSections } from './catalog/catalog-reads';
import { type CatalogSyncState, getCatalogSyncStates } from './catalog/catalog-sync-state';
import { deepEqual, reconcileHomeContent } from './home-content';
import { homeHeroAccountKey, loadHomeHeroRecommendation } from './home-hero-visit';
import { buildHomeLoadKey, dedupeInFlight } from './in-flight-requests';
import { traceAsync } from './jank-trace';
import { savePersistedRecentContentItems } from './recent-content';
import { loadServerRecents, mergeServerRecents } from './recent-content-sync';
import { refreshSamoRadioDevices } from './samo-radio';

/**
 * Home is built from two things: the library on the phone, and a few shelves
 * only the server can fill (Discover, Podcast Feed, Radio, the announcement on
 * top). Painting is always the same, whichever of the two has news: read the
 * library, add the shelves the server last answered with.
 */
const NOTHING_LIVE: HomeLiveSections = { discover: [], heroes: [], podcastFeed: [], radio: [] };

/** Whose Home this is. Everything below belongs to them. */
let account: null | string = null;
let live = NOTHING_LIVE;

/** A later paint knows everything an earlier one does, so the earlier is dropped. */
let paints = 0;
let prunePending = false;

const selectHomeAccount = (authentication: null | ServerAuthenticationResult): void => {
    const next = authentication ? homeHeroAccountKey(authentication) : null;
    if (next === account) {
        return;
    }
    account = next;
    live = NOTHING_LIVE;
    paints += 1;
    setHomeContentState({ status: authentication ? 'loading' : 'idle' });
};

/**
 * Paint Home. Null when there is nothing to show yet, as on a fresh install
 * until the first sync lands.
 *
 * Only a sync knows that a shelf is really gone, and may take it away
 * ([prune]). Anything else adds and updates, so that one thin read cannot blank
 * the page.
 */
const paintHome = async (
    authentication: ServerAuthenticationResult,
    { prune = false } = {},
): Promise<MobileHomeContent | null> => {
    const paint = (paints += 1);
    prunePending ||= prune;
    const content = await traceAsync('home.deriveFromMirror', () =>
        buildCatalogHomeContent(authentication, live),
    );
    if (paint !== paints) {
        return content;
    }
    if (content) {
        const pruneNow = prunePending;
        prunePending = false;
        setHomeContentState((current) => {
            if (current.status !== 'loaded') {
                return { content, status: 'loaded' };
            }
            const next = reconcileHomeContent(current.content, content, { prune: pruneNow });
            // The same page: nothing on screen has to render for it.
            return next === current.content ? current : { content: next, status: 'loaded' };
        });
    } else {
        // Nothing on the phone. That is "loading" only until a sync of this
        // server has finished: after one, the library is empty or the sync
        // failed, and Home says so instead of showing a skeleton for good.
        const sync = syncStateOf(authentication, getCatalogSyncStates());
        setHomeContentState((current) => {
            if (current.status === 'loaded') {
                return current;
            }
            if (sync?.status === 'synced') {
                return {
                    content: {
                        errors: [],
                        loadedAt: Date.now(),
                        sections: [],
                        serverTitle: getMobileContentSource(authentication).title,
                    },
                    status: 'loaded',
                };
            }
            if (sync?.status === 'error') {
                return {
                    message: 'Your library could not be loaded from the server. samo tries again on its own.',
                    status: 'error',
                };
            }
            return { status: 'loading' };
        });
    }
    return content;
};

const syncStateOf = (
    authentication: ServerAuthenticationResult,
    states: CatalogSyncState[],
): CatalogSyncState | undefined => {
    const sourceId = getMobileContentSource(authentication).id;
    return states.find((state) => state.sourceId === sourceId);
};

/**
 * For the sync-state store: while Home waits for a library that is not on the
 * phone yet, paint it again when a sync of this server finishes. A sync that
 * brings nothing changes nothing in the mirror, so nothing else would.
 */
export const settleHomeAfterSync = (states: CatalogSyncState[]): void => {
    const { serverConnection } = getAuthSession();
    if (!serverConnection || getAppNavigation().homeContentState.status !== 'loading') {
        return;
    }
    const status = syncStateOf(serverConnection, states)?.status;
    if (status === 'synced' || status === 'error') {
        void refreshHomeFromMirror();
    }
};

/** Paint Home again from what is on the phone: on connect, and after a sync. */
export const refreshHomeFromMirror = async (options?: { prune?: boolean }): Promise<void> => {
    const { serverConnection } = getAuthSession();
    if (serverConnection) {
        selectHomeAccount(serverConnection);
        await paintHome(serverConnection, options);
    }
};

/**
 * Load the Radio shelf and fold it into Home.
 *
 * Apart from the other live shelves, and retryable on its own, because radio has
 * no copy on the phone: when it fails the tab is simply empty. So the outcome is
 * recorded (`setSamoRadioReach`) for the Radio tab to explain itself with, even
 * when the shelf keeps its old contents. An empty answer leaves them standing: a
 * server that momentarily lists no stations should not blank a full shelf.
 */
export const loadHomeRadioSection = (authentication: ServerAuthenticationResult): Promise<void> =>
    dedupeInFlight(`${buildHomeLoadKey([authentication])}-radio`, async () => {
        const mine = homeHeroAccountKey(authentication);
        const radio = await loadMobileRadioForServers({ authentication });
        if (account !== mine) {
            return;
        }
        setSamoRadioReach(
            radio.error
                ? samoRadioReachFor(false, describeError(radio.error, 'The server did not respond.'))
                : samoRadioReachFor(true),
        );
        if (radio.items.length > 0) {
            live = { ...live, radio: radio.items };
            await paintHome(authentication);
        }
    });

/** Refresh recommendations without reloading the library or showing a spinner. */
export const refreshHomeHeroes = async (): Promise<void> => {
    const { serverConnection } = getAuthSession();
    if (!serverConnection || isOfflineNow()) {
        return;
    }
    await dedupeInFlight(`${buildHomeLoadKey([serverConnection])}-heroes`, async () => {
        const mine = homeHeroAccountKey(serverConnection);
        // An announcement needs live evidence: a stale one does not linger.
        const heroes = await loadHomeHeroRecommendation(serverConnection).catch(() => []);
        if (account !== mine) {
            return;
        }
        // Asked every minute and at every visit to Home, and nearly always
        // answered the same. Reading all of Home again for that is work in the
        // way of the very tap that opened it.
        const isNews = !live.heroesLoaded || !deepEqual(live.heroes, heroes);
        live = { ...live, heroes, heroesLoaded: true };
        if (isNews) {
            await paintHome(serverConnection);
        }
    });
};

/** A shelf the server did not answer for keeps what it last had. */
const loadLiveSections = async (
    authentication: ServerAuthenticationResult,
): Promise<Partial<HomeLiveSections>> => {
    const [discover, podcastFeed, heroes] = await Promise.all([
        loadMobileDiscoveryForServers({ authentication }).catch(() => undefined),
        loadMobilePodcastFeedForServers({ authentication }).catch(() => undefined),
        loadHomeHeroRecommendation(authentication).catch(() => []),
    ]);
    return {
        ...(discover && { discover }),
        ...(podcastFeed && { podcastFeed }),
        heroes,
        heroesLoaded: true,
    };
};

export const loadHomeForConnection = async (
    authentication: null | ServerAuthenticationResult,
): Promise<void> => {
    selectHomeAccount(authentication);

    // Whether this server has a samo-radio. It rides along here because this is
    // the one call every connect, restore and disconnect makes, and because the
    // answer is needed before anything asks for it: the long-press menu offers
    // "Send to samo-radio" from the store, and should not grow the row a beat
    // after opening. A disconnect clears it.
    void refreshSamoRadioDevices();

    if (!authentication) {
        return;
    }
    const mine = account;

    // The library first: instant, and all there is to show offline.
    await paintHome(authentication);
    if (account !== mine || isOfflineNow()) {
        return;
    }

    const answer = await dedupeInFlight(buildHomeLoadKey([authentication]), () =>
        loadLiveSections(authentication),
    );
    if (account !== mine) {
        return;
    }
    live = { ...live, ...answer };
    void loadHomeRadioSection(authentication);
    const content = await paintHome(authentication);
    if (!content) {
        return;
    }

    const played = await loadServerRecents(authentication, content).catch(() => []);
    await hydrateRecentContent();
    if (account !== mine) {
        return;
    }
    setRecentContentItems((current) => {
        const next = reconcileRecentContentItemsIfChanged(
            mergeServerRecents(current, played),
            collectFreshAlbumItems(content.sections),
        );
        void savePersistedRecentContentItems(next);
        return next;
    });
};
