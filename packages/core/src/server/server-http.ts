import { getSamoClientId, SAMO_CLIENT_HEADER } from './server-client-id';

export type SamoFetch = (url: string, init?: SamoFetchInit) => Promise<SamoFetchResponse>;

export type SamoFetchInit = {
    body?: string;
    headers?: Record<string, string>;
    method?: string;
    signal?: AbortSignal;
    /**
     * This request's own deadline, replacing DEFAULT_SAMO_REQUEST_TIMEOUT_MS.
     *
     * For the few calls that are known to take longer than an ordinary read —
     * a keep copies files and waits on the scanner — and whose caller can say
     * how long from what the server does. Rides through to the transport
     * rather than being consumed here, so a transport that proxies the call
     * (the desktop hands every samo request to its main process, which runs a
     * timeout layer of its own) can honour the same number instead of cutting
     * the request off at the default underneath.
     */
    timeoutMs?: number;
};

/** Default per-request timeout for samo REST calls. */
export const DEFAULT_SAMO_REQUEST_TIMEOUT_MS = 30_000;

/**
 * An HTTP error response, carrying the status so callers can CLASSIFY it.
 *
 * `requestJson` used to throw a plain Error whose only record of the status was
 * the text "Request failed (401)". That left every caller with two bad options:
 * treat all failures alike, or match on a message. Both were live bugs —
 * `ensureSamoStreamToken` retried a 401 exactly as if it were a dropped
 * connection, hammering the mint endpoint on a session that could not possibly
 * succeed, and nothing anywhere could tell "your credentials are gone" from
 * "the Wi-Fi blipped".
 *
 * The message is byte-identical to what it replaced, so anything that only
 * surfaces `error.message` is unaffected.
 */
export class SamoHttpError extends Error {
    readonly status: number;

    constructor(status: number, message: string) {
        super(message);
        this.name = 'SamoHttpError';
        this.status = status;
    }
}

/** True for a status that says the CREDENTIALS are the problem, so retrying the
 *  same request cannot help. Kept next to the error it classifies so the two
 *  can never drift apart. */
export const isSamoAuthFailure = (error: unknown): boolean =>
    error instanceof SamoHttpError && (error.status === 401 || error.status === 403);

export interface SamoFetchResponse {
    arrayBuffer?: () => Promise<ArrayBuffer>;
    headers?: { get: (name: string) => null | string };
    json: () => Promise<unknown>;
    ok: boolean;
    status: number;
    text?: () => Promise<string>;
}

export const adaptNativeFetch = (
    fetchFn: (url: string, init?: RequestInit) => Promise<Response>,
): SamoFetch => {
    return async (url, init) => {
        const response = await fetchFn(url, init as RequestInit | undefined);

        return {
            arrayBuffer: () => response.arrayBuffer(),
            headers: { get: (name) => response.headers.get(name) },
            json: () => response.json(),
            ok: response.ok,
            status: response.status,
            text: () => response.text(),
        };
    };
};

/**
 * The least a body gets to arrive in, once the headers have. The server has
 * answered by then, and a long list over a slow link can take longer than the
 * answer did. What this catches is a connection that died halfway: without it
 * the read never ended, and nothing waiting on it ever did either.
 */
const MIN_BODY_DEADLINE_MS = 60_000;

const withinDeadline = <T>(
    run: () => Promise<T>,
    deadlineMs: number,
    onExpired: () => void,
): Promise<T> =>
    new Promise<T>((resolve, reject) => {
        const timeoutId = setTimeout(() => {
            // Said here rather than left to the fetch to report. Each words an
            // abort its own way (browsers throw an AbortError, expo/fetch a
            // plain Error), and expo/fetch can answer an aborted read with
            // whatever half of the body it had.
            reject(new Error(`Request timed out after ${deadlineMs}ms`));
            onExpired();
        }, deadlineMs);
        run()
            .then(resolve, reject)
            .finally(() => clearTimeout(timeoutId));
    });

/**
 * Give every request an end: a deadline for the answer, and one for the body
 * that follows it. A caller's own AbortSignal still aborts the request; it does
 * not replace the deadlines, because a screen that can cancel its load still
 * needs the load to end when nobody does.
 */
