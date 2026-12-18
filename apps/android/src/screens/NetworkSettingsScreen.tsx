import { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, Text, TextInput, View } from 'react-native';

import { getServerConnectionKey, type ServerAuthenticationResult } from '@samo/core/server';

import { CheckGlyph, RadioWaveGlyph } from '../components/Glyphs';
import { findServer, saveServerAddresses } from '../services/server-address';
import { getEndpointProfile, type ServerEndpointProfile } from '../services/server-endpoints';
import {
    nextOfflinePreference,
    setOfflinePreference,
    useNetworkSelector,
    type OfflinePreference,
} from '../state/network-state';
import { styles } from '../theme/styles';
import { colors } from '../theme/tokens';
import { addDefaultHttpScheme } from '../utils/auth-url';

const OFFLINE_PREFERENCE_LABEL: Record<OfflinePreference, string> = {
    auto: 'Automatic',
    forced: 'Always on',
    never: 'Never',
};

const OFFLINE_PREFERENCE_DETAIL: Record<OfflinePreference, string> = {
    auto: 'Goes offline when your server can’t be reached, and back online when it can',
    forced: 'Stays offline — nothing is fetched over the network',
    never: 'Always uses the network, even when reachability checks fail',
};

/**
 * Where the server lives, and what to do when it can't be found.
 *
 * Two addresses, because one is never enough for a server that lives at home:
 * the LAN address is fast and free but only exists on your own network, and the
 * public one works everywhere but goes out over the internet even when the
 * server is in the next room. The app picks between them by asking both at once
 * and taking the preferred one that answers, so this screen never has to be
 * edited when you leave the house.
 */
