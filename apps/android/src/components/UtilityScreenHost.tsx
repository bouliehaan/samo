import { memo, useMemo, useRef } from 'react';
import { ScrollView } from 'react-native';
import Reanimated, { FadeIn, useAnimatedStyle } from 'react-native-reanimated';
import { ServerType } from '@samo/core/server';
import { getMobileContentSource } from '@samo/core/mobile';

import { AddServerScreen } from '../screens/AddServerScreen';
import { DownloadsScreen } from '../screens/DownloadsScreen';
import { InitialSyncScreen } from '../screens/InitialSyncScreen';
import { ManageServersScreen } from '../screens/ManageServersScreen';
import { NetworkSettingsScreen } from '../screens/NetworkSettingsScreen';
import { SettingsScreen } from '../screens/SettingsScreen';
import { usePresenceTransition } from '../hooks/use-presence-transition';
import { useReducedMotionPreference } from '../hooks/use-reduced-motion-preference';
import { useScrollContentBottomInset } from '../hooks/use-scroll-content-bottom-inset';
import { canConnectWith, connectServer, disconnectServer } from '../services/server-session';
import { syncWithServer } from '../services/server-sync';
import { setActiveUtilityScreen, useAppNavigationSelector } from '../state/app-navigation';
import {
    setPassword,
    setServerUrl,
    setUsername,
    useAuthSessionSelector,
} from '../state/auth-session';
import { setArtworkCacheLimit, useDownloadsSelector } from '../state/downloads-state';
import { durations, travel } from '../theme/motion';
import { styles } from '../theme/styles';
import { addDefaultHttpScheme, DEFAULT_SERVER_URL } from '../utils/auth-url';

// Every handler below only touches module-level store setters/services, so
// they are plain module functions — stable forever, no useCallback.
const handleOpenManageServers = () => setActiveUtilityScreen('manage-servers');
const handleOpenDownloads = () => setActiveUtilityScreen('downloads');
const handleOpenNetwork = () => setActiveUtilityScreen('network');
const handleBackToSettings = () => setActiveUtilityScreen('settings');
const handleInitialSyncComplete = () => setActiveUtilityScreen(null);
const handleConnect = () => void connectServer();
const normalizeServerUrlDraft = () =>
    setServerUrl((current) =>
        current.trim().length === 0 ? DEFAULT_SERVER_URL : addDefaultHttpScheme(current),
    );
const handleOpenAddServer = () => {
    normalizeServerUrlDraft();
    setActiveUtilityScreen('add-server');
};

/**
 * Owns the rendering of all utility screens (Settings, Manage Servers,
 * Downloads, Add Server, Initial Sync). Subscribes to the navigation, auth,
 * and downloads stores itself, so opening/typing in these screens re-renders
 * this host only — App.tsx never hears about it.
 */
