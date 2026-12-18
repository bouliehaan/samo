import { cancelCatalogArtworkPrefetch } from './artwork-prefetch';
import { followCatalogChanges } from './catalog-change-stream';
import { followNetworkStatus, refreshNetworkStatus } from './network-status';
import { refreshSamoRadioDevices } from './samo-radio';
import { findServer, followServerAddress } from './server-address';
import { openServerSession } from './server-session';
import { isOfflineNow, subscribeNetworkState } from '../state/network-state';

/**
 * Wire connectivity into the app, once, at boot.
 *
 * Everything here is app-global and deliberately not owned by a component: an
 * offline app that came back online because a screen mounted would be a worse
 * bug than the one this replaces.
 */
let installed = false;

export const installNetworkBootstrap = (): void => {
    if (installed) {
        return;
    }
    installed = true;

    followNetworkStatus();
    followServerAddress();
    followCatalogChanges();

    let wasOffline = isOfflineNow();
    subscribeNetworkState(() => {
        const isOffline = isOfflineNow();
        if (isOffline === wasOffline) {
            return;
        }
        wasOffline = isOffline;

        if (isOffline) {
            // A full-library cover warm walking the network is the single most
            // obvious thing an offline app should not be doing.
            cancelCatalogArtworkPrefetch();
            // The server's own audio outputs are only reachable through the
            // server, so they go away with it — no control panel, and no "Send
            // to samo-radio" in menus that could only fail on tap.
            void refreshSamoRadioDevices();
            return;
        }

        // Back online. Everything the network feeds was skipped while it was
        // away, so it is loaded now, from wherever the server turns out to be.
        void findServer().then(openServerSession);
    });
};

/**
 * Re-check connectivity and the server's address after a spell in the
 * background. The system does not replay what happened while the process was
 * frozen, so a phone that changed networks mid-doze comes back believing
 * whatever was true when it went to sleep.
 */
export const refreshNetworkOnForeground = async (): Promise<void> => {
    await refreshNetworkStatus();
    await findServer();
};
