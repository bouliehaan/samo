import { DeviceEventEmitter, NativeModules } from 'react-native';

import { type CardFile } from '../utils/download-reconcile';
import { androidLog } from '../utils/log';


interface SamoFileSystemNative {
    cancelNativeDownload(downloadId: string): Promise<void>;
    downloadFile(
        downloadId: string,
        sourceUrl: string,
        destinationFileUri: string,
        headers?: Record<string, string>,
    ): Promise<{ bytesWritten?: number; totalBytes?: number; uri: string }>;
    deleteDocuments(documentUris: string[]): Promise<number>;
    listDownloadAudioFiles(treeUri: string): Promise<CardFile[]>;
    readTextDocument(documentUri: string): Promise<string>;
    setDownloadThrottle(bytesPerSecond: number): Promise<void>;
    streamCopyToSaf(
        sourceFileUri: string,
        parentTreeUri: string,
        fileName: string,
        mimeType: string,
    ): Promise<string>;
    writeTextDocument(
        treeUri: string,
        fileName: string,
        text: string,
    ): Promise<string>;
}

const native: SamoFileSystemNative | undefined =
    (NativeModules as Record<string, unknown>).SamoFileSystem as
        | SamoFileSystemNative
        | undefined;

/**
 * Copy a file:// source into the SD card folder and return its content:// address
 * there, or null when it isn't there in full: no room, or no card. Never read a
 * song into JS to copy it; as one string it is too big for a long book.
 */
export const streamCopyToSaf = async (
    sourceFileUri: string,
    parentTreeUri: string,
    fileName: string,
    mimeType: string,
): Promise<string | null> => {
    if (!native?.streamCopyToSaf) {
        return null;
    }
    try {
        return await native.streamCopyToSaf(
            sourceFileUri,
            parentTreeUri,
            fileName,
            mimeType,
        );
    } catch (error) {
        androidLog.warn('Could not move a download to the SD card', { error, fileName });
        return null;
    }
};

/**
 * Null when the folder couldn't be read, which is not the same as empty: the
 * caller drops downloads whose files are gone, and an SD card that is slow to
 * mount must not look like one that was wiped.
 */
export const listSafDownloadAudioFiles = async (
    treeUri: string,
): Promise<CardFile[] | null> => {
    if (!native?.listDownloadAudioFiles) {
        return null;
    }
    try {
        const listed = await native.listDownloadAudioFiles(treeUri);
        return Array.isArray(listed) ? listed : null;
    } catch {
        return null;
    }
};

/** Says how many it deleted. */
export const deleteSafDocuments = async (documentUris: string[]): Promise<number> =>
    native?.deleteDocuments ? native.deleteDocuments(documentUris) : 0;

export const readSafTextDocument = async (documentUri: string): Promise<string | null> => {
    if (!native?.readTextDocument) {
        return null;
    }
    try {
        return await native.readTextDocument(documentUri);
    } catch {
        return null;
    }
};

export const writeSafTextDocument = async (
    treeUri: string,
    fileName: string,
    text: string,
): Promise<boolean> => {
    if (!native?.writeTextDocument) {
        return false;
    }
    try {
        await native.writeTextDocument(treeUri, fileName, text);
        return true;
    } catch {
        return false;
    }
};

export const isNativeDownloadAvailable = (): boolean =>
    typeof native?.downloadFile === 'function';

export const downloadFileNative = async (
    downloadId: string,
    sourceUrl: string,
    destinationFileUri: string,
    headers?: Record<string, string>,
) => {
    if (!native?.downloadFile) {
        return null;
    }
    return native.downloadFile(downloadId, sourceUrl, destinationFileUri, headers);
};

export const cancelNativeDownload = async (downloadId: string) => {
    if (!native?.cancelNativeDownload) {
        return;
    }
    await native.cancelNativeDownload(downloadId);
};

export const setNativeDownloadThrottle = async (bytesPerSecond: number) => {
    if (!native?.setDownloadThrottle) {
        return;
    }
    await native.setDownloadThrottle(bytesPerSecond);
};

export const subscribeNativeDownloadProgress = (
    listener: (event: { bytesWritten?: number; id?: string; totalBytes?: number }) => void,
) => {
    const subscription = DeviceEventEmitter.addListener('SamoFileDownloadProgress', listener);
    return () => subscription.remove();
};
