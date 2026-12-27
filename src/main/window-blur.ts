import type { BrowserWindow } from 'electron';

import { createRequire } from 'module';
import { join } from 'path';

type WindowBlur = { blur: (nativeWindowHandle: Buffer, radius: number) => boolean };

const RADIUS = 45;

/**
 * Shows the desktop behind the window blurred and otherwise as it is
 * (native/window-blur.m). Where that is unavailable, such as in development or on a macOS
 * without the call, the window keeps the material createWindow gave it.
 */
export const blurBehindWindow = (window: BrowserWindow) => {
    let native: WindowBlur;
    try {
        native = createRequire(__filename)(
            join(process.resourcesPath, 'bin', 'window-blur.node'),
        ) as WindowBlur;
    } catch {
        return;
    }

    const apply = () => {
        if (!window.isDestroyed()) {
            native.blur(window.getNativeWindowHandle(), RADIUS);
        }
    };

    apply();
    // The setting belongs to the window's place on screen, which can be made anew.
    window.on('show', apply);
    window.on('restore', apply);
    window.on('leave-full-screen', apply);
};
