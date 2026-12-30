import {
    parsePodcastPlaybackEpisodeId,
    parseSamoAudiobookIdFromPlaybackId,
    parseSamoMusicTrackIdFromPlaybackId,
    type MobilePlayableAudio,
} from '@samo/core/mobile';
import {
    findServerAuthenticationForSource,
    getSamoBearerToken,
    type ServerAuthenticationResult,
} from '@samo/core/server';

import { getContentSourceFromPlaybackItem, getPlaybackItemSourceId } from './content-source';
import { mapInSlices } from './time-slice';

// Asked up to three times for every song of a queue, so it does not take the
// address apart to answer.
const isSamoApiStreamUrl = (url: string | undefined): boolean =>
    url !== undefined && /^[a-z][a-z\d+.-]*:\/\/[^/?#]*[^?#]*\/api\/v1\//i.test(url);

type SamoProgressKind = NonNullable<MobilePlayableAudio['samoProgressKind']>;

const deriveSamoProgressTarget = (
    item: MobilePlayableAudio,
): { kind: SamoProgressKind; targetId: string } | null => {
    if (item.source === 'music') {
        const trackId = parseSamoMusicTrackIdFromPlaybackId(item.id);
        return trackId ? { kind: 'music-track', targetId: trackId } : null;
    }
    if (item.source === 'audiobook') {
        const audiobookId = parseSamoAudiobookIdFromPlaybackId(item.id);
        return audiobookId ? { kind: 'audiobook', targetId: audiobookId } : null;
    }
    if (item.source === 'podcast') {
        const episodeId = parsePodcastPlaybackEpisodeId(item.id);
        return episodeId ? { kind: 'podcast-episode', targetId: episodeId } : null;
    }
    return null;
};

type AuthFinder = (item: MobilePlayableAudio) => ServerAuthenticationResult | undefined;

/** Whose item this is. Worked out once per server, not per item: a queue holds
 *  thousands of songs and nearly always one server. */
const createAuthFinder = (serverConnection: ServerAuthenticationResult | null): AuthFinder => {
    const found = new Map<string | undefined, ServerAuthenticationResult | undefined>();
    return (item) => {
        const sourceId = getPlaybackItemSourceId(item);
        if (!found.has(sourceId)) {
            const source = getContentSourceFromPlaybackItem(item, serverConnection);
            found.set(
                sourceId,
                source ? findServerAuthenticationForSource(serverConnection, source) : undefined,
            );
        }
        return found.get(sourceId);
    };
};

/**
 * Attach server credentials + native progress sync target for every queue
 * item. The native side uses [serverUrl] + [serverBearerToken] to mint fresh
 * stream tokens during auto-advance, and [samoProgressKind] + [samoProgressTargetId]
 * to PATCH `/api/v1/playback/{kind}/{id}` from the foreground service while
 * JS is suspended — that's what makes resume positions survive screen sleep.
 */
export const attachNativeStreamCredentials = (
    item: MobilePlayableAudio,
    serverConnection: ServerAuthenticationResult | null,
    findAuth: AuthFinder = createAuthFinder(serverConnection),
): MobilePlayableAudio => {
    // serverStreamUrl marks a server-backed item whose playable `url` is
    // external (direct podcast enclosure). It MUST still get credentials —
    // native uses them for the proxy fallback mint AND for the progress-sync
    // PATCH that keeps resume positions flowing while JS is asleep.
    // A downloaded one does too: native has to know which song the file is, to
    // fetch it from the server should the file turn out to be gone.
    if (
        !/^(file|content):/.test(item.url) &&
        !isSamoApiStreamUrl(item.url) &&
        !isSamoApiStreamUrl(item.castUrl) &&
        !isSamoApiStreamUrl(item.serverStreamUrl)
    ) {
        return item;
    }

    const auth = findAuth(item);
    if (!auth) {
        return item;
    }

    const progressTarget = deriveSamoProgressTarget(item);

    // The token itself, not just that there is one. A queue can outlive its
    // session (disconnect, then sign in again), and the token it was stamped
    // with was revoked on the way out; keeping it would park every item on a
    // 401 the moment it needs a fresh stream token.
    const credentialsMatch =
        item.serverUrl === auth.url && item.serverBearerToken === getSamoBearerToken(auth);
    const progressMatch =
        item.samoProgressKind === progressTarget?.kind &&
        item.samoProgressTargetId === progressTarget?.targetId;
    if (credentialsMatch && progressMatch) {
        return item;
    }

    return {
        ...item,
        serverBearerToken: getSamoBearerToken(auth),
        serverUrl: auth.url,
        ...(progressTarget
            ? {
                  samoProgressKind: progressTarget.kind,
                  samoProgressTargetId: progressTarget.targetId,
              }
            : {}),
    };
};

/** Every item of a queue made ready for the native player, `finish` last. */
export const attachNativeStreamCredentialsToQueue = (
    queue: {
        items: MobilePlayableAudio[];
        samoPlaylistId?: string;
    },
    serverConnection: ServerAuthenticationResult | null,
    finish: (item: MobilePlayableAudio) => MobilePlayableAudio,
): Promise<MobilePlayableAudio[]> => {
    const findAuth = createAuthFinder(serverConnection);
    return mapInSlices(queue.items, (item) => {
        const credentialed = attachNativeStreamCredentials(item, serverConnection, findAuth);
        // Per-item samoPlaylistId stamp so the native progress writer knows
        // when to fire the per-playlist scrobble alongside the per-track one,
        // without having to query the queue payload separately.
        return finish(
            queue.samoPlaylistId &&
                credentialed.samoProgressKind === 'music-track' &&
                credentialed.samoPlaylistId !== queue.samoPlaylistId
                ? { ...credentialed, samoPlaylistId: queue.samoPlaylistId }
                : credentialed,
        );
    });
};
