import {
    reconcileServerAuthentication,
    revokeSamoCredential,
    type ServerAuthenticationResult,
    ServerConnectionHealthStatus,
    ServerType,
} from '@samo/core/server';

import { closeMediaDetail, setActiveUtilityScreen, setHomeContentState, setSearchState } from '../state/app-navigation';
import {
    getAuthSession,
    setAuthState,
    setBootResolved,
    setOnboardingActive,
    setPassword,
    setServerConnection,
    setServerHealthByKey,
    setServerUrl,
    setUsername,
} from '../state/auth-session';
import { isOfflineNow, setServerReachability, whenNetworkHydrated } from '../state/network-state';
import { addDefaultHttpScheme, DEFAULT_SERVER_URL, hasServerUrlTarget } from '../utils/auth-url';
import { androidLog } from '../utils/log';
import { cancelCatalogArtworkPrefetch } from './artwork-prefetch';
import { loadHomeForConnection } from './home-flow';
import { loadServerFavorites } from './media-favorites';
import { findServer } from './server-address';
import { forgetEndpointProfile, rememberSignInAddress } from './server-endpoints';
import { triggerCatalogSyncNow } from './headless-catalog-sync';
import { samoFetch } from './samo-fetch';
import {
    getPersistedServerAuthKey,
    loadServerSession,
    mirrorServerSession,
    saveServerSession,
} from './persisted-server';
import { authenticateServer } from './server-auth';
import {
    checkAndroidServerConnection,
    createCheckingServerHealthMap,
    createConnectedServerHealthStatus,
} from './server-health';

/** True when the login form holds a plausibly-submittable target. Derived at
 *  call/render time from the auth store — no hook needed. */
export const canConnectWith = (state: {
    password: string;
    serverUrl: string;
    username: string;
}): boolean =>
    hasServerUrlTarget(state.serverUrl) &&
    state.username.trim().length > 0 &&
    state.password.length > 0;

/** The session this run of the app has seen the server accept. */
let verifiedCredential: null | string = null;

/**
 * Ask the server whether the session still holds. False when there is none
 * afterwards.
 *
 * Only the server saying so ends a session. Not reaching it keeps the app going
 * on what is on the phone, so flaky Wi-Fi never forces anyone to sign in again.
 */
export const verifyServerSession = async (): Promise<boolean> => {
    const session = getAuthSession().serverConnection;
    if (!session) {
        return false;
    }
    const result = await checkAndroidServerConnection(session);
    const current = getAuthSession().serverConnection;
    if (current?.credential !== session.credential) {
        // Signed out, or signed in again, while the server was thinking.
        return current !== null;
    }

    setServerHealthByKey({ [getPersistedServerAuthKey(session)]: result });
    if (result.status === ServerConnectionHealthStatus.UNAUTHORIZED) {
        setServerConnection(null);
        setAuthState({
            message: 'Your saved session expired. Please reconnect.',
            status: 'error',
        });
        await saveServerSession(null);
        setOnboardingActive(true);
        return false;
    }

    if (result.status === ServerConnectionHealthStatus.HEALTHY) {
        verifiedCredential = session.credential;
    } else if (result.status === ServerConnectionHealthStatus.UNREACHABLE) {
        // Gone again since it was found, which says nothing about the session.
        await findServer();
    } else {
        setAuthState({
            message: 'Saved server session needs attention.',
            status: 'error',
        });
    }

    // What the server can do is read out of this app, so an update can change it
    // for a session saved before. Swapped in only then: a new object here makes
    // every cover on Home load again.
    const { capabilities, details } = result.authentication;
    if (details !== current.details) {
        const updated = { ...current, capabilities, details };
        setServerConnection(updated);
        await saveServerSession(updated);
    }
    return true;
};

/**
 * Load what comes from the server: at launch, and each time the app comes back
 * online. The first time, the saved session is verified before it is used.
 */
export const openServerSession = async (): Promise<void> => {
    const session = getAuthSession().serverConnection;
    if (!session) {
        return;
    }
    if (
        !isOfflineNow() &&
        session.credential !== verifiedCredential &&
        !(await verifyServerSession())
    ) {
        return;
    }
    const connection = getAuthSession().serverConnection;
    if (connection) {
        void loadServerFavorites(connection);
    }
    await loadHomeForConnection(connection);
};

let restoreStarted = false;

/**
 * Boot-time saved-session restore (offline-first: show the cached session
 * immediately, verify in the background). Runs once per JS lifetime — App
 * kicks it from a mount effect.
 */
export const restoreServersOnce = (): void => {
    if (restoreStarted) {
        return;
    }
    restoreStarted = true;

    const restoreServers = async () => {
        // Local and fast, and it has to land before anything decides to touch
        // the network: without the offline preference a forced-offline launch
        // still fires a full boot's worth of requests.
        await whenNetworkHydrated();

        // No saved server → straight into the first-run onboarding flow.
        // `bootResolved` lifts the splash; `onboardingActive` mounts the
        // welcome → discover → connect → sync experience.
        const session = await loadServerSession();
        if (!session) {
            setOnboardingActive(true);
            return;
        }

        setServerConnection(session);
        setServerHealthByKey(createCheckingServerHealthMap(session));
        setBootResolved(true);

        // Where the server is comes before anything asks it something: the
        // saved address is the wrong one whenever the phone has moved networks
        // since the last launch, and it times out rather than refusing.
        await mirrorServerSession(session);
        await findServer();
        await openServerSession();
    };

    void restoreServers()
        .catch((error: unknown) => {
            androidLog.error('[session] restore failed', { error });
        })
        // Whatever happens, never leave the user stuck behind the splash.
        .finally(() => setBootResolved(true));
};

