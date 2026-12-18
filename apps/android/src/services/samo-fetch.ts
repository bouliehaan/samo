import { adaptNativeFetch, getFetch, type SamoFetch } from '@samo/core/server';

/**
 * The phone's own fetch, with nothing added: no deadline and no retry. For the
 * two callers that bring their own (signing in, and looking for the server).
 *
 * Looked up on every call, because Expo replaces the global after startup.
 */
export const nativeFetch: SamoFetch = adaptNativeFetch((url, init) => fetch(url, init));

/**
 * How everything else talks to a samo server. Underneath, the phone waits for
 * an answer for ever, so a request that skips this can hang for good; lint
 * keeps the bare global out of the rest of the app.
 */
export const samoFetch: SamoFetch = getFetch(nativeFetch);
