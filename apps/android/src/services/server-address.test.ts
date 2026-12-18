import { type ServerAuthenticationResult } from '@samo/core/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { testServerAuthentication } from '../../../../packages/core/src/test-fixtures';

const HOME = 'http://192.168.1.5:6969';
const REMOTE = 'https://music.example.com';

const mocks = vi.hoisted(() => ({
    appState: 'active',
    bridge: { findServer: vi.fn() },
    preference: 'auto',
    reachability: 'unreachable',
    save: vi.fn(),
    session: null as null | ServerAuthenticationResult,
    setServerReachability: vi.fn(),
}));
vi.mock('react-native', () => ({
    AppState: {
        get currentState() {
            return mocks.appState;
        },
    },
    DeviceEventEmitter: { addListener: vi.fn() },
    NativeModules: { SamoNetworkStatus: mocks.bridge },
}));
vi.mock('../state/auth-session', () => ({
    getAuthSession: () => ({ serverConnection: mocks.session }),
    setServerConnection: (next: ServerAuthenticationResult) => {
        mocks.session = next;
    },
}));
vi.mock('../state/network-state', () => ({
    getNetworkSnapshot: () => ({
        isDeviceOnline: true,
        offlinePreference: mocks.preference,
        serverReachability: mocks.reachability,
    }),
    setServerReachability: mocks.setServerReachability,
}));
vi.mock('./persisted-server', () => ({
    mirrorServerSession: vi.fn(),
    saveServerSession: mocks.save,
}));
vi.mock('./server-endpoints', () => ({
    getEndpointProfile: async () => ({ localUrl: HOME, remoteUrl: REMOTE }),
    updateEndpointProfile: vi.fn(),
}));

import { findServer, followServerAddress } from './server-address';

const atHome = testServerAuthentication({ connectionKey: 'samo:server-1', url: HOME });
const answer = (overrides = {}) => ({
    answered: true,
    connectionKey: 'samo:server-1',
    url: HOME,
    ...overrides,
});

beforeEach(() => {
    vi.resetAllMocks();
    mocks.appState = 'active';
    mocks.preference = 'auto';
    mocks.reachability = 'unreachable';
    mocks.session = atHome;
});

afterEach(() => {
    vi.useRealTimers();
});

describe('following the server', () => {
    it('moves the session along, and only then says the server is there', async () => {
        mocks.bridge.findServer.mockResolvedValue(answer({ url: REMOTE }));
        mocks.setServerReachability.mockImplementation(() =>
            expect(mocks.session?.url).toBe(REMOTE),
        );

        await findServer();

        expect(mocks.setServerReachability).toHaveBeenCalledWith('reachable', 'remote');
        expect(mocks.save).toHaveBeenCalledWith({ ...atHome, url: REMOTE });
    });

    it('leaves the session alone when it has not moved', async () => {
        mocks.bridge.findServer.mockResolvedValue(answer());

        await findServer();

        expect(mocks.session).toBe(atHome);
        expect(mocks.save).not.toHaveBeenCalled();
        expect(mocks.setServerReachability).toHaveBeenCalledWith('reachable', 'local');
    });

    it('says so when no address answers', async () => {
        mocks.bridge.findServer.mockResolvedValue(answer({ answered: false }));

        await findServer();

        expect(mocks.session).toBe(atHome);
        expect(mocks.setServerReachability).toHaveBeenCalledExactlyOnceWith('unreachable');
    });

    it('ignores an answer about a server that was left in the meantime', async () => {
        mocks.bridge.findServer.mockImplementation(async () => {
            mocks.session = null;
            return answer({ url: REMOTE });
        });

        await findServer();

        expect(mocks.session).toBeNull();
        expect(mocks.setServerReachability).not.toHaveBeenCalled();
    });

    it('asks nothing in forced offline mode', async () => {
        mocks.preference = 'forced';

        await findServer();

        expect(mocks.bridge.findServer).not.toHaveBeenCalled();
    });
});

describe('looking again while the server is nowhere', () => {
    it('keeps looking while the app is in front', () => {
        vi.useFakeTimers();
        mocks.bridge.findServer.mockResolvedValue(answer({ answered: false }));
        followServerAddress();

        vi.advanceTimersByTime(60_000);

        expect(mocks.bridge.findServer).toHaveBeenCalledTimes(3);
    });

    it('does not look from the background', () => {
        vi.useFakeTimers();
        mocks.appState = 'background';
        followServerAddress();

        vi.advanceTimersByTime(60 * 60_000);

        expect(mocks.bridge.findServer).not.toHaveBeenCalled();
    });
});
