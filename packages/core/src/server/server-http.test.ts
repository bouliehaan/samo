import { describe, expect, it, vi } from 'vitest';

import {
    getFetch,
    isRetryableTransportError,
    normalizeBaseUrl,
    requestJson,
    type SamoFetch,
    SamoHttpError,
    withRequestTimeout,
} from './server-http';

describe('normalizeBaseUrl', () => {
    it('trims whitespace and trailing slashes', () => {
        expect(normalizeBaseUrl('  https://music.example.com///  ')).toBe(
            'https://music.example.com',
        );
    });

    it('preserves a single path without trailing slash', () => {
        expect(normalizeBaseUrl('http://localhost:4533/library')).toBe(
            'http://localhost:4533/library',
        );
    });

    it('treats missing values as empty', () => {
        expect(normalizeBaseUrl(undefined)).toBe('');
        expect(normalizeBaseUrl(null)).toBe('');
    });
});

describe('getFetch', () => {
    it('wraps the resolved fetcher with a timeout layer', () => {
        const fetcher = vi.fn().mockResolvedValue({
            json: async () => ({}),
            ok: true,
            status: 200,
        });

        const wrapped = getFetch(fetcher);

        expect(wrapped).not.toBe(fetcher);
    });

    it('retries a GET once after a transient transport failure', async () => {
        const okResponse = { json: async () => ({}), ok: true, status: 200 };
        const fetcher = vi
            .fn()
            .mockRejectedValueOnce(new TypeError('Network request failed'))
            .mockResolvedValueOnce(okResponse);

        const wrapped = getFetch(fetcher);
        const result = await wrapped('https://samo.test/api/v1/podcasts');

        expect(result).toMatchObject({ ok: true, status: 200 });
        expect(fetcher).toHaveBeenCalledTimes(2);
    });

    // expo/fetch, Android's global fetch since Expo SDK 57, reports a dead
    // connection as a plain Error rather than a TypeError.
    it('retries after expo/fetch reports a connection that failed', async () => {
        const okResponse = { json: async () => ({}), ok: true, status: 200 };
        const fetcher = vi
            .fn()
            .mockRejectedValueOnce(
                new Error(
                    'fetch failed: java.net.ConnectException: Failed to connect to /10.0.2.2:6970',
                ),
            )
            .mockResolvedValueOnce(okResponse);

        const result = await getFetch(fetcher)('https://samo.test/api/v1/podcasts');

        expect(result).toMatchObject({ ok: true, status: 200 });
        expect(fetcher).toHaveBeenCalledTimes(2);
    });

    it('gives up after the retry also fails', async () => {
        const fetcher = vi.fn().mockRejectedValue(new TypeError('Network request failed'));

        const wrapped = getFetch(fetcher);

        await expect(wrapped('https://samo.test/api/v1/podcasts')).rejects.toThrow(
            'Network request failed',
        );
        expect(fetcher).toHaveBeenCalledTimes(2);
    });

    it('never retries a mutation', async () => {
        const fetcher = vi.fn().mockRejectedValue(new TypeError('Network request failed'));

        const wrapped = getFetch(fetcher);

        await expect(
            wrapped('https://samo.test/api/v1/auth/login', { method: 'POST' }),
        ).rejects.toThrow('Network request failed');
        expect(fetcher).toHaveBeenCalledTimes(1);
    });

    it('never retries when the caller already supplies an AbortSignal', async () => {
        const fetcher = vi.fn().mockRejectedValue(new TypeError('Network request failed'));
        const controller = new AbortController();

        const wrapped = getFetch(fetcher);

        await expect(
            wrapped('https://samo.test/api/v1/podcasts', { signal: controller.signal }),
        ).rejects.toThrow('Network request failed');
        expect(fetcher).toHaveBeenCalledTimes(1);
    });

    it('does not retry a real HTTP error response (only transport failures)', async () => {
        const errorResponse = { json: async () => ({}), ok: false, status: 500 };
        const fetcher = vi.fn().mockResolvedValue(errorResponse);

        const wrapped = getFetch(fetcher);
        const result = await wrapped('https://samo.test/api/v1/podcasts');

        expect(result).toMatchObject({ ok: false, status: 500 });
        expect(fetcher).toHaveBeenCalledTimes(1);
    });

    // A call that says how long it needs gets that long, not the default —
    // and the number rides through to the transport, so a transport that
    // proxies the call to another timeout layer (the desktop's main process)
    // can honour the same deadline rather than cutting it off underneath.
    it('lets a request carry its own deadline past the default', async () => {
        vi.useFakeTimers();
        try {
            const fetcher = vi.fn(
                (_url: string, init?: { signal?: AbortSignal; timeoutMs?: number }) =>
                    new Promise<{ json: () => Promise<unknown>; ok: boolean; status: number }>(
                        (resolve, reject) => {
                            init?.signal?.addEventListener('abort', () => {
                                const error = new Error('aborted');
                                error.name = 'AbortError';
                                reject(error);
                            });
                            setTimeout(
                                () => resolve({ json: async () => ({}), ok: true, status: 200 }),
                                40_000,
                            );
                        },
                    ),
            );

            const wrapped = getFetch(fetcher);
            const result = wrapped('https://samo.test/api/v1/explo/keep', {
                method: 'POST',
                timeoutMs: 60_000,
            });
            // Nothing observes a rejection before the answer lands, so a
            // stray one would surface as an unhandled rejection.
            const settled = result.then(
                () => 'answered' as const,
                (error: Error) => error.message,
            );

            await vi.advanceTimersByTimeAsync(35_000);
            expect(fetcher).toHaveBeenCalledTimes(1);
            expect(fetcher.mock.calls[0][1]?.timeoutMs).toBe(60_000);

            await vi.advanceTimersByTimeAsync(10_000);
            expect(await settled).toBe('answered');
        } finally {
            vi.useRealTimers();
        }
    });

    it('still cuts an ordinary request off at the default', async () => {
        vi.useFakeTimers();
        try {
            const fetcher = vi.fn(
                (_url: string, init?: { signal?: AbortSignal }) =>
                    new Promise<never>((_resolve, reject) => {
                        init?.signal?.addEventListener('abort', () => {
                            const error = new Error('aborted');
                            error.name = 'AbortError';
                            reject(error);
                        });
                    }),
            );

            const wrapped = getFetch(fetcher);
            const settled = wrapped('https://samo.test/api/v1/podcasts', { method: 'POST' }).then(
                () => 'answered' as const,
                (error: Error) => error.message,
            );

            await vi.advanceTimersByTimeAsync(30_000);
            expect(await settled).toBe('Request timed out after 30000ms');
        } finally {
            vi.useRealTimers();
        }
    });

    // expo/fetch rejects an aborted request with a plain Error, not an
    // AbortError; the deadline is still a deadline.
    it('names its own deadline whatever the fetch calls the abort', async () => {
        vi.useFakeTimers();
        try {
            const fetcher = vi.fn(
                (_url: string, init?: { signal?: AbortSignal }) =>
                    new Promise<never>((_resolve, reject) => {
                        init?.signal?.addEventListener('abort', () =>
                            reject(new Error('fetch failed: Fetch request has been canceled')),
                        );
                    }),
            );

            const settled = getFetch(fetcher)('https://samo.test/api/v1/podcasts', {
                method: 'POST',
            }).then(
                () => 'answered' as const,
                (error: Error) => error.message,
            );

            await vi.advanceTimersByTimeAsync(30_000);
            expect(await settled).toBe('Request timed out after 30000ms');
        } finally {
            vi.useRealTimers();
        }
    });
});

