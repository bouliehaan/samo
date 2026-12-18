import { ServerConnectionHealthStatus, type ServerAuthenticationResult } from '@samo/core/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { testServerAuthentication } from '../../../../packages/core/src/test-fixtures';

type Session = null | ServerAuthenticationResult;

const mocks = vi.hoisted(() => ({
    check: vi.fn(),
    findServer: vi.fn(),
    loadHome: vi.fn(),
    loadServerSession: vi.fn(),
    offline: false,
    revoke: vi.fn(),
    saveServerSession: vi.fn(),
    session: null as Session,
    setBootResolved: vi.fn(),
    setOnboardingActive: vi.fn(),
}));

// Everything the session module touches besides the session is local state or
// the device, and most of it reaches react-native.
vi.mock('@samo/core/server', async (importOriginal) => ({
    ...(await importOriginal<typeof import('@samo/core/server')>()),
    revokeSamoCredential: mocks.revoke,
}));
vi.mock('../state/app-navigation', () => ({
    closeMediaDetail: vi.fn(),
    setActiveUtilityScreen: vi.fn(),
    setHomeContentState: vi.fn(),
    setSearchState: vi.fn(),
}));
vi.mock('../state/auth-session', () => ({
    getAuthSession: () => ({ serverConnection: mocks.session }),
    setAuthState: vi.fn(),
    setBootResolved: mocks.setBootResolved,
    setOnboardingActive: mocks.setOnboardingActive,
    setPassword: vi.fn(),
    setServerConnection: (next: Session) => {
        mocks.session = next;
    },
    setServerHealthByKey: vi.fn(),
    setServerUrl: vi.fn(),
    setUsername: vi.fn(),
}));
vi.mock('../state/network-state', () => ({
    isOfflineNow: () => mocks.offline,
    setServerReachability: vi.fn(),
    whenNetworkHydrated: vi.fn(),
}));
vi.mock('./artwork-prefetch', () => ({ cancelCatalogArtworkPrefetch: vi.fn() }));
vi.mock('./headless-catalog-sync', () => ({ triggerCatalogSyncNow: vi.fn() }));
vi.mock('./home-flow', () => ({ loadHomeForConnection: mocks.loadHome }));
vi.mock('./media-favorites', () => ({ loadServerFavorites: vi.fn() }));
vi.mock('./persisted-server', async () => ({
    getPersistedServerAuthKey: (await import('@samo/core/server')).getServerConnectionKey,
    loadServerSession: mocks.loadServerSession,
    mirrorServerSession: vi.fn(),
    saveServerSession: mocks.saveServerSession,
}));
vi.mock('./samo-fetch', () => ({ nativeFetch: 'native', samoFetch: 'fetcher' }));
vi.mock('./server-address', () => ({ findServer: mocks.findServer }));
vi.mock('./server-auth', () => ({ authenticateServer: vi.fn() }));
vi.mock('./server-endpoints', () => ({
    forgetEndpointProfile: vi.fn(),
    rememberSignInAddress: vi.fn(),
}));
vi.mock('./server-health', () => ({
    checkAndroidServerConnection: mocks.check,
    createCheckingServerHealthMap: vi.fn(),
    createConnectedServerHealthStatus: vi.fn(),
}));

const connected = testServerAuthentication({
    connectionKey: 'samo:server-1',
    credential: 'phone-token',
    serverId: 'server-1',
});

const health = (status: ServerConnectionHealthStatus, authentication = connected) => ({
    authentication,
    checkedAt: 1,
    message: '',
    ok: status === ServerConnectionHealthStatus.HEALTHY,
    status,
});

const load = async () => {
    vi.resetModules();
    return import('./server-session');
};

/** Launch the app and let everything that does not wait for anything run. */
const launch = async () => {
    const session = await load();
    session.restoreServersOnce();
    await vi.waitFor(() => expect(mocks.setBootResolved).toHaveBeenCalled());
    return session;
};

beforeEach(() => {
    vi.resetAllMocks();
    mocks.offline = false;
    mocks.session = null;
    mocks.loadServerSession.mockResolvedValue(null);
    mocks.check.mockResolvedValue(health(ServerConnectionHealthStatus.HEALTHY));
});

