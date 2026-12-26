import { BrowserWindow, globalShortcut } from 'electron';

import { isLinux, isMacOS } from '../../../utils';
import { store } from '../settings';

import { PlayerType } from '/@/shared/types/types';
import { usesChromiumMediaKeys } from '/@/shared/utils/media-key-owner';

export const enableMediaKeys = (window: BrowserWindow | null) => {
    const enableMediaSession = store.get('mediaSession', false) as boolean;
    const playbackType = store.get('playbackType', PlayerType.WEB) as PlayerType;

    // Registering both would make every press count twice. On macOS this also means no
    // accessibility permission, which every new build of the app would lose again.
    const useGlobalShortcut = !usesChromiumMediaKeys({
        isLinux: isLinux(),
        isMacOS: isMacOS(),
        mediaSession: enableMediaSession,
        playbackType,
    });

    if (useGlobalShortcut) {
        globalShortcut.register('MediaStop', () => {
            window?.webContents.send('renderer-player-stop');
        });

        globalShortcut.register('MediaPlayPause', () => {
            window?.webContents.send('renderer-player-play-pause');
        });

        globalShortcut.register('MediaNextTrack', () => {
            window?.webContents.send('renderer-player-next');
        });

        globalShortcut.register('MediaPreviousTrack', () => {
            window?.webContents.send('renderer-player-previous');
        });
    }
};

export const disableMediaKeys = () => {
    globalShortcut.unregister('MediaStop');
    globalShortcut.unregister('MediaPlayPause');
    globalShortcut.unregister('MediaNextTrack');
    globalShortcut.unregister('MediaPreviousTrack');
};
