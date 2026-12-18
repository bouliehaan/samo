import {
    authenticateServerConnection,
    isRetryableTransportError,
    type SamoFetch,
    type ServerAuthenticationInput,
    type ServerAuthenticationResult,
    withRequestTimeout,
} from '@samo/core/server';

import { describeError } from '../utils/error-message';
import { nativeFetch } from './samo-fetch';

export type AndroidAuthState =
    | { message: string; status: 'error' }
    | { message: string; status: 'loading' }
    | { result: ServerAuthenticationResult; status: 'connected' }
    | { status: 'idle' };

export type ServerAuthInput = ServerAuthenticationInput;

// Somebody is watching this spinner, so an attempt gets seconds rather than the
// usual half minute, and the first one to stall is tried again: a cold
// connection or a Wi-Fi wobble looks like "hangs once, works on the second tap".
const ATTEMPT_TIMEOUT_MS = 8_000;
const RETRY_DELAY_MS = 750;
const MAX_RETRIES = 2;

const attempt = withRequestTimeout(nativeFetch, ATTEMPT_TIMEOUT_MS);

/** An answer is an answer: only a request that got none is tried again. */
const retryingFetch =
    (onRetry: () => void): SamoFetch =>
    async (url, init) => {
        for (let retries = 0; ; retries += 1) {
            try {
                return await attempt(url, { ...init, timeoutMs: undefined });
            } catch (error) {
                const giveUp = init?.signal?.aborted || !isRetryableTransportError(error);
                if (giveUp || retries === MAX_RETRIES) {
                    throw error;
                }
                onRetry();
                await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS * (retries + 1)));
            }
        }
    };

export const authenticateServer = async (
    input: ServerAuthInput,
    onStatus?: (message: string) => void,
): Promise<AndroidAuthState> => {
    try {
        const result = await authenticateServerConnection({
            ...input,
            fetch: retryingFetch(() => onStatus?.('Server slow to respond — retrying…')),
        });
        return { result, status: 'connected' };
    } catch (error) {
        return { message: describeError(error, 'Connection failed'), status: 'error' };
    }
};
