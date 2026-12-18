import { type ServerAuthenticationResult } from './server-auth';
import { formatServerCapabilities } from './server-capabilities';
import {
    getFetch,
    isServerUnreachableError,
    normalizeBaseUrl,
    requestJson,
    type SamoFetch,
    SamoHttpError,
} from './server-http';
import { getSamoBearerToken, getSamoCapabilities, getSamoSetupStatus } from './server-samo';

export enum ServerConnectionHealthStatus {
    ERROR = 'error',
    HEALTHY = 'healthy',
    UNAUTHORIZED = 'unauthorized',
    UNREACHABLE = 'unreachable',
    UNSUPPORTED = 'unsupported',
}

export interface ServerConnectionHealthInput {
    authentication: ServerAuthenticationResult;
    fetch?: SamoFetch;
    now?: () => number;
}

export interface ServerConnectionHealthResult {
    authentication: ServerAuthenticationResult;
    checkedAt: number;
    message: string;
    ok: boolean;
    status: ServerConnectionHealthStatus;
}

/**
 * What a failed check says about the session.
 *
 * Only the server's own 401 ends one: the app signs out on it. Anything else
 * that refuses (a firewall's 403, a captive portal) is in the way of the server
 * rather than speaking for it.
 */
const getFailureStatus = (error: unknown): ServerConnectionHealthStatus => {
    if (error instanceof SamoHttpError && error.status === 401) {
        return ServerConnectionHealthStatus.UNAUTHORIZED;
    }
    return isServerUnreachableError(error)
        ? ServerConnectionHealthStatus.UNREACHABLE
        : ServerConnectionHealthStatus.ERROR;
};

const getErrorMessage = (error: unknown) =>
    error instanceof Error ? error.message : 'Server health check failed';

const checkSamoHealth = async (
    authentication: ServerAuthenticationResult,
    fetcher: SamoFetch,
) => {
    const baseUrl = normalizeBaseUrl(authentication.url);
    const setup = await getSamoSetupStatus(fetcher, baseUrl);

    if (setup.needsSetup) {
        throw new Error('samo Server setup is not finished.');
    }

    await requestJson(fetcher, `${baseUrl}/api/v1/users/me`, {
        headers: { Authorization: `Bearer ${getSamoBearerToken(authentication)}` },
    });

    const capabilities = getSamoCapabilities();

    return {
        ...authentication,
        capabilities,
        details: `samo Server: ${formatServerCapabilities(capabilities)}`,
        url: baseUrl,
    };
};

const checkServerHealth = async (
    authentication: ServerAuthenticationResult,
    fetcher: SamoFetch,
) => {
    return checkSamoHealth(authentication, fetcher);
};

export const checkServerConnectionHealth = async ({
    authentication,
    fetch,
    now = Date.now,
}: ServerConnectionHealthInput): Promise<ServerConnectionHealthResult> => {
    const checkedAt = now();
    const request = getFetch(fetch);

    try {
        const refreshedAuthentication = await checkServerHealth(authentication, request);

        if (!refreshedAuthentication) {
            return {
                authentication,
                checkedAt,
                message: `Session health checks are not implemented for ${authentication.type}.`,
                ok: false,
                status: ServerConnectionHealthStatus.UNSUPPORTED,
            };
        }

        return {
            authentication: refreshedAuthentication,
            checkedAt,
            message: refreshedAuthentication.details,
            ok: true,
            status: ServerConnectionHealthStatus.HEALTHY,
        };
    } catch (error) {
        return {
            authentication,
            checkedAt,
            message: getErrorMessage(error),
            ok: false,
            status: getFailureStatus(error),
        };
    }
};
