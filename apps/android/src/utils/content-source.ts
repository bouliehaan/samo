import { type MobilePlayableAudio } from '@samo/core/mobile';
import { getMobileContentSource, type MobileContentSource } from '@samo/core/mobile';
import {
    findServerAuthenticationForSource,
    normalizeServerContentSourceId,
    ServerType,
    type ServerAuthenticationResult,
} from '@samo/core/server';

import { getPersistedServerAuthKey } from '../services/persisted-server';

export const getSourceFromSourceId = (
    sourceId: string,
    serverConnection: ServerAuthenticationResult | null,
): MobileContentSource | undefined => {
    const connected = findServerAuthenticationForSource(serverConnection, { id: sourceId });
    if (connected) {
        return getMobileContentSource(connected);
    }

    const separator = sourceId.indexOf(':');
    if (separator <= 0) {
        return undefined;
    }

    const type = sourceId.slice(0, separator) as ServerType;
    const url = sourceId.slice(separator + 1);
    if (!Object.values(ServerType).includes(type) || !url) {
        return undefined;
    }

    return {
        id: normalizeServerContentSourceId(sourceId),
        title: url.replace(/^https?:\/\//i, ''),
        type,
        url,
    };
};

export const getContentSourceFromDownloadCollection = (
    collection: Pick<{ sourceId: string }, 'sourceId'>,
    serverConnection: ServerAuthenticationResult | null,
): MobileContentSource | undefined =>
    getSourceFromSourceId(collection.sourceId, serverConnection);

/** The key of the server an item plays from, as the item records it. */
export const getPlaybackItemSourceId = (
    item: Pick<MobilePlayableAudio, 'contentSourceId' | 'id'>,
): string | undefined =>
    item.contentSourceId ??
    item.id.match(/^([^:]+:[^:]+):(?:music|audiobook|podcast(?:-episode)?|radio):/)?.[1];

export const getContentSourceFromPlaybackItem = (
    item: Pick<MobilePlayableAudio, 'contentSourceId' | 'id'>,
    serverConnection: ServerAuthenticationResult | null,
): MobileContentSource | undefined => {
    const sourceId = getPlaybackItemSourceId(item);
    if (!sourceId) {
        return undefined;
    }

    const connected =
        serverConnection && getPersistedServerAuthKey(serverConnection) === sourceId
            ? serverConnection
            : undefined;
    if (connected) {
        return getMobileContentSource(connected);
    }

    return getSourceFromSourceId(sourceId, serverConnection);
};
