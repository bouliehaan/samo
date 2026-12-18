import { getMobileContentSource } from '@samo/core/mobile';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { testServerAuthentication } from '../../../../packages/core/src/test-fixtures';
import { loadServerFavorites, setSamoMusicFavorite } from './media-favorites';

const mocks = vi.hoisted(() => ({
    browse: vi.fn(),
    keys: new Set<string>(),
    offline: false,
    patch: vi.fn(),
}));

vi.mock('@samo/core/server', async (importOriginal) => ({
    ...(await importOriginal<typeof import('@samo/core/server')>()),
    getSamoMusicBrowse: mocks.browse,
    patchSamoPlayback: mocks.patch,
}));
vi.mock('../state/app-session', () => ({
    setFavoritedKeys: (next: Set<string> | ((current: Set<string>) => Set<string>)) => {
        mocks.keys = typeof next === 'function' ? next(mocks.keys) : next;
    },
}));
vi.mock('../state/network-state', () => ({ isOfflineNow: () => mocks.offline }));
vi.mock('./samo-fetch', () => ({ samoFetch: 'fetcher' }));

const auth = testServerAuthentication({ serverId: 'server-a', userId: 'user-a' });
const source = getMobileContentSource(auth).id;

beforeEach(() => {
    mocks.browse.mockReset();
    mocks.patch.mockReset().mockResolvedValue(undefined);
    mocks.keys = new Set();
    mocks.offline = false;
});

describe('hearts read back from the server', () => {
    it('reads every page and shows exactly what the server holds for this server', async () => {
        mocks.keys = new Set([
            `${source}:album:unhearted-elsewhere`,
            `${source}:playlist:kept-on-phone`,
            'other-server:song:kept',
        ]);
        mocks.browse
            .mockResolvedValueOnce({
                albums: [{ id: 'al-1' }],
                artists: [{ id: 'ar-1' }],
                total: 3,
                tracks: [],
            })
            .mockResolvedValueOnce({ albums: [], artists: [], total: 3, tracks: [{ id: 't-1' }] });

        await loadServerFavorites(auth);

        expect(mocks.browse).toHaveBeenNthCalledWith(2, 'fetcher', auth, 'favorites', {
            limit: 500,
            offset: 2,
        });
        expect([...mocks.keys].sort()).toEqual(
            [
                `${source}:album:al-1`,
                `${source}:artist:ar-1`,
                `${source}:playlist:kept-on-phone`,
                `${source}:song:t-1`,
                'other-server:song:kept',
            ].sort(),
        );
    });

    it('does not heart an album or artist just because one of its songs is', async () => {
        mocks.browse.mockResolvedValueOnce({
            albums: [{ id: 'al-of-song' }, { id: 'al-hearted' }],
            artists: [{ id: 'ar-of-song' }],
            total: 4,
            tracks: [{ albumId: 'al-of-song', artistIds: ['ar-of-song'], id: 't-1' }],
        });

        await loadServerFavorites(auth);

        expect([...mocks.keys].sort()).toEqual(
            [`${source}:album:al-hearted`, `${source}:song:t-1`].sort(),
        );
    });

    it('leaves the hearts alone when the server cannot be read', async () => {
        mocks.keys = new Set([`${source}:album:al-1`]);
        mocks.browse.mockRejectedValue(new Error('down'));

        await loadServerFavorites(auth);

        expect([...mocks.keys]).toEqual([`${source}:album:al-1`]);
    });

    it('does not ask while offline', async () => {
        mocks.offline = true;

        await loadServerFavorites(auth);

        expect(mocks.browse).not.toHaveBeenCalled();
    });

    it('drops a read that a heart tapped meanwhile has made stale', async () => {
        let answer!: (value: unknown) => void;
        mocks.browse.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
        mocks.keys = new Set([`${source}:album:just-hearted`]);

        const reading = loadServerFavorites(auth);
        await setSamoMusicFavorite(auth, 'music-album', 'just-hearted', true);
        answer({ albums: [], artists: [], total: 0, tracks: [] });
        await reading;

        expect([...mocks.keys]).toEqual([`${source}:album:just-hearted`]);
    });
});
