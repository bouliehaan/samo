import { getServerConnectionKey, normalizeBaseUrl } from '@samo/core/server';
import { AppState, DeviceEventEmitter, NativeModules } from 'react-native';

import { getAuthSession, setServerConnection } from '../state/auth-session';
import { getNetworkSnapshot, setServerReachability } from '../state/network-state';
import { androidLog } from '../utils/log';
import { mirrorServerSession, saveServerSession } from './persisted-server';
import {
    getEndpointProfile,
    updateEndpointProfile,
    type ServerEndpointProfile,
} from './server-endpoints';

/**
 * Following the server between its home and its public address.
 *
 * Which of them answers is settled natively (SamoServerAddress.kt), because the
 * phone changes networks in a pocket, when none of this runs. This is where the
 * rest of the app hears about it: whether the server can be reached, and where.
 */

interface ServerAnswer {
    answered: boolean;
    connectionKey: null | string;
    /** Where it is reached now; where it was reached last when nothing answered. */
    url: null | string;
}

interface SamoNetworkStatusBridge {
    findServer(): Promise<ServerAnswer>;
}

/** Retry cadence while the server is nowhere and the app is in front. Slow
 *  enough to be free, fast enough that walking back into range feels instant. */
const RETRY_MS = 20_000;

const follow = async ({ answered, connectionKey, url }: ServerAnswer): Promise<void> => {
    const { serverConnection } = getAuthSession();
    if (!serverConnection || connectionKey !== getServerConnectionKey(serverConnection)) {
        // Signed out, or into another server, while this one was being asked.
        return;
    }
    if (!answered || !url) {
        setServerReachability('unreachable');
        return;
    }

    // The address before the verdict: being back online is what sets everything
    // else asking again, and it should ask where the server is.
    if (normalizeBaseUrl(url) !== normalizeBaseUrl(serverConnection.url)) {
        const moved = { ...serverConnection, url: normalizeBaseUrl(url) };
        setServerConnection(moved);
        void saveServerSession(moved);
    }
    const { remoteUrl } = await getEndpointProfile(serverConnection);
    setServerReachability('reachable', normalizeBaseUrl(url) === remoteUrl ? 'remote' : 'local');
};

/**
 * Look for the server again, at every address it has.
 *
 * Free to call whenever it might have moved: a look taken a moment ago answers
 * for this one. Does nothing in forced offline mode, where the one request it
 * takes would break the promise that nothing is sent.
 */
export const findServer = async (): Promise<void> => {
    const bridge = NativeModules.SamoNetworkStatus as SamoNetworkStatusBridge | undefined;
    if (
        !bridge ||
        !getAuthSession().serverConnection ||
        getNetworkSnapshot().offlinePreference === 'forced'
    ) {
        return;
    }
    try {
        await follow(await bridge.findServer());
    } catch (error) {
        androidLog.error('[network] looking for the server failed', { error });
    }
};

/**
 * Hear about every look the phone takes by itself, and keep looking while the
 * server is nowhere and the app is in front: networks report their changes, but
 * a server that finished rebooting does not. React Native holds timers back in
 * the background anyway, except while a headless task runs; this says so here
 * instead of leaning on it.
 */
export const followServerAddress = (): void => {
    DeviceEventEmitter.addListener('SamoServerAddress', (answer: ServerAnswer) => {
        void follow(answer);
    });
    setInterval(() => {
        const network = getNetworkSnapshot();
        if (
            AppState.currentState === 'active' &&
            network.serverReachability === 'unreachable' &&
            network.isDeviceOnline
        ) {
            void findServer();
        }
    }, RETRY_MS);
};

/** Apply an edit from the network settings screen, and act on it at once, so the
 *  readout there describes the new addresses and not the ones they replaced. */
export const saveServerAddresses = async (
    patch: Partial<ServerEndpointProfile>,
): Promise<ServerEndpointProfile> => {
    const { serverConnection } = getAuthSession();
    if (!serverConnection) {
        return {};
    }
    const profile = await updateEndpointProfile(serverConnection, patch);
    await mirrorServerSession(serverConnection);
    await findServer();
    return profile;
};