describe('withRequestTimeout', () => {
    const outcome = (request: Promise<unknown>) =>
        request.then(
            () => 'answered',
            (error: Error) => error.message,
        );

    // The connection died after the headers: expo/fetch had already resolved,
    // the deadline had been cleared, and the read waited for ever.
    it('ends a body that stops arriving', async () => {
        vi.useFakeTimers();
        try {
            let signal: AbortSignal | undefined;
            const fetcher: SamoFetch = async (_url, init) => {
                signal = init?.signal;
                return {
                    json: async () => ({}),
                    ok: true,
                    status: 200,
                    text: () => new Promise<string>(() => {}),
                };
            };
            const response = await withRequestTimeout(fetcher, 30_000)('https://samo.test/x');
            const read = outcome(response.text!());
            await vi.advanceTimersByTimeAsync(59_000);
            expect(signal?.aborted).toBe(false);
            await vi.advanceTimersByTimeAsync(1_000);
            expect(await read).toBe('Request timed out after 60000ms');
            expect(signal?.aborted).toBe(true);
        } finally {
            vi.useRealTimers();
        }
    });

    it('keeps its deadline when the caller has a signal of its own', async () => {
        vi.useFakeTimers();
        try {
            const fetcher: SamoFetch = () => new Promise(() => {});
            const request = outcome(
                withRequestTimeout(fetcher, 5_000)('https://samo.test/x', {
                    signal: new AbortController().signal,
                }),
            );
            await vi.advanceTimersByTimeAsync(5_000);
            expect(await request).toBe('Request timed out after 5000ms');
        } finally {
            vi.useRealTimers();
        }
    });

    it("passes the caller's abort on, in the answer and in the body", async () => {
        const seen: (AbortSignal | undefined)[] = [];
        const fetcher: SamoFetch = async (_url, init) => {
            seen.push(init?.signal);
            return {
                json: async () => ({}),
                ok: true,
                status: 200,
                // expo/fetch answers an aborted read with what it had.
                text: async () => '{"items":[',
            };
        };
        const caller = new AbortController();
        const response = await withRequestTimeout(fetcher)('https://samo.test/x', {
            signal: caller.signal,
        });
        expect(seen[0]?.aborted).toBe(false);
        caller.abort();
        expect(seen[0]?.aborted).toBe(true);
        await expect(response.text!()).rejects.toThrow('Request aborted');

        await withRequestTimeout(fetcher)('https://samo.test/x', { signal: caller.signal });
        expect(seen[1]?.aborted).toBe(true);
    });
});

