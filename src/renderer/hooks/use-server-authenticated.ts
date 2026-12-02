import { ensureSamoStreamToken, ServerType } from '@samo/core/server';
import isElectron from 'is-electron';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router';

import { api } from '/@/renderer/api';
import { samoFetch } from '/@/renderer/api/samo/samo-fetch';
import { AppRoute } from '/@/renderer/router/routes';
import {
    getServerById,
    useAuthHydrated,
    useAuthStoreActions,
    useCurrentServerId,
} from '/@/renderer/store';
import { isAuthFailure } from '/@/shared/api/samo/samo-http-errors';
import { toast } from '/@/shared/components/toast/toast';
import { AuthState } from '/@/shared/types/types';
import { LogCategory, logFn } from '/@/shared/utils/logger';
import { logMsg } from '/@/shared/utils/logger-message';

const localSettings = isElectron() ? window.api.localSettings : null;

const samoBridge = isElectron() ? window.api.samo : null;

/**
 * Hand the bearer to the main process so `<img>` requests authenticate by
 * header. Artwork URLs then carry no `stream_token`, so the same cover keeps
 * the same URL across relaunches and stays in the HTTP cache.
 */
const registerSamoMediaCredential = (
    server: Pick<NonNullable<ReturnType<typeof getServerById>>, 'credential' | 'type' | 'url'>,
) => {
    if (server.type !== ServerType.SAMO || !server.credential || !samoBridge) {
        return;
    }

    samoBridge.registerMediaCredential({
        credential: server.credential,
        url: server.url,
    });
};

const prefetchSamoStreamToken = (
    server: Pick<NonNullable<ReturnType<typeof getServerById>>, 'credential' | 'type' | 'url'>,
) => {
    if (server.type !== ServerType.SAMO) {
        return;
    }

    registerSamoMediaCredential(server);

    void ensureSamoStreamToken(
        {
            credential: server.credential,
            type: ServerType.SAMO,
            url: server.url,
        },
        samoFetch,
    ).catch(() => undefined);
};

const MAX_NETWORK_RETRIES = 1;
const NETWORK_RETRY_DELAY_MS = 500;

const isNetworkError = (error: any): boolean => {
    const message =
        error.message && typeof error.message === 'string' ? (error.message as string) : null;
    const messageLower = message?.toLowerCase();

    if (
        messageLower?.includes('network') ||
        messageLower?.includes('timeout') ||
        messageLower?.includes('fetch')
    ) {
        return true;
    }

    return !navigator.onLine;
};

