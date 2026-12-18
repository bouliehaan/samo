import {
    getServerConnectionKey,
    parseServerAuthentication,
    serializeServerAuthentication,
    type ServerAuthenticationResult,
} from '@samo/core/server';
import * as SecureStore from 'expo-secure-store';
import { NativeModules } from 'react-native';

import { safeParseJson } from '../utils/json';
import { androidLog } from '../utils/log';
import { getEndpointProfile } from './server-endpoints';

/**
 * The signed-in session, kept in two places.
 *
 * SecureStore has the record itself. Native code cannot read that, and it plays,
 * downloads and syncs with the app's screens closed, so it has a copy of its
 * own, the auth mirror (SamoAuthMirror.kt). The copy doubles as the way back in
 * when the system can no longer decrypt the record, which an OS update or a
 * damaged keystore can bring about.
 */
const SERVER_AUTH_KEY = 'samo.android.server-auth.v1';

interface SamoAuthMirrorBridge {
    clear(): Promise<void>;
    /** The session as it was last handed over. */
    load(): Promise<null | string>;
    save(sessions: string): Promise<void>;
}

const getMirror = () => NativeModules.SamoAuthMirror as SamoAuthMirrorBridge | undefined;

export const getPersistedServerAuthKey = getServerConnectionKey;

// One write at a time, in the order they were asked for. Signing out just as the
// server moved to its other address could otherwise leave the session behind.
let lastWrite: Promise<void> = Promise.resolve();

const inOrder = (write: () => Promise<void>): Promise<void> => {
    lastWrite = lastWrite.then(write).catch((error) => {
        androidLog.error('[session] write failed', { error });
    });
    return lastWrite;
};

const writeMirror = async (authentication: ServerAuthenticationResult): Promise<void> => {
    const { localUrl, remoteUrl } = await getEndpointProfile(authentication);
    const { credential, serverId, type, url } = authentication;
    const session = {
        // Everywhere the server can be reached, home first. Native moves between
        // them by itself when the phone changes networks.
        addresses: [localUrl, remoteUrl].filter(Boolean),
        // What every row stored for this server is filed under. It has to travel
        // along: it cannot be derived from an address that changes.
        connectionKey: getServerConnectionKey(authentication),
        credential,
        serverId,
        session: serializeServerAuthentication(authentication),
        type,
        url,
    };
    await getMirror()?.save(JSON.stringify([session]));
};

/** Bring native's copy up to date with a session that is saved already. */
export const mirrorServerSession = (authentication: ServerAuthenticationResult): Promise<void> =>
    inOrder(() => writeMirror(authentication));

/** Save the session, or forget it. Never throws: the app goes on either way, and
 *  one copy failing does not keep the other from being written. */
export const saveServerSession = (
    authentication: null | ServerAuthenticationResult,
): Promise<void> =>
    inOrder(async () => {
        const written = await Promise.allSettled(
            authentication
                ? [
                      writeMirror(authentication),
                      SecureStore.setItemAsync(
                          SERVER_AUTH_KEY,
                          serializeServerAuthentication(authentication),
                      ),
                  ]
                : [getMirror()?.clear(), SecureStore.deleteItemAsync(SERVER_AUTH_KEY)],
        );
        const failed = written.find((result) => result.status === 'rejected');
        if (failed) {
            throw failed.reason;
        }
    });

const parseSession = (raw: null | string | undefined): null | ServerAuthenticationResult =>
    raw ? parseServerAuthentication(safeParseJson<unknown>(raw)).authentication : null;

export const loadServerSession = async (): Promise<null | ServerAuthenticationResult> => {
    await lastWrite;
    const saved = await SecureStore.getItemAsync(SERVER_AUTH_KEY).catch((error: unknown) => {
        androidLog.error('[session] the saved session cannot be read', { error });
        return null;
    });
    return (
        parseSession(saved) ??
        parseSession(
            await getMirror()
                ?.load()
                .catch(() => null),
        )
    );
};