export const withRequestTimeout = (
    fetcher: SamoFetch,
    timeoutMs = DEFAULT_SAMO_REQUEST_TIMEOUT_MS,
): SamoFetch => {
    return async (url, init) => {
        const deadlineMs = init?.timeoutMs ?? timeoutMs;
        const bodyDeadlineMs = Math.max(deadlineMs, MIN_BODY_DEADLINE_MS);
        const callerSignal = init?.signal;
        const controller = new AbortController();
        const abort = () => controller.abort();
        const unlink = () => callerSignal?.removeEventListener('abort', abort);
        if (callerSignal?.aborted) {
            abort();
        } else {
            callerSignal?.addEventListener('abort', abort);
        }

        const response = await withinDeadline(
            () => fetcher(url, { ...init, signal: controller.signal }),
            deadlineMs,
            abort,
        ).catch((error: unknown) => {
            unlink();
            throw error;
        });

        const reading =
            <T>(read: () => Promise<T>) =>
            async (): Promise<T> => {
                try {
                    const body = await withinDeadline(read, bodyDeadlineMs, abort);
                    if (controller.signal.aborted) {
                        throw new Error('Request aborted');
                    }
                    return body;
                } finally {
                    unlink();
                }
            };

        return {
            ...(response.arrayBuffer
                ? { arrayBuffer: reading(() => response.arrayBuffer!()) }
                : {}),
            ...(response.text ? { text: reading(() => response.text!()) } : {}),
            headers: response.headers,
            json: reading(() => response.json()),
            ok: response.ok,
            status: response.status,
        };
    };
};

/** One retry, 500ms backoff — matches docs/PERFORMANCE_AND_NETWORK.md's P0. */
const RETRY_DELAY_MS = 500;

/**
 * True for a request that got no HTTP answer at all — the connection failed
 * (DNS, refused, dropped mid-request) or withRequestTimeout's deadline passed —
 * so sending it again may well work. Neither means the request was invalid.
 *
 * Every fetch reports a dead connection differently. Browsers and React
 * Native's own polyfill throw a TypeError. expo/fetch, which Expo installs as
 * the global fetch from SDK 57 on, throws its FetchError: a plain Error whose
 * message always begins "fetch failed". Recognising only the TypeError meant
 * that on Android nothing had been retried since that upgrade.
 *
 * expo/fetch reports an abort the same way, so a caller holding an AbortSignal
 * must ask the signal before retrying; the error cannot say.
 */
export const isRetryableTransportError = (error: unknown): boolean => {
    if (!(error instanceof Error)) {
        return false;
    }
    return (
        error.name === 'TypeError' ||
        error.message.startsWith('fetch failed') ||
        error.message.startsWith('Request timed out')
    );
};

/**
 * True when the server itself never answered: nothing did, or what did was a
 * proxy or tunnel with no server behind it (502 to 504 from any of them, 520 to
 * 530 from Cloudflare).
 */
export const isServerUnreachableError = (error: unknown): boolean =>
    isRetryableTransportError(error) ||
    (error instanceof SamoHttpError &&
        ((error.status >= 502 && error.status <= 504) ||
            (error.status >= 520 && error.status <= 530)));

/**
 * Retry a single idempotent GET once, with a short backoff, on a transient
 * transport failure (timeout / dropped connection) — never on an HTTP error
 * response (that's a real answer, not a transport problem) and never on a
 * mutation. On a LAN a dropped request almost never happens; over a real
 * internet connection (e.g. through a Cloudflare Tunnel) a single blip is
 * common enough that surfacing it as a hard failure — turning "podcast feed
 * didn't load" into "reload the app" — is worse than the cost of one retry.
 *
 * Steps aside entirely when the caller already supplies an AbortSignal:
 * that caller (e.g. the interactive auth fetcher, or a screen's own
 * request-cancellation token) is already managing its own retry/cancel
 * story, and doubling up would fight it.
 */
const withIdempotentRetry = (fetcher: SamoFetch): SamoFetch => {
    return async (url, init) => {
        const method = (init?.method ?? 'GET').toUpperCase();
        if (method !== 'GET' || init?.signal) {
            return fetcher(url, init);
        }

        try {
            return await fetcher(url, init);
        } catch (error) {
            if (!isRetryableTransportError(error)) {
                throw error;
            }
            await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
            return fetcher(url, init);
        }
    };
};

