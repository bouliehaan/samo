import {
    getServerConnectionKey,
    normalizeBaseUrl,
    type ServerAuthenticationResult,
} from '@samo/core/server';

import { fsGetItem, fsSetItem } from './fs-storage';
import { isLanServerUrl } from '../utils/auth-url';
import { safeParseJson } from '../utils/json';

/**
 * The addresses one server can be reached at.
 *
 * Kept OUT of the credential record on purpose. That record lives in
 * SecureStore behind a strict validator whose job is to refuse anything
 * malformed — a saved session that fails to parse logs the user out — and
 * these fields are neither secret nor worth risking a session over. They live
 * beside it, keyed the same way, and a missing profile simply means "one
 * address, the one you logged in with".
 */
export interface ServerEndpointProfile {
    /** LAN address. Fast and free when the device is on the same network. */
    localUrl?: string;
    /** Address that works from anywhere — a tunnel, a reverse proxy, a VPS. */
    remoteUrl?: string;
}

const KEY = 'samo.android.server-endpoints.v1';

type ProfileMap = Record<string, ServerEndpointProfile>;

const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null;

const readUrl = (value: unknown): string | undefined => {
    const url = typeof value === 'string' ? normalizeBaseUrl(value) : '';
    return url.length > 0 ? url : undefined;
};

const normalizeProfile = (value: unknown): ServerEndpointProfile | undefined => {
    if (!isRecord(value)) {
        return undefined;
    }
    const localUrl = readUrl(value.localUrl);
    const remoteUrl = readUrl(value.remoteUrl);
    return { ...(localUrl ? { localUrl } : {}), ...(remoteUrl ? { remoteUrl } : {}) };
};

// One in-memory copy, loaded once.
let cache: ProfileMap | null = null;
let loading: Promise<ProfileMap> | null = null;

const loadAll = async (): Promise<ProfileMap> => {
    if (cache) {
        return cache;
    }
    if (!loading) {
        loading = (async () => {
            const raw = await fsGetItem(KEY);
            const parsed = raw ? safeParseJson<unknown>(raw) : null;
            const next: ProfileMap = {};
            if (isRecord(parsed)) {
                for (const [key, value] of Object.entries(parsed)) {
                    const profile = normalizeProfile(value);
                    if (profile) {
                        next[key] = profile;
                    }
                }
            }
            cache = next;
            return next;
        })();
    }
    return loading;
};

const persist = async (map: ProfileMap): Promise<void> => {
    cache = map;
    await fsSetItem(KEY, JSON.stringify(map));
};

const slotFor = (url: string): keyof ServerEndpointProfile =>
    isLanServerUrl(url) ? 'localUrl' : 'remoteUrl';

export const getEndpointProfile = async (
    authentication: ServerAuthenticationResult,
): Promise<ServerEndpointProfile> => {
    const all = await loadAll();
    return (
        all[getServerConnectionKey(authentication)] ?? {
            [slotFor(authentication.url)]: normalizeBaseUrl(authentication.url),
        }
    );
};

export const updateEndpointProfile = async (
    authentication: ServerAuthenticationResult,
    patch: Partial<ServerEndpointProfile>,
): Promise<ServerEndpointProfile> => {
    const all = await loadAll();
    const key = getServerConnectionKey(authentication);
    const next = { ...(await getEndpointProfile(authentication)) };

    for (const [field, value] of Object.entries(patch) as Array<
        [keyof ServerEndpointProfile, string | undefined]
    >) {
        if (value === undefined || value.length === 0) {
            delete next[field];
        } else {
            // URLs are stored normalized so an accidental trailing slash can't
            // make the same address look like a different one.
            next[field] = normalizeBaseUrl(value);
        }
    }

    await persist({ ...all, [key]: next });
    return next;
};

export const forgetEndpointProfile = async (
    authentication: ServerAuthenticationResult,
): Promise<void> => {
    const all = await loadAll();
    const key = getServerConnectionKey(authentication);
    if (!(key in all)) {
        return;
    }
    const next = { ...all };
    delete next[key];
    await persist(next);
};

/** File the address somebody just signed in at. It works, and it is the newest
 *  thing they have said about where the server is, so it replaces what the slot
 *  held: a server that got a new address at home is found there again. */
export const rememberSignInAddress = (
    authentication: ServerAuthenticationResult,
): Promise<ServerEndpointProfile> =>
    updateEndpointProfile(authentication, { [slotFor(authentication.url)]: authentication.url });
