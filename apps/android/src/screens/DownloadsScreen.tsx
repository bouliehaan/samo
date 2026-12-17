import { type ServerAuthenticationResult } from '@samo/core/server';
import { FlashList } from '@shopify/flash-list';
import {
    memo,
    useCallback,
    useEffect,
    useMemo,
    useState,
} from 'react';
import {
    Alert,
    Pressable,
    Text,
    View,
} from 'react-native';

import { ArtworkImage } from '../components/ArtworkImage';
import { useScrollContentBottomInset } from '../hooks/use-scroll-content-bottom-inset';
import { getContentSourceFromDownloadCollection } from '../utils/content-source';

import {
    cancelDownload,
    clearAllDownloads,
    deleteSpareDownloadCopies,
    discoverDownloadsOncePerSession,
    findSpareDownloadCopies,
    retryAllFailedDownloads,
    type DownloadEntry,
    type DownloadStatus,
    getDownloadsRootUri,
    getStorageLocation,
    migrateCompletedDownloadsToStorage,
    pickSdCardStorageLocation,
    removeDownload,
    resetStorageLocation,
    retryDownload,
    type StorageLocationPreference,
    subscribeDownloads,
    subscribeStorageLocation,
} from '../services/download-manager';
import { styles } from '../theme/styles';

const formatBytes = (bytes: number | undefined): string => {
    if (!bytes || bytes <= 0) return '';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
};

const getDownloadStatusLabel = (entry: DownloadEntry): string => {
    if (entry.status === 'downloading') {
        const pct = entry.progress !== undefined ? Math.round(entry.progress * 100) : null;
        return pct !== null ? `Downloading ${pct}%` : 'Downloading…';
    }
    if (entry.status === 'completed') {
        return formatBytes(entry.totalBytes ?? entry.bytesDownloaded) || 'Saved';
    }
    if (entry.status === 'queued') return entry.waitingForSignIn ? 'Waiting for sign-in' : 'Queued';
    if (entry.status === 'canceled') return 'Canceled';
    return entry.errorMessage ? `Failed: ${entry.errorMessage}` : 'Failed';
};

const DOWNLOAD_STATUS_ORDER: DownloadStatus[] = [
    'downloading',
    'queued',
    'failed',
    'completed',
    'canceled',
];

const FLASH_LIST_MAINTAIN_POSITION_DISABLED = { disabled: true };
const DRAW_DISTANCE = 400;
const NO_ENTRIES: DownloadEntry[] = [];

type DownloadListRow =
    | {
          collection: DownloadEntry['collection'];
          count: number;
          key: string;
          kind: 'group';
      }
    | { entry: DownloadEntry; isLast: boolean; key: string; kind: 'entry' };

const DownloadGroupHeader = memo(function DownloadGroupHeader({
    collection,
    count,
    serverConnection,
}: {
    collection: DownloadEntry['collection'];
    count: number;
    serverConnection: ServerAuthenticationResult | null;
}) {
    return (
        <View style={styles.downloadGroupHeader}>
            {collection.artworkUrl || collection.artworkImageId ? (
                <ArtworkImage
                    artworkImageId={collection.artworkImageId}
                    contentSource={getContentSourceFromDownloadCollection(
                        collection,
                        serverConnection,
                    )}
                    fallbackStyle={[
                        styles.downloadGroupArtwork,
                        styles.downloadGroupArtworkFallback,
                    ]}
                    letter={collection.title.slice(0, 1)}
                    serverConnection={serverConnection}
                    style={styles.downloadGroupArtwork}
                    uri={collection.artworkUrl}
                    width={styles.downloadGroupArtwork.width}
                />
            ) : (
                <View
                    style={[styles.downloadGroupArtwork, styles.downloadGroupArtworkFallback]}
                />
            )}
            <View style={styles.downloadGroupText}>
                <Text numberOfLines={1} style={styles.downloadGroupTitle}>
                    {collection.title}
                </Text>
                <Text style={styles.downloadGroupSubtitle}>
                    {count} {count === 1 ? 'track' : 'tracks'} · {collection.type}
                </Text>
            </View>
        </View>
    );
});

