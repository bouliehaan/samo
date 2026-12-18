import { DeviceEventEmitter, NativeModules } from 'react-native';

import { setDeviceOnline } from '../state/network-state';

interface SamoNetworkStatusBridge {
    isOnline(): Promise<boolean>;
}

/** Ask whether the phone is on a network. The events only report changes, and
 *  none of them while the app was frozen in the background. */
export const refreshNetworkStatus = async (): Promise<void> => {
    const bridge = NativeModules.SamoNetworkStatus as SamoNetworkStatusBridge | undefined;
    const online = await bridge?.isOnline().catch(() => undefined);
    if (online !== undefined) {
        setDeviceOnline(online);
    }
};

/** Mirror the system's connectivity into the network store, from now on. */
export const followNetworkStatus = (): void => {
    DeviceEventEmitter.addListener('SamoNetworkOnline', ({ online }: { online: boolean }) =>
        setDeviceOnline(online),
    );
    void refreshNetworkStatus();
};
