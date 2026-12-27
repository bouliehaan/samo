import isElectron from 'is-electron';
import { useLayoutEffect } from 'react';

import { useAccent, useThemeSettings, useWindowBarStyle } from '/@/renderer/store/settings.store';
import { initialState } from '/@/renderer/store/settings/defaults';
import { Platform } from '/@/shared/types/types';

const isMacApp = isElectron() && Boolean(window.api?.utils?.isMacOS?.());

/**
 * Whether the see-through macOS window (`styles/mac-look.css`) is in use: the Mac
 * app with its own window bar. The main process (`createWindow`) makes the window
 * itself see-through; everywhere else the page keeps its solid background.
 */
export const useMacLook = () => useWindowBarStyle() === Platform.MACOS && isMacApp;

/**
 * Marks the document, which is what every rule in `styles/mac-look.css` hangs off.
 * `data-accent` tells the stylesheet whether the accent was left alone (white on the
 * Mac) or picked in Settings, which always wins.
 */
export const useApplyMacLook = () => {
    const macLook = useMacLook();
    const accent = useAccent();
    const { useThemeAccentColor } = useThemeSettings();
    const isPicked = !useThemeAccentColor && accent !== initialState.general.accent;

    useLayoutEffect(() => {
        const root = document.documentElement;
        if (macLook) {
            root.dataset.look = 'mac';
            root.dataset.accent = isPicked ? 'picked' : 'default';
        } else {
            delete root.dataset.look;
            delete root.dataset.accent;
        }
    }, [isPicked, macLook]);
};