describe('getFetch, given its own result', () => {
    it('does not retry or stamp a request twice over', async () => {
        const fetcher = vi.fn().mockRejectedValue(new TypeError('Network request failed'));
        const wrapped = getFetch(fetcher);
        expect(getFetch(wrapped)).toBe(wrapped);
        await expect(getFetch(wrapped, 1_000)('https://samo.test/x')).rejects.toThrow();
        expect(fetcher).toHaveBeenCalledTimes(2);
    });

    it('takes a deadline of its own over the one it was made with', async () => {
        vi.useFakeTimers();
        try {
            const never = getFetch(() => new Promise(() => {}));
            const request = getFetch(never, 2_000)('https://samo.test/x', { method: 'POST' }).catch(
                (error: Error) => error.message,
            );
            await vi.advanceTimersByTimeAsync(2_000);
            expect(await request).toBe('Request timed out after 2000ms');
        } finally {
            vi.useRealTimers();
        }
    });
});

describe('requestJson', () => {
    const answering = (...bodies: string[]) => {
        const fetcher = vi.fn();
        for (const body of bodies) {
            fetcher.mockResolvedValueOnce({
                json: async () => JSON.parse(body),
                ok: true,
                status: 200,
                text: async () => body,
            });
        }
        return fetcher;
    };

    it('asks again for an answer that was cut short', async () => {
        const fetcher = answering('{"items":[1,', '{"items":[1,2]}');
        await expect(requestJson(fetcher, 'https://samo.test/x')).resolves.toEqual({
            items: [1, 2],
        });
        expect(fetcher).toHaveBeenCalledTimes(2);
    });

    it('never sends a change twice', async () => {
        const fetcher = answering('{"id":', '{"id":1}');
        await expect(
            requestJson(fetcher, 'https://samo.test/x', { method: 'POST' }),
        ).rejects.toThrow('Invalid JSON response from https://samo.test/x');
        expect(fetcher).toHaveBeenCalledTimes(1);
    });

    it('gives a request a deadline even when its caller passed a bare fetch', async () => {
        vi.useFakeTimers();
        try {
            const request = requestJson(() => new Promise(() => {}), 'https://samo.test/x', {
                method: 'POST',
            }).catch((error: Error) => error.message);
            await vi.advanceTimersByTimeAsync(30_000);
            expect(await request).toBe('Request timed out after 30000ms');
        } finally {
            vi.useRealTimers();
        }
    });

    it('reads an empty answer as success', async () => {
        await expect(requestJson(answering(''), 'https://samo.test/x')).resolves.toBeUndefined();
    });
});

describe('isRetryableTransportError', () => {
    it('recognises a dead connection from every fetch in use, and nothing else', () => {
        expect(isRetryableTransportError(new TypeError('Network request failed'))).toBe(true);
        expect(
            isRetryableTransportError(
                new Error('fetch failed: java.net.UnknownHostException: samo.local'),
            ),
        ).toBe(true);
        expect(isRetryableTransportError(new Error('Request timed out after 10000ms'))).toBe(true);
        expect(isRetryableTransportError(new SamoHttpError(503, 'Request failed (503)'))).toBe(
            false,
        );
        expect(isRetryableTransportError(new Error('Invalid JSON response from x'))).toBe(false);
        expect(isRetryableTransportError('fetch failed')).toBe(false);
    });
});