export const NetworkSettingsScreen = ({
    onBack,
    serverConnection,
}: {
    onBack: () => void;
    serverConnection: ServerAuthenticationResult | null;
}) => {
    const isOffline = useNetworkSelector((state) => state.isOffline);
    const offlinePreference = useNetworkSelector((state) => state.offlinePreference);
    const activeEndpointOrigin = useNetworkSelector((state) => state.activeEndpointOrigin);
    const isDeviceOnline = useNetworkSelector((state) => state.isDeviceOnline);

    const [profile, setProfile] = useState<ServerEndpointProfile | null>(null);
    const [localDraft, setLocalDraft] = useState('');
    const [remoteDraft, setRemoteDraft] = useState('');
    const [isChecking, setIsChecking] = useState(false);

    // Loaded once per server, not per session object: saving an address moves
    // the session to it, and reloading then wiped whatever was being typed
    // into the other field.
    const connectionRef = useRef(serverConnection);
    connectionRef.current = serverConnection;
    const connectionKey = serverConnection ? getServerConnectionKey(serverConnection) : null;
    useEffect(() => {
        let active = true;
        const connection = connectionRef.current;
        if (!connectionKey || !connection) {
            setProfile({});
            return;
        }
        void getEndpointProfile(connection).then((loaded) => {
            if (!active) {
                return;
            }
            setProfile(loaded);
            setLocalDraft(loaded.localUrl ?? '');
            setRemoteDraft(loaded.remoteUrl ?? '');
        });
        return () => {
            active = false;
        };
    }, [connectionKey]);

    const commit = useCallback(
        async (patch: Partial<ServerEndpointProfile>) => {
            if (!serverConnection) {
                return;
            }
            setIsChecking(true);
            try {
                setProfile(await saveServerAddresses(patch));
            } finally {
                setIsChecking(false);
            }
        },
        [serverConnection],
    );

    // Committed on blur rather than per keystroke: every commit re-probes, and
    // re-probing halfway through someone typing an IP address is both useless
    // and noisy.
    const commitAddress = (field: 'localUrl' | 'remoteUrl', draft: string) => {
        const trimmed = draft.trim();
        const normalized = trimmed ? addDefaultHttpScheme(trimmed) : '';
        if (field === 'localUrl') {
            setLocalDraft(normalized);
        } else {
            setRemoteDraft(normalized);
        }
        if ((profile?.[field] ?? '') === normalized) {
            return;
        }
        void commit({ [field]: normalized });
    };

    const statusLabel = (() => {
        if (!isDeviceOnline) {
            return 'No network';
        }
        if (offlinePreference === 'forced') {
            return 'Offline mode is on';
        }
        if (isOffline) {
            return 'Server unreachable';
        }
        return activeEndpointOrigin === 'remote'
            ? 'Connected on the public address'
            : 'Connected on the local address';
    })();

    return (
        <View style={styles.settingsRoot}>
            <Pressable
                accessibilityRole="button"
                onPress={onBack}
                style={[styles.secondaryButton, { alignSelf: 'flex-start' }]}
            >
                <Text style={styles.secondaryButtonText}>Back to Settings</Text>
            </Pressable>
            <Text style={[styles.settingsRootTitle, { marginTop: 24 }]}>Network</Text>

            <View style={styles.settingsRow}>
                {isChecking ? (
                    <ActivityIndicator color={colors.text} size="small" />
                ) : (
                    <View
                        style={[
                            styles.settingsStatusDot,
                            { backgroundColor: isOffline ? colors.muted : colors.accent },
                        ]}
                    />
                )}
                <View style={styles.settingsRowText}>
                    <Text style={styles.settingsRowTitle}>{statusLabel}</Text>
                    <Text style={styles.settingsRowSubtitle}>
                        {serverConnection?.url ?? 'No server connected'}
                    </Text>
                </View>
                <Pressable
                    accessibilityLabel="Check connection now"
                    accessibilityRole="button"
                    disabled={isChecking}
                    onPress={() => {
                        setIsChecking(true);
                        void findServer().finally(() => setIsChecking(false));
                    }}
                >
                    <RadioWaveGlyph color={colors.text} />
                </Pressable>
            </View>

            <Text style={styles.settingsSectionLabel}>Server addresses</Text>
            <View style={styles.settingsFieldRow}>
                <Text style={styles.settingsFieldLabel}>Local address</Text>
                <TextInput
                    autoCapitalize="none"
                    autoCorrect={false}
                    editable={Boolean(serverConnection)}
                    inputMode="url"
                    onBlur={() => commitAddress('localUrl', localDraft)}
                    onChangeText={setLocalDraft}
                    placeholder="http://192.168.1.5:4000"
                    placeholderTextColor="rgba(255,255,255,0.28)"
                    style={styles.settingsFieldInput}
                    value={localDraft}
                />
            </View>
            <View style={styles.settingsFieldRow}>
                <Text style={styles.settingsFieldLabel}>Public address</Text>
                <TextInput
                    autoCapitalize="none"
                    autoCorrect={false}
                    editable={Boolean(serverConnection)}
                    inputMode="url"
                    onBlur={() => commitAddress('remoteUrl', remoteDraft)}
                    onChangeText={setRemoteDraft}
                    placeholder="https://music.example.com"
                    placeholderTextColor="rgba(255,255,255,0.28)"
                    style={styles.settingsFieldInput}
                    value={remoteDraft}
                />
            </View>
            <Text style={styles.settingsHelpText}>
                Both are tried at once and the first that answers wins, so the local
                address is used at home and the public one everywhere else. One is
                enough — leave the other blank if you don’t have it.
            </Text>

            <Text style={styles.settingsSectionLabel}>Offline mode</Text>
            <Pressable
                accessibilityRole="button"
                onPress={() => setOfflinePreference(nextOfflinePreference(offlinePreference))}
                style={styles.settingsRow}
            >
                <CheckGlyph
                    color={offlinePreference === 'auto' ? colors.text : colors.accent}
                    size={16}
                />
                <View style={styles.settingsRowText}>
                    <Text style={styles.settingsRowTitle}>
                        {OFFLINE_PREFERENCE_LABEL[offlinePreference]} · tap to change
                    </Text>
                    <Text style={styles.settingsRowSubtitle}>
                        {OFFLINE_PREFERENCE_DETAIL[offlinePreference]}
                    </Text>
                </View>
            </Pressable>
            <Text style={styles.settingsHelpText}>
                Offline keeps your whole library browsable from this device’s copy of
                the catalogue — downloads move to the top of Home, and anything you
                haven’t downloaded stays visible but won’t play.
            </Text>
        </View>
    );
};
