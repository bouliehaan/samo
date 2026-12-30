import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getMobileContentSource, type MobileHomeContent } from '@samo/core/mobile';
import { testServerAuthentication } from '../../../../packages/core/src/test-fixtures';
import { type CatalogSyncState } from './catalog/catalog-sync-state';
import { type AndroidHomeContentState } from './home-content';

const mocks = vi.hoisted(() => ({
    auth: null as ReturnType<typeof testServerAuthentication> | null,
    build: vi.fn(),
    heroes: vi.fn(),
    offline: true,
    state: { status: 'idle' } as AndroidHomeContentState,
    syncStates: [] as CatalogSyncState[],
    writes: [] as AndroidHomeContentState[],
}));

vi.mock('../state/auth-session', () => ({
    getAuthSession: () => ({ serverConnection: mocks.auth }),
}));
vi.mock('../state/app-navigation', () => ({
    getAppNavigation: () => ({ homeContentState: mocks.state }),
    setHomeContentState: (
        next: AndroidHomeContentState | ((state: AndroidHomeContentState) => AndroidHomeContentState),
    ) => {
        mocks.state = typeof next === 'function' ? next(mocks.state) : next;
        mocks.writes.push(mocks.state);
    },
}));
vi.mock('../state/app-session', () => ({ setRecentContentItems: vi.fn() }));
vi.mock('../state/network-state', () => ({ isOfflineNow: () => mocks.offline }));
vi.mock('../state/samo-radio', () => ({ samoRadioReachFor: vi.fn(), setSamoRadioReach: vi.fn() }));
vi.mock('./catalog/catalog-reads', () => ({ buildCatalogHomeContent: mocks.build }));
vi.mock('./catalog/catalog-sync-state', () => ({ getCatalogSyncStates: () => mocks.syncStates }));
vi.mock('./home-hero-visit', () => ({
    homeHeroAccountKey: (auth: ReturnType<typeof testServerAuthentication>) =>
        `${auth.serverId}:${auth.userId}`,
    loadHomeHeroRecommendation: mocks.heroes,
}));
vi.mock('./samo-radio', () => ({ refreshSamoRadioDevices: vi.fn() }));
vi.mock('../handlers/recents', () => ({ hydrateRecentContent: vi.fn() }));
vi.mock('./recent-content', () => ({ savePersistedRecentContentItems: vi.fn() }));
vi.mock('./recent-content-sync', () => ({
    loadServerRecents: vi.fn(),
    mergeServerRecents: vi.fn(),
}));
vi.mock('../utils/recent-content-dedupe', () => ({
    collectFreshAlbumItems: vi.fn(),
    reconcileRecentContentItemsIfChanged: vi.fn(),
}));

const content: MobileHomeContent = {
    errors: [],
    loadedAt: 1,
    sections: [],
    serverTitle: 'Cached library',
};

beforeEach(() => {
    vi.resetModules();
    mocks.auth = testServerAuthentication({ serverId: 'server-a', userId: 'user-a' });
    mocks.state = { status: 'idle' };
    mocks.syncStates = [];
    mocks.writes = [];
    mocks.offline = true;
    mocks.heroes.mockReset().mockResolvedValue([]);
    mocks.build.mockReset().mockResolvedValue(content);
});