export const UtilityScreenHost = memo(function UtilityScreenHost() {
    const activeUtilityScreen = useAppNavigationSelector((state) => state.activeUtilityScreen);
    const authState = useAuthSessionSelector((state) => state.authState);
    const password = useAuthSessionSelector((state) => state.password);
    const serverConnection = useAuthSessionSelector((state) => state.serverConnection);
    const serverHealthByKey = useAuthSessionSelector((state) => state.serverHealthByKey);
    const serverUrl = useAuthSessionSelector((state) => state.serverUrl);
    const username = useAuthSessionSelector((state) => state.username);
    const artworkCacheLimitBytes = useDownloadsSelector((state) => state.artworkCacheLimitBytes);
    const scrollBottomInset = useScrollContentBottomInset();

    const canConnect = canConnectWith({ password, serverUrl, username });

    const catalogSources = useMemo(
        () =>
            serverConnection?.type === ServerType.SAMO
                ? [
                      {
                          id: getMobileContentSource(serverConnection).id,
                          title: serverConnection.title,
                      },
                  ]
                : [],
        [serverConnection],
    );

    const reducedMotion = useReducedMotionPreference();

    // These five screens were the app's last hard cut: tapping the gear
    // swapped Home for Settings on a frame boundary, with nothing connecting
    // the two. They now arrive and leave on the same rise-and-fade every other
    // full-screen surface uses, so the whole app has ONE way of presenting a
    // page over another.
    const { isMounted, progress } = usePresenceTransition(activeUtilityScreen !== null);

    // activeUtilityScreen is null for the entire exit, and null selects no
    // screen — without this the host would fade out a blank background instead
    // of the settings page the user just dismissed.
    const lastScreenRef = useRef(activeUtilityScreen);
    if (activeUtilityScreen !== null) {
        lastScreenRef.current = activeUtilityScreen;
    }
    const screen = activeUtilityScreen ?? lastScreenRef.current;

    const overlayStyle = useAnimatedStyle(() => ({
        opacity: progress.value,
        transform: [{ translateY: (1 - progress.value) * travel.screen }],
    }));

    const content =
        screen === 'settings' ? (
            <SettingsScreen
                artworkCacheLimitBytes={artworkCacheLimitBytes}
                catalogSources={catalogSources}
                onOpenDownloads={handleOpenDownloads}
                onOpenManageServers={handleOpenManageServers}
                onOpenNetwork={handleOpenNetwork}
                onSetArtworkCacheLimit={setArtworkCacheLimit}
                onSyncWithServer={syncWithServer}
                serverCount={serverConnection ? 1 : 0}
            />
        ) : screen === 'manage-servers' ? (
            <ManageServersScreen
                authState={authState}
                onAddServer={handleOpenAddServer}
                onDisconnect={disconnectServer}
                serverConnection={serverConnection}
                serverHealthByKey={serverHealthByKey}
            />
        ) : screen === 'network' ? (
            <NetworkSettingsScreen
                onBack={handleBackToSettings}
                serverConnection={serverConnection}
            />
        ) : screen === 'downloads' ? (
            <DownloadsScreen serverConnection={serverConnection} />
        ) : screen === 'add-server' ? (
            <AddServerScreen
                authState={authState}
                canConnect={canConnect}
                hasServerConnection={!!serverConnection}
                onBack={handleOpenManageServers}
                onConnect={handleConnect}
                onPasswordChange={setPassword}
                onServerUrlBlur={normalizeServerUrlDraft}
                onServerUrlChange={setServerUrl}
                onUsernameChange={setUsername}
                password={password}
                serverUrl={serverUrl}
                username={username}
            />
        ) : screen === 'initial-sync' ? (
            <InitialSyncScreen
                onComplete={handleInitialSyncComplete}
                serverConnection={serverConnection}
            />
        ) : null;

    if (!isMounted || !content) {
        return null;
    }

    return (
        <Reanimated.View
            pointerEvents={activeUtilityScreen !== null ? 'auto' : 'none'}
            style={[styles.navOverlay, overlayStyle]}
        >
            {/* Keyed on the screen id, so moving BETWEEN utility screens
                (Settings → Downloads → Manage Servers) dissolves too. Those
                swaps remount the subtree either way — the key only gives the
                remount something to fade up from. */}
            <Reanimated.View
                entering={reducedMotion ? undefined : FadeIn.duration(durations.state)}
                key={screen}
                style={styles.tabUtilityScene}
            >
                {screen === 'downloads' ? (
                    // Its own list: inside a ScrollView every row would mount.
                    content
                ) : (
                    <ScrollView
                        contentContainerStyle={[
                            styles.content,
                            styles.utilityScrollContent,
                            { paddingBottom: scrollBottomInset },
                        ]}
                        keyboardShouldPersistTaps="handled"
                        style={styles.tabUtilityScene}
                    >
                        {content}
                    </ScrollView>
                )}
            </Reanimated.View>
        </Reanimated.View>
    );
});