export const useServerAuthenticated = () => {
    const priorServerId = useRef<string | undefined>(undefined);
    const priorAuthSignature = useRef<string | undefined>(undefined);
    const authHydrated = useAuthHydrated();
    const serverId = useCurrentServerId();
    const [ready, setReady] = useState(AuthState.LOADING);
    const navigate = useNavigate();
    const navigateRef = useRef(navigate);

    const { clearActiveServer, updateServer } = useAuthStoreActions();

    useEffect(() => {
        navigateRef.current = navigate;
    }, [navigate]);

    const authenticateServer = useCallback(
        (serverWithAuth: NonNullable<ReturnType<typeof getServerById>>) => {
            // Retries recurse through this inner function rather than the hook's own value
            const attempt = async (retryAttempt: number): Promise<void> => {
                try {
                    setReady(AuthState.LOADING);

                    // Use userId if available, otherwise fall back to username.
                    const userId = serverWithAuth.userId || serverWithAuth.username;

                    if (!userId) {
                        throw new Error('No user ID or username available');
                    }

                    // First, try getUserInfo to check if current credentials are still valid
                    logFn.info(logMsg[LogCategory.SYSTEM].authenticatingServer, {
                        category: LogCategory.SYSTEM,
                        meta: {
                            method: 'getUserInfo',
                            serverId: serverWithAuth.id,
                            serverName: serverWithAuth.name,
                            serverType: serverWithAuth.type,
                        },
                    });

                    try {
                        const userInfo = await api.controller.getUserInfo({
                            apiClientProps: {
                                serverId: serverWithAuth.id,
                            },
                            query: {
                                id: userId,
                                username: serverWithAuth.username,
                            },
                        });

                        if (!userInfo) {
                            throw new Error('Failed to get user info');
                        }

                        // Update server with user info (in case isAdmin changed)
                        updateServer(serverWithAuth.id, {
                            isAdmin: userInfo.isAdmin,
                        });

                        prefetchSamoStreamToken(serverWithAuth);

                        logFn.info(logMsg[LogCategory.SYSTEM].serverAuthenticationSuccess, {
                            category: LogCategory.SYSTEM,
                            meta: {
                                isAdmin: userInfo.isAdmin,
                                method: 'getUserInfo',
                                serverId: serverWithAuth.id,
                                serverName: serverWithAuth.name,
                                serverType: serverWithAuth.type,
                                userId: userInfo.id,
                            },
                        });

                        setReady(AuthState.VALID);
                        return;
                    } catch (getUserInfoError: any) {
                        // Is this a dead session (recover by re-authenticating) or an
                        // unreachable server (must keep the session)? `isAuthFailure`
                        // reads a structured status first and falls back to parsing a
                        // trailing "(401)" out of the message — which is all that
                        // survives from call sites that still throw bare Errors across
                        // IPC. This check used to only match the words "forbidden"/
                        // "unauthorized", so a real 401 from the IPC path never matched
                        // and the saved-password re-auth below was unreachable.
                        const isForbiddenError = isAuthFailure(getUserInfoError);

                        // Only reauthenticate if it's a forbidden error AND password is saved
                        if (isForbiddenError && serverWithAuth.savePassword && localSettings) {
                            const password = await localSettings.passwordGet(serverWithAuth.id);

                            if (password) {
                                logFn.info(logMsg[LogCategory.SYSTEM].authenticatingServer, {
                                    category: LogCategory.SYSTEM,
                                    meta: {
                                        method: 'authenticate',
                                        reason: 'getUserInfo failed with forbidden error',
                                        serverId: serverWithAuth.id,
                                        serverName: serverWithAuth.name,
                                        serverType: serverWithAuth.type,
                                        url: serverWithAuth.url,
                                    },
                                });

                                // Authenticate using the API controller
                                const authData = await api.controller.authenticate(
                                    serverWithAuth.url,
                                    {
                                        legacy: false,
                                        password,
                                        username: serverWithAuth.username,
                                    },
                                );

                                if (!authData) {
                                    throw new Error('Authentication failed: No data returned');
                                }

                                // Update server with new credentials
                                const updatedServer = {
                                    credential: authData.credential,
                                    isAdmin: authData.isAdmin,
                                    userId: authData.userId,
                                    username: authData.username,
                                };

                                updateServer(serverWithAuth.id, updatedServer);

                                prefetchSamoStreamToken({
                                    ...serverWithAuth,
                                    ...updatedServer,
                                });

                                logFn.info(logMsg[LogCategory.SYSTEM].serverAuthenticationSuccess, {
                                    category: LogCategory.SYSTEM,
                                    meta: {
                                        isAdmin: authData.isAdmin,
                                        method: 'authenticate',
                                        serverId: serverWithAuth.id,
                                        serverName: serverWithAuth.name,
                                        serverType: serverWithAuth.type,
                                        userId: authData.userId,
                                        username: authData.username,
                                    },
                                });

                                setReady(AuthState.VALID);
                                return;
                            }
                        }

                        // If not a forbidden error, or no password saved, rethrow the error
                        throw getUserInfoError;
                    }
                } catch (error) {
                    const errorMessage = (error as Error).message || 'Authentication failed';
                    const isNetwork = isNetworkError(error);

                    // If it's a network error and we haven't exhausted retries, retry
                    if (isNetwork && retryAttempt < MAX_NETWORK_RETRIES) {
                        const nextRetry = retryAttempt + 1;

                        logFn.warn(logMsg[LogCategory.SYSTEM].serverAuthenticationFailed, {
                            category: LogCategory.SYSTEM,
                            meta: {
                                action: 'network_error_retry',
                                attempt: nextRetry,
                                error: errorMessage,
                                maxRetries: MAX_NETWORK_RETRIES,
                                retryDelayMs: NETWORK_RETRY_DELAY_MS,
                                serverId: serverWithAuth.id,
                                serverName: serverWithAuth.name,
                                serverType: serverWithAuth.type,
                            },
                        });

                        // Wait before retrying
                        await new Promise((resolve) => setTimeout(resolve, NETWORK_RETRY_DELAY_MS));

                        // Retry authentication
                        return attempt(nextRetry);
                    }

                    // If network error and retries exhausted, redirect to no-network page
                    if (isNetwork && retryAttempt >= MAX_NETWORK_RETRIES) {
                        logFn.error(logMsg[LogCategory.SYSTEM].serverAuthenticationFailed, {
                            category: LogCategory.SYSTEM,
                            meta: {
                                action: 'network_error_max_retries_exceeded',
                                attempts: retryAttempt + 1,
                                error: errorMessage,
                                serverId: serverWithAuth.id,
                                serverName: serverWithAuth.name,
                                serverType: serverWithAuth.type,
                            },
                        });

                        // Don't clear credentials on network failure - preserve them for when network returns
                        setReady(AuthState.INVALID);
                        navigateRef.current(AppRoute.NO_NETWORK, { replace: true });
                        return;
                    }

                    // For non-network errors, handle normally
                    logFn.error(logMsg[LogCategory.SYSTEM].serverAuthenticationFailed, {
                        category: LogCategory.SYSTEM,
                        meta: {
                            error: errorMessage,
                            serverId: serverWithAuth.id,
                            serverName: serverWithAuth.name,
                            serverType: serverWithAuth.type,
                        },
                    });

                    // For samo, keep the saved server usable even if validation fails transiently.
                    if (serverWithAuth.type === ServerType.SAMO && serverWithAuth.credential) {
                        logFn.warn(logMsg[LogCategory.SYSTEM].serverAuthenticationFailed, {
                            category: LogCategory.SYSTEM,
                            meta: {
                                action: 'samo_validation_fallback',
                                error: errorMessage,
                                serverId: serverWithAuth.id,
                                serverName: serverWithAuth.name,
                                serverType: serverWithAuth.type,
                            },
                        });
                        setReady(AuthState.VALID);
                        return;
                    }

                    // Clear server credentials and saved password on failure
                    if (serverWithAuth.savePassword && localSettings) {
                        localSettings.passwordRemove(serverWithAuth.id);
                    }

                    toast.error({
                        message: errorMessage,
                    });

                    clearActiveServer(serverWithAuth.id);
                    setReady(AuthState.INVALID);
                }
            };

            return attempt(0);
        },
        [updateServer, clearActiveServer],
    );

    useEffect(() => {
        if (!authHydrated) {
            setReady(AuthState.LOADING);
            return;
        }

        if (!serverId) {
            logFn.debug(logMsg[LogCategory.SYSTEM].serverAuthenticationInvalid, {
                category: LogCategory.SYSTEM,
                meta: {
                    reason: 'No server selected',
                },
            });
            setReady(AuthState.INVALID);
            return;
        }

        const serverWithAuth = getServerById(serverId);
        const authSignature = serverWithAuth
            ? [
                  serverWithAuth.id,
                  serverWithAuth.credential,
                  serverWithAuth.userId,
                  serverWithAuth.username,
                  serverWithAuth.url,
              ].join(':')
            : undefined;

        // Before anything can request artwork — the main process must already
        // know how to authenticate a token-free image URL by the time the first
        // one is rendered, or it 401s and an <img> has no retry.
        if (serverWithAuth) {
            registerSamoMediaCredential(serverWithAuth);
        }

        if (priorServerId.current !== serverId || priorAuthSignature.current !== authSignature) {
            priorServerId.current = serverId;
            priorAuthSignature.current = authSignature;

            if (!serverWithAuth) {
                logFn.error(logMsg[LogCategory.SYSTEM].serverAuthenticationError, {
                    category: LogCategory.SYSTEM,
                    meta: {
                        reason: 'Server not found in store',
                        serverId,
                    },
                });
                setReady(AuthState.INVALID);
                return;
            }

            setReady(AuthState.LOADING);
            authenticateServer(serverWithAuth).catch((error) =>
                logFn.error(String(error), { category: LogCategory.GENERAL }),
            );
        }
    }, [authHydrated, authenticateServer, serverId]);

    return ready;
};
