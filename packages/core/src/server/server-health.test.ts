import { describe, expect, it } from 'vitest';

import { type ServerAuthenticationResult } from './server-auth';
import { checkServerConnectionHealth, ServerConnectionHealthStatus } from './server-health';
import { type SamoFetch } from './server-http';

const authentication = {
    credential: 'token',
    url: 'https://music.example.com',
} as ServerAuthenticationResult;

const json = (status: number, body: unknown) => ({
    json: async () => body,
    ok: status < 400,
    status,
    text: async () => JSON.stringify(body),
});

const check = async (fetch: SamoFetch) =>
    (await checkServerConnectionHealth({ authentication, fetch })).status;

describe('checkServerConnectionHealth', () => {
    it('calls a working session healthy', async () => {
        expect(await check(async () => json(200, {}))).toBe(ServerConnectionHealthStatus.HEALTHY);
    });

    // expo/fetch's wording. Read as an error, it put "Saved server session
    // needs attention" on screen over a Wi-Fi blip at launch.
    it('calls a connection that failed unreachable', async () => {
        expect(
            await check(async () => {
                throw new Error('fetch failed: java.net.ConnectException: Failed to connect');
            }),
        ).toBe(ServerConnectionHealthStatus.UNREACHABLE);
    });

    it('calls a tunnel with no server behind it unreachable', async () => {
        for (const status of [502, 503, 504, 521, 530]) {
            expect(await check(async () => json(status, 'error'))).toBe(
                ServerConnectionHealthStatus.UNREACHABLE,
            );
        }
    });

    it('tells a session that ended from a server that is broken', async () => {
        const answer =
            (status: number): SamoFetch =>
            async (url) =>
                url.endsWith('/users/me') ? json(status, {}) : json(200, {});
        expect(await check(answer(401))).toBe(ServerConnectionHealthStatus.UNAUTHORIZED);
        // A firewall in front of the server, not the server: it only says 401.
        expect(await check(answer(403))).toBe(ServerConnectionHealthStatus.ERROR);
        expect(await check(answer(500))).toBe(ServerConnectionHealthStatus.ERROR);
        expect(await check(async () => json(200, { needsSetup: true }))).toBe(
            ServerConnectionHealthStatus.ERROR,
        );
    });
});
