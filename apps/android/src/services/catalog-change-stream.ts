import { getSamoClientId, setSamoClientLabel } from '@samo/core/server';
import { AppState } from 'react-native';

import { getAuthSession, subscribeAuthSession } from '../state/auth-session';
import { isOfflineNow, subscribeNetworkState } from '../state/network-state';
import { safeParseJson } from '../utils/json';
import { triggerCatalogSyncNow } from './headless-catalog-sync';
import { findServer } from './server-address';

/**
 * Live catalog-change notifications, for as long as the app is in front.
 *
 * The phone learns about the rest of the world through a sync that runs every 30
 * minutes. That is the right shape for an app in the background, and a poor
 * answer to "I just edited this playlist on the desktop and the phone is in my
 * other hand". So while the app is open it listens to the server, and a change
 * made elsewhere starts the same sync the app's own edits do.
 *
 * The open connection doubles as the way to notice that the server is gone: it
 * drops, or goes quiet, and the address check is asked what that means.
 *
 * A server too old to have the stream costs freshness until the next periodic
 * sync, nothing more.
 */

// Names this device in the server's log and in the origin echo. The random
// suffix is what makes the id unique; this only makes it readable.
setSamoClientLabel('android');

/** Ignore repeat notifications inside this window — an import or a scan can
 *  announce many changes, and they all resolve to the same one sync. */
const COALESCE_MS = 1_500;
/** The server answers at once, and then says something every 25 seconds. */
const ANSWER_MS = 15_000;
const SILENCE_MS = 70_000;
const RETRY_MIN_MS = 2_000;
const RETRY_MAX_MS = 30_000;

let request: null | XMLHttpRequest = null;
/** The server and session being listened to; null when there is none to. */
let listeningTo: null | string = null;
let failures = 0;
let retryTimer: ReturnType<typeof setTimeout> | undefined;
let silenceTimer: ReturnType<typeof setTimeout> | undefined;
let syncTimer: ReturnType<typeof setTimeout> | undefined;

const syncSoon = (): void => {
    syncTimer ??= setTimeout(() => {
        syncTimer = undefined;
        void triggerCatalogSyncNow();
    }, COALESCE_MS);
};

/**
 * Handle one SSE frame: `event: <type>\ndata: <json>\n\n`. The server documents
 * that the JSON never contains a raw newline, so there is no folding to undo.
 * Heartbeats are comments, and fall through as nothing.
 */
const handleFrame = (frame: string): void => {
    const field = (name: string) =>
        frame
            .split('\n')
            .find((line) => line.startsWith(`${name}:`))
            ?.slice(name.length + 1)
            .trim();

    if (field('event') !== 'catalog-changed') {
        return;
    }
    // This device's own edit. It has already invalidated what it needed to and
    // kicked its own sync; re-syncing on the echo is pure round trip.
    const change = safeParseJson<{ origin?: string }>(field('data') ?? '');
    if (change?.origin !== getSamoClientId()) {
        syncSoon();
    }
};

const close = (): void => {
    const open = request;
    // Let go first: aborting reports back as a drop.
    request = null;
    open?.abort();
    clearTimeout(retryTimer);
    clearTimeout(silenceTimer);
};

const dropped = (): void => {
    close();
    retryTimer = setTimeout(open, Math.min(RETRY_MIN_MS * 2 ** failures, RETRY_MAX_MS));
    failures += 1;
    void findServer();
};

const open = (): void => {
    const { serverConnection } = getAuthSession();
    if (!serverConnection) {
        return;
    }

    // XMLHttpRequest rather than fetch: it hands over the bytes so far as they
    // come in, which is all a response that never ends has to give.
    const stream = new XMLHttpRequest();
    request = stream;
    let read = 0;

    silenceTimer = setTimeout(dropped, ANSWER_MS);
    stream.onreadystatechange = () => {
        if (request !== stream) {
            return;
        }
        if (stream.readyState === XMLHttpRequest.DONE) {
            if (stream.status >= 400 && stream.status < 500) {
                // Not a thing this server has, or not for this session. Asking
                // again would be told the same.
                close();
            } else {
                dropped();
            }
            return;
        }
        if (stream.readyState !== XMLHttpRequest.LOADING || stream.status !== 200) {
            return;
        }

        clearTimeout(silenceTimer);
        silenceTimer = setTimeout(dropped, SILENCE_MS);
        if (read === 0) {
            // Anything can have changed while nobody was listening.
            failures = 0;
            syncSoon();
        }
        for (;;) {
            const end = stream.responseText.indexOf('\n\n', read);
            if (end < 0) {
                break;
            }
            handleFrame(stream.responseText.slice(read, end));
            read = end + 2;
        }
    };
    stream.open('GET', `${serverConnection.url}/api/v1/catalog/events`);
    stream.setRequestHeader('Authorization', `Bearer ${serverConnection.credential}`);
    stream.setRequestHeader('Accept', 'text/event-stream');
    stream.send();
};

const update = (): void => {
    const { serverConnection } = getAuthSession();
    const wanted =
        serverConnection && AppState.currentState === 'active' && !isOfflineNow()
            ? `${serverConnection.url} ${serverConnection.credential}`
            : null;
    if (wanted === listeningTo) {
        return;
    }
    listeningTo = wanted;
    close();
    failures = 0;
    if (wanted) {
        open();
    }
};

/** Listen from now on, whenever there is a server to listen to and the app is
 *  being looked at. Called once, at boot. */
export const followCatalogChanges = (): void => {
    AppState.addEventListener('change', update);
    subscribeAuthSession(update);
    subscribeNetworkState(update);
    update();
};