describe('Home startup and account changes', () => {
    it('reads Home again for new heroes, and leaves it alone when they are the same', async () => {
        const { refreshHomeFromMirror, refreshHomeHeroes } = await import('./home-flow');
        await refreshHomeFromMirror();
        mocks.offline = false;
        await refreshHomeHeroes();
        expect(mocks.state.status).toBe('loaded');
        const reads = mocks.build.mock.calls.length;
        mocks.writes = [];

        await refreshHomeHeroes();
        expect(mocks.build).toHaveBeenCalledTimes(reads);
        expect(mocks.writes).toEqual([]);

        mocks.heroes.mockResolvedValue([{ id: 'album-1', title: 'New', type: 'album' }]);
        await refreshHomeHeroes();
        expect(mocks.build).toHaveBeenCalledTimes(reads + 1);
    });

    it('keeps the first mirror paint usable while session validation reloads the same account', async () => {
        const { refreshHomeFromMirror, loadHomeForConnection } = await import('./home-flow');
        await refreshHomeFromMirror();
        const painted = mocks.state;
        mocks.writes = [];
        let finish!: (value: MobileHomeContent) => void;
        mocks.build.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));

        const refresh = loadHomeForConnection({ ...mocks.auth! });
        expect(mocks.state).toBe(painted);
        expect(mocks.writes).toEqual([]);
        finish(content);
        await refresh;
        expect(mocks.writes.every((state) => state.status === 'loaded')).toBe(true);
    });

    it('clears the previous account immediately when a different account connects', async () => {
        const { refreshHomeFromMirror, loadHomeForConnection } = await import('./home-flow');
        await refreshHomeFromMirror();
        mocks.auth = testServerAuthentication({ serverId: 'server-a', userId: 'user-b' });
        mocks.build.mockResolvedValueOnce(null);
        await loadHomeForConnection(mocks.auth);
        expect(mocks.state).toEqual({ status: 'loading' });
    });

    it('does not resurrect a disconnected account when its mirror read finishes late', async () => {
        const { refreshHomeFromMirror, loadHomeForConnection } = await import('./home-flow');
        let finish!: (value: MobileHomeContent) => void;
        mocks.build.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
        const pending = refreshHomeFromMirror();
        mocks.auth = null;
        await loadHomeForConnection(null);
        finish(content);
        await pending;
        expect(mocks.state).toEqual({ status: 'idle' });
    });

    it('ignores a delayed connection load after another account has painted', async () => {
        const { refreshHomeFromMirror, loadHomeForConnection } = await import('./home-flow');
        let finish!: (value: MobileHomeContent) => void;
        mocks.build.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
        const pending = loadHomeForConnection(mocks.auth);
        mocks.auth = testServerAuthentication({ serverId: 'server-b' });
        const replacement = { ...content, serverTitle: 'New library' };
        mocks.build.mockResolvedValueOnce(replacement);
        await refreshHomeFromMirror();
        finish(content);
        await pending;
        expect(mocks.state).toEqual({ content: replacement, status: 'loaded' });
    });
});

describe('Home with no library on the phone', () => {
    const syncOf = (status: CatalogSyncState['status']): CatalogSyncState => ({
        detailCount: 0,
        itemCount: 0,
        sourceId: getMobileContentSource(mocks.auth!).id,
        status,
        trackCount: 0,
        updatedAt: 1,
    });

    beforeEach(() => {
        mocks.build.mockResolvedValue(null);
    });

    it('keeps loading while the first sync is still running', async () => {
        mocks.syncStates = [syncOf('syncing')];
        const { refreshHomeFromMirror } = await import('./home-flow');
        await refreshHomeFromMirror();
        expect(mocks.state).toEqual({ status: 'loading' });
    });

    it('shows an empty Home once a sync found nothing', async () => {
        mocks.syncStates = [syncOf('synced')];
        const { refreshHomeFromMirror } = await import('./home-flow');
        await refreshHomeFromMirror();
        expect(mocks.state).toMatchObject({ content: { sections: [] }, status: 'loaded' });
    });

    it('says the sync failed instead of loading for good', async () => {
        mocks.syncStates = [syncOf('error')];
        const { refreshHomeFromMirror } = await import('./home-flow');
        await refreshHomeFromMirror();
        expect(mocks.state.status).toBe('error');
    });

    it('paints again when the sync it waits on finishes', async () => {
        mocks.syncStates = [syncOf('syncing')];
        const { refreshHomeFromMirror, settleHomeAfterSync } = await import('./home-flow');
        await refreshHomeFromMirror();
        mocks.syncStates = [syncOf('synced')];
        settleHomeAfterSync(mocks.syncStates);
        await vi.waitFor(() => expect(mocks.state.status).toBe('loaded'));
    });
});