describe('restoring the saved session', () => {
    it('starts onboarding when there is none', async () => {
        await launch();

        expect(mocks.setOnboardingActive).toHaveBeenCalledWith(true);
        expect(mocks.check).not.toHaveBeenCalled();
    });

    it('finds out where the server is before asking it anything', async () => {
        mocks.loadServerSession.mockResolvedValue(connected);
        const home = { ...connected, url: 'http://192.168.1.5:6969' };
        mocks.findServer.mockImplementation(async () => {
            mocks.session = home;
        });

        await launch();
        await vi.waitFor(() => expect(mocks.loadHome).toHaveBeenCalled());

        expect(mocks.check).toHaveBeenCalledExactlyOnceWith(home);
        expect(mocks.loadHome).toHaveBeenCalledExactlyOnceWith(home);
        expect(mocks.setOnboardingActive).not.toHaveBeenCalled();
    });

    it('signs out only when the server says the session is over', async () => {
        mocks.loadServerSession.mockResolvedValue(connected);
        mocks.check.mockResolvedValue(health(ServerConnectionHealthStatus.UNAUTHORIZED));

        await launch();
        await vi.waitFor(() => expect(mocks.setOnboardingActive).toHaveBeenCalledWith(true));

        expect(mocks.session).toBeNull();
        expect(mocks.saveServerSession).toHaveBeenCalledWith(null);
        expect(mocks.loadHome).not.toHaveBeenCalled();
    });

    it.each([ServerConnectionHealthStatus.UNREACHABLE, ServerConnectionHealthStatus.ERROR])(
        'keeps the session when the check ends in "%s"',
        async (status) => {
            mocks.loadServerSession.mockResolvedValue(connected);
            mocks.check.mockResolvedValue(health(status));

            await launch();
            await vi.waitFor(() => expect(mocks.loadHome).toHaveBeenCalledWith(connected));

            expect(mocks.session).toEqual(connected);
            expect(mocks.saveServerSession).not.toHaveBeenCalled();
        },
    );

    it('opens offline without asking, and verifies once the server is back', async () => {
        mocks.loadServerSession.mockResolvedValue(connected);
        mocks.offline = true;

        const { openServerSession } = await launch();
        await vi.waitFor(() => expect(mocks.loadHome).toHaveBeenCalledOnce());
        expect(mocks.check).not.toHaveBeenCalled();

        mocks.offline = false;
        await openServerSession();
        await openServerSession();

        expect(mocks.check).toHaveBeenCalledOnce();
        expect(mocks.loadHome).toHaveBeenCalledTimes(3);
    });

    it('does not bring back a session that was left while the server was thinking', async () => {
        mocks.session = connected;
        mocks.check.mockImplementation(async () => {
            mocks.session = null;
            return health(ServerConnectionHealthStatus.HEALTHY, {
                ...connected,
                details: 'newer details',
            });
        });

        const { openServerSession } = await load();
        await openServerSession();

        expect(mocks.session).toBeNull();
        expect(mocks.saveServerSession).not.toHaveBeenCalled();
        expect(mocks.loadHome).not.toHaveBeenCalled();
    });

    it('keeps an address the server moved to while it was being checked', async () => {
        mocks.session = connected;
        mocks.check.mockImplementation(async (asked: ServerAuthenticationResult) => {
            mocks.session = { ...connected, url: 'http://192.168.1.5:6969' };
            return health(ServerConnectionHealthStatus.HEALTHY, { ...asked, details: 'newer' });
        });

        const { openServerSession } = await load();
        await openServerSession();

        expect(mocks.session).toMatchObject({ details: 'newer', url: 'http://192.168.1.5:6969' });
    });
});

describe('disconnectServer', () => {
    it('revokes the session token and disconnects without waiting for the server', async () => {
        // A server that never answers.
        mocks.revoke.mockReturnValue(new Promise(() => undefined));
        mocks.session = connected;

        await (await load()).disconnectServer(connected);

        expect(mocks.revoke).toHaveBeenCalledExactlyOnceWith('fetcher', connected);
        expect(mocks.saveServerSession).toHaveBeenCalledWith(null);
        expect(mocks.session).toBeNull();
        expect(mocks.setOnboardingActive).toHaveBeenCalledWith(true);
    });
});

describe('acceptServerAuthentication', () => {
    it('saves the session before anything can use it', async () => {
        mocks.saveServerSession.mockImplementation(async () => {
            expect(mocks.session).toBeNull();
        });

        await (await load()).acceptServerAuthentication(connected);

        expect(mocks.saveServerSession).toHaveBeenCalledOnce();
        expect(mocks.session).toEqual(connected);
        expect(mocks.revoke).not.toHaveBeenCalled();
    });

    it('revokes the token of the session a sign-in replaces, and keeps its key', async () => {
        mocks.loadServerSession.mockResolvedValue({ ...connected, connectionKey: 'samo:old-key' });

        await (await load()).acceptServerAuthentication(
            testServerAuthentication({ credential: 'new-token', serverId: 'server-1' }),
        );

        expect(mocks.revoke).toHaveBeenCalledOnce();
        expect(mocks.session).toMatchObject({
            connectionKey: 'samo:old-key',
            credential: 'new-token',
        });
    });
});
