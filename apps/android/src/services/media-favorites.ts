import { getMobileContentSource, MobileHomeItemType } from '@samo/core/mobile';
import {
    getSamoMusicBrowse,
    patchSamoPlayback,
    samoItemsOf,
    type SamoPlaybackTargetKind,
    type ServerAuthenticationResult,
} from '@samo/core/server';

import { setFavoritedKeys } from '../state/app-session';
import { isOfflineNow } from '../state/network-state';
import { samoFetch } from './samo-fetch';

/** Hearts sent since a read of them began: that read is then out of date. */
let heartsSent = 0;

export const setSamoMusicFavorite = async (
    authentication: ServerAuthenticationResult,
    kind: Extract<SamoPlaybackTargetKind, 'music-album' | 'music-artist' | 'music-track'>,
    id: string,
    favorite: boolean,
): Promise<void> => {
    heartsSent += 1;
    await patchSamoPlayback(samoFetch, authentication, kind, id, { favorite });
};

const FAVORITES_PAGE = 500;

/**
 * Songs, albums and artists hearted on this server are kept there, not on the
 * phone: read them back at launch and on coming back online, so a restart (or
 * a heart changed on another device) no longer leaves them looking unhearted.
 * Shows exactly what the server holds for this server's hearts; anything else
 * hearted (playlists, other servers) is left alone.
 */
export const loadServerFavorites = async (
    authentication: ServerAuthenticationResult,
): Promise<void> => {
    if (isOfflineNow()) {
        return;
    }
    const sourceId = getMobileContentSource(authentication).id;
    const prefixes = [
        `${sourceId}:song:`,
        `${sourceId}:${MobileHomeItemType.ALBUM}:`,
        `${sourceId}:${MobileHomeItemType.ARTIST}:`,
    ];
    const sentBefore = heartsSent;
    const keys = new Set<string>();
    const albums: string[] = [];
    const artists: string[] = [];
    // The server counts an album or artist as a favorite when one of its songs
    // is; only the song carries the heart the user gave.
    const albumsOfSongs = new Set<string>();
    const artistsOfSongs = new Set<string>();
    try {
        for (let offset = 0; ; ) {
            const page = await getSamoMusicBrowse(samoFetch, authentication, 'favorites', {
                limit: FAVORITES_PAGE,
                offset,
            });
            const pageArtists = samoItemsOf(page.artists);
            const pageAlbums = samoItemsOf(page.albums);
            const tracks = samoItemsOf(page.tracks);
            pageArtists.forEach((artist) => artists.push(artist.id));
            pageAlbums.forEach((album) => albums.push(album.id));
            tracks.forEach((track) => {
                keys.add(`${prefixes[0]}${track.id}`);
                if (track.albumId) albumsOfSongs.add(track.albumId);
                track.artistIds?.forEach((id) => artistsOfSongs.add(id));
            });
            const count =
                pageArtists.length +
                pageAlbums.length +
                tracks.length +
                samoItemsOf(page.playlists).length;
            offset += count;
            if (count === 0 || offset >= (page.total ?? 0)) {
                break;
            }
        }
    } catch {
        // Kept as shown; the next launch or reconnect reads them again.
        return;
    }
    if (heartsSent !== sentBefore) {
        return;
    }
    albums
        .filter((id) => !albumsOfSongs.has(id))
        .forEach((id) => keys.add(`${prefixes[1]}${id}`));
    artists
        .filter((id) => !artistsOfSongs.has(id))
        .forEach((id) => keys.add(`${prefixes[2]}${id}`));
    setFavoritedKeys((current) => {
        const next = new Set<string>();
        current.forEach((key) => {
            if (!prefixes.some((prefix) => key.startsWith(prefix))) {
                next.add(key);
            }
        });
        keys.forEach((key) => next.add(key));
        return next;
    });
};
