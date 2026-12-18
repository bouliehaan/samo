import {
    checkServerConnectionHealth,
    getFetch,
    getServerConnectionKey,
    type ServerAuthenticationResult,
    type ServerConnectionHealthResult,
    ServerConnectionHealthStatus,
} from '@samo/core/server';

import { nativeFetch } from './samo-fetch';

export type AndroidServerHealthStatus =
    | ServerConnectionHealthResult
    | { message: string; status: 'checking' };

export type AndroidServerHealthMap = Record<string, AndroidServerHealthStatus>;

// Nobody is looking at a spinner while this runs, so a slow tunnel gets its time.
const checkFetch = getFetch(nativeFetch, 15_000);

export const checkAndroidServerConnection = (
    authentication: ServerAuthenticationResult,
): Promise<ServerConnectionHealthResult> =>
    checkServerConnectionHealth({ authentication, fetch: checkFetch });

export const createCheckingServerHealthMap = (
    authentication: ServerAuthenticationResult,
): AndroidServerHealthMap => ({
    [getServerConnectionKey(authentication)]: {
        message: 'Checking saved session',
        status: 'checking',
    },
});

export const createConnectedServerHealthStatus = (
    authentication: ServerAuthenticationResult,
): ServerConnectionHealthResult => ({
    authentication,
    checkedAt: Date.now(),
    message: authentication.details,
    ok: true,
    status: ServerConnectionHealthStatus.HEALTHY,
});