export const connectServer = async (): Promise<void> => {
    const { authState, password, serverUrl, username } = getAuthSession();
    if (!canConnectWith({ password, serverUrl, username }) || authState.status === 'loading') {
        return;
    }

    const normalizedServerUrl = addDefaultHttpScheme(serverUrl);
    setServerUrl(normalizedServerUrl);
    setAuthState({ message: 'Connecting to server', status: 'loading' });
    setHomeContentState({ status: 'idle' });

    const nextAuthState = await authenticateServer(
        {
            password,
            type: ServerType.SAMO,
            url: normalizedServerUrl,
            username: username.trim(),
        },
        (message) => setAuthState({ message, status: 'loading' }),
    );

    setAuthState(nextAuthState);

    if (nextAuthState.status === 'connected') {
        await acceptServerAuthentication(nextAuthState.result);
    }
};

/**
 * Revoke a token this device is done with, on the server that issued it, so it
 * stops working instead of living on in the account's token list.
 *
 * Fired, never awaited: leaving a server must not wait on that server. When it
 * cannot be reached the token outlives the session, as every token used to.
 * Nothing retries later, because that would mean keeping the secret the user
 * just asked this device to forget.
 */
const retireCredential = (authentication: ServerAuthenticationResult): void => {
    void revokeSamoCredential(samoFetch, authentication);
};

/** Shared completion path for password login and approved device pairing. */
export const acceptServerAuthentication = async (
    authentication: ServerAuthenticationResult,
): Promise<void> => {
    setAuthState({ status: 'connected', result: authentication });
    // Carry the existing key forward when this is a server the device
    // already knows. Without it, the first login after a server starts
    // issuing identities would re-key the connection and strand the
    // catalog mirror, downloads and progress already on disk.
    const previousConnection = getAuthSession().serverConnection ?? (await loadServerSession());
    const nextConnection = reconcileServerAuthentication(authentication, previousConnection);
    const nextConnectionKey = getPersistedServerAuthKey(nextConnection);

    verifiedCredential = nextConnection.credential;
    await rememberSignInAddress(nextConnection);
    await saveServerSession(nextConnection);
    setServerConnection(nextConnection);
    setServerHealthByKey((current) => ({
        ...current,
        [nextConnectionKey]: createConnectedServerHealthStatus(nextConnection),
    }));
    // A successful login is proof of reachability. Looking for the server again
    // also finds out which of its addresses this was.
    setServerReachability('reachable');
    void findServer();
    closeMediaDetail();
    setPassword('');
    setServerUrl(DEFAULT_SERVER_URL);
    setUsername('');
    setSearchState({ status: 'idle' });
    setActiveUtilityScreen('initial-sync');
    // Signing in over a live session (Add Server while connected, or the same
    // server again) replaces its token here, the same way disconnecting drops
    // one, so it is retired the same way.
    if (previousConnection && previousConnection.credential !== nextConnection.credential) {
        retireCredential(previousConnection);
    }
    void loadServerFavorites(nextConnection);
    await loadHomeForConnection(nextConnection);

    // Kick off the on-device library mirror for the just-added source.
    // The Kotlin engine runs it, on the session saved above; progress streams
    // into the Settings "Local library" panel and the post-sync bridge warms
    // the cover-art cache when it finishes.
    void triggerCatalogSyncNow();
};

export const disconnectServer = async (
    authentication: ServerAuthenticationResult,
): Promise<void> => {
    const removedConnectionKey = getPersistedServerAuthKey(authentication);

    // Sign out on the server first, while this is still the session's live
    // address, and without waiting: everything below is local and must finish
    // whether or not the server ever answers.
    retireCredential(authentication);

    // Stop warming cover art for a server the user is leaving. A full-library
    // warm runs for minutes, so without this a disconnect kept downloading from
    // the old host — and kept holding its credentials to do it.
    cancelCatalogArtworkPrefetch();
    // The addresses go with the server. Leaving them behind would mean the next
    // connection to a DIFFERENT server at the same connection key inherited
    // somebody else's endpoints to probe.
    await forgetEndpointProfile(authentication);
    setServerReachability('unknown', null);
    setServerConnection(null);
    setServerHealthByKey((current) => {
        const nextHealthByKey = { ...current };
        delete nextHealthByKey[removedConnectionKey];
        return nextHealthByKey;
    });
    closeMediaDetail();
    setSearchState({ status: 'idle' });
    setAuthState({ status: 'idle' });
    await saveServerSession(null);
    await loadHomeForConnection(null);
    // No server left → bring the user back into the onboarding flow to
    // connect another rather than stranding them on an empty home.
    setActiveUtilityScreen(null);
    setOnboardingActive(true);
};