/**
 * Stamp this client's id on every request.
 *
 * The server echoes it back on the catalog-change events a request causes, so
 * the client that made the change can ignore its own notification — it applied
 * that change locally already. Done here rather than at each call site because
 * "every request" is the point: an unstamped write is one the origin cannot
 * recognise, and it then refetches (or on the phone, re-syncs) for something
 * already on screen.
 *
 * A caller's own headers win, so nothing that sets the header explicitly is
 * overridden.
 */
const withClientId = (fetcher: SamoFetch): SamoFetch => {
    return async (url, init) => {
        return fetcher(url, {
            ...init,
            headers: { [SAMO_CLIENT_HEADER]: getSamoClientId(), ...(init?.headers ?? {}) },
        });
    };
};

/** What each `getFetch` result was made from, so it is never wrapped twice. */
const rawFetchers = new WeakMap<SamoFetch, SamoFetch>();

/**
 * The fetch every samo request goes through: this client's id, one retry for a
 * read that got no answer, and a deadline.
 *
 * Wrapping what this returned gives it back unchanged (or, with a `timeoutMs`
 * of its own, the same fetch with that deadline instead), so a helper can ask
 * for it without knowing whether its caller already did.
 */
export const getFetch = (fetcher?: SamoFetch, timeoutMs?: number): SamoFetch => {
    const raw = fetcher && rawFetchers.get(fetcher);
    if (fetcher && raw && timeoutMs === undefined) {
        return fetcher;
    }

    const globalFetch = (globalThis as { fetch?: SamoFetch }).fetch;
    const resolvedFetch = raw ?? fetcher ?? globalFetch?.bind(globalThis);

    if (!resolvedFetch) {
        throw new Error('Fetch is not available');
    }

    const wrapped = withClientId(withIdempotentRetry(withRequestTimeout(resolvedFetch, timeoutMs)));
    rawFetchers.set(wrapped, resolvedFetch);
    return wrapped;
};

export const normalizeBaseUrl = (url: string | null | undefined) =>
    (typeof url === 'string' ? url : '').trim().replace(/\/+$/, '');

/** An answer that said it succeeded and then was not the JSON it promised. */
class UnreadableBodyError extends Error {}

const readJson = async <T>(response: SamoFetchResponse, url: string): Promise<T> => {
    if (!response.text) {
        try {
            return (await response.json()) as T;
        } catch {
            throw new UnreadableBodyError(`Invalid JSON response from ${url}`);
        }
    }

    const text = await response.text();
    if (!text.trim()) {
        return undefined as T;
    }
    try {
        return JSON.parse(text) as T;
    } catch {
        throw new UnreadableBodyError(`Invalid JSON response from ${url}`);
    }
};

const requestJsonOnce = async <T>(
    fetcher: SamoFetch,
    url: string,
    init?: SamoFetchInit,
): Promise<T> => {
    const response = await fetcher(url, init);

    if (!response.ok) {
        const bodyText = response.text ? await response.text() : '';
        const detail = bodyText.trim().slice(0, 200);
        throw new SamoHttpError(
            response.status,
            detail
                ? `Request failed (${response.status}): ${detail}`
                : `Request failed (${response.status})`,
        );
    }

    // 204s and other empty bodies are success, not JSON — DELETE endpoints
    // (e.g. playlist delete) answer 204 No Content, and parsing "" used to
    // throw here, so the client reported a failure for a delete that had
    // already succeeded server-side.
    if (response.status === 204) {
        return undefined as T;
    }
    return readJson<T>(response, url);
};

/**
 * One samo request, answered with its JSON.
 *
 * A read whose body does not parse is asked for once more: expo/fetch hands
 * over a body cut short by a dropped connection as if it were whole, so that is
 * what a connection lost halfway through an answer looks like from here.
 */
export const requestJson = async <T>(
    fetcher: SamoFetch,
    url: string,
    init?: SamoFetchInit,
): Promise<T> => {
    const request = getFetch(fetcher);
    try {
        return await requestJsonOnce<T>(request, url, init);
    } catch (error) {
        const isRead = (init?.method ?? 'GET').toUpperCase() === 'GET';
        if (!(error instanceof UnreadableBodyError) || !isRead || init?.signal?.aborted) {
            throw error;
        }
        return requestJsonOnce<T>(request, url, init);
    }
};