const DownloadEntryRow = memo(function DownloadEntryRow({
    entry,
    isLast,
    serverConnection,
}: {
    entry: DownloadEntry;
    isLast: boolean;
    serverConnection: ServerAuthenticationResult | null;
}) {
    return (
        <View style={[styles.downloadRow, isLast && styles.downloadRowLast]}>
            <View style={styles.downloadRowText}>
                <Text numberOfLines={1} style={styles.downloadRowTitle}>
                    {entry.title}
                </Text>
                <Text numberOfLines={1} style={styles.downloadRowStatus}>
                    {getDownloadStatusLabel(entry)}
                </Text>
                {entry.status === 'downloading' && entry.progress !== undefined ? (
                    <View style={styles.downloadProgressTrack}>
                        <View
                            style={[
                                styles.downloadProgressFill,
                                { width: `${Math.round(entry.progress * 100)}%` },
                            ]}
                        />
                    </View>
                ) : null}
            </View>
            <View style={styles.downloadRowActions}>
                {entry.status === 'failed' ? (
                    <Pressable
                        accessibilityRole="button"
                        onPress={() => void retryDownload(entry.id, serverConnection)}
                        style={styles.downloadActionButton}
                    >
                        <Text style={styles.downloadActionLabel}>Retry</Text>
                    </Pressable>
                ) : null}
                {entry.status === 'queued' || entry.status === 'downloading' ? (
                    <Pressable
                        accessibilityRole="button"
                        onPress={() => void cancelDownload(entry.id)}
                        style={styles.downloadActionButton}
                    >
                        <Text style={styles.downloadActionLabel}>Cancel</Text>
                    </Pressable>
                ) : null}
                <Pressable
                    accessibilityRole="button"
                    onPress={() => void removeDownload(entry.id)}
                    style={styles.downloadActionButton}
                >
                    <Text style={[styles.downloadActionLabel, styles.downloadActionDestructive]}>
                        Remove
                    </Text>
                </Pressable>
            </View>
        </View>
    );
});

const getRowKey = (row: DownloadListRow) => row.key;
const getRowType = (row: DownloadListRow) => row.kind;

interface DownloadsScreenProps {
    serverConnection: ServerAuthenticationResult | null;
}

/** Scrolls itself: the list is as long as everything on the device. */

