import { beforeEach, describe, expect, it, vi } from 'vitest';

import { testServerAuthentication } from '../../../../packages/core/src/test-fixtures';

const mocks = vi.hoisted(() => ({
    mirror: {
        clear: vi.fn(),
        load: vi.fn(),
        save: vi.fn(),
    },
    store: {
        deleteItemAsync: vi.fn(),
        getItemAsync: vi.fn(),
        setItemAsync: vi.fn(),
    },
}));
vi.mock('react-native', () => ({ NativeModules: { SamoAuthMirror: mocks.mirror } }));
vi.mock('expo-secure-store', () => mocks.store);
vi.mock('./server-endpoints', () => ({
    getEndpointProfile: async () => ({
        localUrl: 'http://192.168.1.5:6969',
        remoteUrl: 'https://music.example.com',
    }),
}));

import { loadServerSession, saveServerSession } from './persisted-server';

const session = testServerAuthentication({ connectionKey: 'samo:server-1', serverId: 'server-1' });

beforeEach(() => {
    vi.resetAllMocks();
    mocks.mirror.clear.mockResolvedValue(undefined);
    mocks.mirror.load.mockResolvedValue(null);
    mocks.mirror.save.mockResolvedValue(undefined);
    mocks.store.deleteItemAsync.mockResolvedValue(undefined);
    mocks.store.getItemAsync.mockResolvedValue(null);
    mocks.store.setItemAsync.mockResolvedValue(undefined);
});

describe('the saved session', () => {
    it('is handed to native with every address the server has', async () => {
        await saveServerSession(session);

        const [handedOver] = JSON.parse(mocks.mirror.save.mock.calls[0][0]);
        expect(handedOver).toMatchObject({
            addresses: ['http://192.168.1.5:6969', 'https://music.example.com'],
            connectionKey: 'samo:server-1',
            credential: 'test-token',
        });
        expect(JSON.parse(handedOver.session)).toEqual(session);
    });

    it('comes back from native when the system can no longer decrypt it', async () => {
        mocks.store.getItemAsync.mockRejectedValue(new Error('Could not decrypt the value'));
        mocks.mirror.load.mockResolvedValue(JSON.stringify(session));

        expect(await loadServerSession()).toEqual(session);
    });

    it('is nothing when there is none anywhere', async () => {
        expect(await loadServerSession()).toBeNull();
    });

    it('stays forgotten when signing out overtakes a save that is still running', async () => {
        let finishSaving = () => {};
        mocks.mirror.save.mockReturnValue(
            new Promise<void>((resolve) => {
                finishSaving = resolve;
            }),
        );
        const saving = saveServerSession(session);
        const signingOut = saveServerSession(null);
        await vi.waitFor(() => expect(mocks.mirror.save).toHaveBeenCalled());
        expect(mocks.mirror.clear).not.toHaveBeenCalled();

        finishSaving();
        await Promise.all([saving, signingOut]);

        expect(mocks.mirror.clear).toHaveBeenCalledOnce();
        expect(mocks.store.deleteItemAsync).toHaveBeenCalledOnce();
    });

    it('is still handed to native when the system refuses to store it', async () => {
        mocks.store.setItemAsync.mockRejectedValue(new Error('keystore is gone'));

        await saveServerSession(session);

        expect(mocks.mirror.save).toHaveBeenCalledOnce();
    });
});
