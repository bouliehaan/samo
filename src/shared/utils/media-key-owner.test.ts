import { describe, expect, it } from 'vitest';

import { PlayerType } from '/@/shared/types/types';
import { usesChromiumMediaKeys } from '/@/shared/utils/media-key-owner';

const MAC = { isLinux: false, isMacOS: true };
const WINDOWS = { isLinux: false, isMacOS: false };
const LINUX = { isLinux: true, isMacOS: false };

describe('usesChromiumMediaKeys', () => {
    // With music on mpv, a playing podcast left macOS without any player and the
    // play key opened Apple Music.
    it.each([PlayerType.LOCAL, PlayerType.WEB])('is on for macOS with playback %s', (type) => {
        expect(usesChromiumMediaKeys({ ...MAC, mediaSession: false, playbackType: type })).toBe(
            true,
        );
    });

    it('needs the setting and web playback on Windows', () => {
        const on = { ...WINDOWS, mediaSession: true, playbackType: PlayerType.WEB };
        expect(usesChromiumMediaKeys(on)).toBe(true);
        expect(usesChromiumMediaKeys({ ...on, mediaSession: false })).toBe(false);
        expect(usesChromiumMediaKeys({ ...on, playbackType: PlayerType.LOCAL })).toBe(false);
    });

    it('is off on Linux, where MPRIS does it', () => {
        expect(
            usesChromiumMediaKeys({ ...LINUX, mediaSession: true, playbackType: PlayerType.WEB }),
        ).toBe(false);
    });
});