export const DownloadsScreen = ({
    serverConnection,
}: DownloadsScreenProps) => {
    // Null until the registry has been read, so an empty list is never claimed
    // before we know it is empty.
    const [loadedEntries, setLoadedEntries] = useState<DownloadEntry[] | null>(null);
    const entries = loadedEntries ?? NO_ENTRIES;
    const scrollBottomInset = useScrollContentBottomInset();
    const [storage, setStorage] = useState<StorageLocationPreference>({
        label: 'Internal storage',
    });
    const [isPickingStorage, setIsPickingStorage] = useState(false);
    const [isMigratingStorage, setIsMigratingStorage] = useState(false);
    const [isClearingAll, setIsClearingAll] = useState(false);
    const [spares, setSpares] = useState<{ bytes: number; count: number } | null>(null);
    const [isDeletingSpares, setIsDeletingSpares] = useState(false);

    useEffect(() => {
        const unsubscribe = subscribeDownloads((next) => setLoadedEntries(next));
        return () => {
            unsubscribe();
        };
    }, []);

    useEffect(() => {
        let active = true;
        const unsubscribe = subscribeStorageLocation((value) => {
            if (active) setStorage(value);
        });
        void getStorageLocation().then((value) => {
            if (active) setStorage(value);
        });
        return () => {
            active = false;
            unsubscribe();
        };
    }, []);

    const measureSpares = useCallback(async () => {
        const files = await findSpareDownloadCopies();
        setSpares({
            bytes: files.reduce((sum, file) => sum + Math.max(0, file.size), 0),
            count: files.length,
        });
    }, []);

    useEffect(() => {
        void discoverDownloadsOncePerSession().then(measureSpares);
    }, [measureSpares, storage.treeUri]);

    const handleDeleteSpares = () => {
        if (isDeletingSpares || !spares) return;
        Alert.alert(
            'Delete extra copies?',
            `The SD card holds ${spares.count.toLocaleString()} extra copies of songs you already have there. Every song keeps one complete copy.`,
            [
                { style: 'cancel', text: 'Cancel' },
                {
                    style: 'destructive',
                    text: 'Delete copies',
                    onPress: () => {
                        setIsDeletingSpares(true);
                        void deleteSpareDownloadCopies()
                            .then(measureSpares)
                            .catch(() =>
                                Alert.alert('Not deleted', 'The SD card could not be read.'),
                            )
                            .finally(() => setIsDeletingSpares(false));
                    },
                },
            ],
        );
    };

    const handlePickSdCard = async () => {
        if (isPickingStorage) return;
        setIsPickingStorage(true);
        try {
            const result = await pickSdCardStorageLocation();
            if (!result) {
                Alert.alert(
                    'SD card not set',
                    'Picking a folder was canceled or your device doesn’t expose an SD card via the system file picker.',
                );
            }
        } finally {
            setIsPickingStorage(false);
        }
    };

    const handleResetStorage = async () => {
        await resetStorageLocation();
    };

    const handleClearAll = () => {
        if (isClearingAll || entries.length === 0) return;
        Alert.alert(
            'Delete all downloads?',
            'This cancels any in-progress downloads and deletes every downloaded file from this device. Your library on the server is not affected.',
            [
                { style: 'cancel', text: 'Cancel' },
                {
                    style: 'destructive',
                    text: 'Delete all',
                    onPress: () => {
                        setIsClearingAll(true);
                        void clearAllDownloads().finally(() => setIsClearingAll(false));
                    },
                },
            ],
        );
    };

    const handleMigrateStorage = async () => {
        if (isMigratingStorage) return;
        setIsMigratingStorage(true);
        try {
            const result = await migrateCompletedDownloadsToStorage();
            if (result.reason) {
                Alert.alert('Migration not started', result.reason);
                return;
            }
            Alert.alert(
                'Migration complete',
                `${result.migrated} moved · ${result.skipped} already there or skipped${
                    result.failed > 0 ? ` · ${result.failed} failed` : ''
                }`,
            );
        } finally {
            setIsMigratingStorage(false);
        }
    };

    const sortedEntries = useMemo(() => {
        return [...entries].sort((a, b) => {
            const orderA = DOWNLOAD_STATUS_ORDER.indexOf(a.status);
            const orderB = DOWNLOAD_STATUS_ORDER.indexOf(b.status);
            if (orderA !== orderB) {
                return orderA - orderB;
            }
            return b.enqueuedAt - a.enqueuedAt;
        });
    }, [entries]);

    const rows = useMemo(() => {
        const groups = new Map<string, DownloadEntry[]>();
        for (const entry of sortedEntries) {
            const key = `${entry.collection.sourceId}:${entry.collection.id}`;
            const existing = groups.get(key);
            if (existing) {
                existing.push(entry);
            } else {
                groups.set(key, [entry]);
            }
        }
        const next: DownloadListRow[] = [];
        for (const [key, groupEntries] of groups) {
            next.push({
                collection: groupEntries[0]!.collection,
                count: groupEntries.length,
                key: `group:${key}`,
                kind: 'group',
            });
            groupEntries.forEach((entry, index) => {
                next.push({
                    entry,
                    isLast: index === groupEntries.length - 1,
                    key: entry.id,
                    kind: 'entry',
                });
            });
        }
        return next;
    }, [sortedEntries]);

    const renderRow = useCallback(
        ({ item: row }: { item: DownloadListRow }) =>
            row.kind === 'group' ? (
                <DownloadGroupHeader
                    collection={row.collection}
                    count={row.count}
                    serverConnection={serverConnection}
                />
            ) : (
                <DownloadEntryRow
                    entry={row.entry}
                    isLast={row.isLast}
                    serverConnection={serverConnection}
                />
            ),
        [serverConnection],
    );

    const totalBytes = useMemo(
        () =>
            sortedEntries.reduce(
                (sum, entry) =>
                    sum +
                    (entry.status === 'completed'
                        ? (entry.totalBytes ?? entry.bytesDownloaded ?? 0)
                        : 0),
                0,
            ),
        [sortedEntries],
    );

    const header = (
        <View style={styles.section}>
            <Text style={styles.sectionTitle}>Downloads</Text>
            <Text style={styles.downloadsSummary}>
                {loadedEntries === null
                    ? 'Loading downloads…'
                    : sortedEntries.length === 0
                      ? 'No downloads yet. Tap the download icon on an album, playlist, audiobook, or podcast to save it for offline listening.'
                      : `${sortedEntries.length} ${sortedEntries.length === 1 ? 'item' : 'items'} · ${formatBytes(totalBytes) || '0 MB on disk'}`}
            </Text>
            {sortedEntries.some((entry) => entry.status === 'failed') ? (
                <Pressable
                    accessibilityRole="button"
                    onPress={() => void retryAllFailedDownloads()}
                    style={styles.downloadsClearAllButton}
                >
                    <Text style={styles.downloadsStorageButtonLabel}>
                        Retry all failed
                    </Text>
                </Pressable>
            ) : null}
            {sortedEntries.length > 0 ? (
                <Pressable
                    accessibilityRole="button"
                    disabled={isClearingAll}
                    onPress={handleClearAll}
                    style={[
                        styles.downloadsClearAllButton,
                        isClearingAll && styles.disabledButton,
                    ]}
                >
                    <Text
                        style={[
                            styles.downloadsStorageButtonLabel,
                            styles.downloadActionDestructive,
                        ]}
                    >
                        {isClearingAll ? 'Deleting…' : 'Delete all downloads'}
                    </Text>
                </Pressable>
            ) : null}
            <View style={styles.downloadsStorageRow}>
                <Text style={styles.downloadsStorageLabel}>Storage location</Text>
                <Text numberOfLines={2} style={styles.downloadsStorageValue}>
                    {storage.treeUri
                        ? storage.label
                        : `Internal · ${getDownloadsRootUri().replace(/^file:\/\//, '')}`}
                </Text>
                <Text style={styles.downloadsStorageNote}>
                    {storage.treeUri
                        ? 'New downloads move here when they finish. Use Migrate downloads to move existing internal files too.'
                        : 'Default: app-private internal storage. Pick a folder on your SD card if you want downloads to live there instead.'}
                </Text>
                {spares && spares.count > 0 ? (
                    <Text style={styles.downloadsStorageNote}>
                        {`${spares.count.toLocaleString()} extra copies of songs take up ${formatBytes(spares.bytes) || '0 MB'} on the card.`}
                    </Text>
                ) : null}
                <View style={styles.downloadsStorageActions}>
                    {spares && spares.count > 0 ? (
                        <Pressable
                            accessibilityRole="button"
                            disabled={isDeletingSpares}
                            onPress={handleDeleteSpares}
                            style={[
                                styles.downloadsStorageButton,
                                isDeletingSpares && styles.disabledButton,
                            ]}
                        >
                            <Text
                                style={[
                                    styles.downloadsStorageButtonLabel,
                                    styles.downloadActionDestructive,
                                ]}
                            >
                                {isDeletingSpares ? 'Deleting…' : 'Delete extra copies'}
                            </Text>
                        </Pressable>
                    ) : null}
                    <Pressable
                        accessibilityRole="button"
                        disabled={isPickingStorage}
                        onPress={() => void handlePickSdCard()}
                        style={[
                            styles.downloadsStorageButton,
                            isPickingStorage && styles.disabledButton,
                        ]}
                    >
                        <Text style={styles.downloadsStorageButtonLabel}>
                            {storage.treeUri ? 'Change folder…' : 'Pick SD card folder…'}
                        </Text>
                    </Pressable>
                    {storage.treeUri ? (
                        <Pressable
                            accessibilityRole="button"
                            disabled={isMigratingStorage}
                            onPress={() => void handleMigrateStorage()}
                            style={[
                                styles.downloadsStorageButton,
                                isMigratingStorage && styles.disabledButton,
                            ]}
                        >
                            <Text style={styles.downloadsStorageButtonLabel}>
                                {isMigratingStorage ? 'Migrating…' : 'Migrate downloads'}
                            </Text>
                        </Pressable>
                    ) : null}
                    {storage.treeUri ? (
                        <Pressable
                            accessibilityRole="button"
                            onPress={() => void handleResetStorage()}
                            style={styles.downloadsStorageButton}
                        >
                            <Text style={styles.downloadsStorageButtonLabel}>
                                Use internal
                            </Text>
                        </Pressable>
                    ) : null}
                </View>
            </View>
        </View>
    );

    return (
        <FlashList
            contentContainerStyle={[
                styles.content,
                styles.utilityScrollContent,
                { paddingBottom: scrollBottomInset },
            ]}
            data={rows}
            drawDistance={DRAW_DISTANCE}
            getItemType={getRowType}
            keyExtractor={getRowKey}
            ListHeaderComponent={header}
            maintainVisibleContentPosition={FLASH_LIST_MAINTAIN_POSITION_DISABLED}
            renderItem={renderRow}
            style={styles.tabUtilityScene}
        />
    );
};
