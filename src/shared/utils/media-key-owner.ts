import { PlayerType } from '/@/shared/types/types';

/**
 * Whether media keys reach the app through Chromium's media session rather than
 * Electron's globalShortcut.
 *
 * On macOS the answer never depends on the playback type. Radio, podcasts and
 * audiobooks play through a web audio element even when music is set to mpv, and
 * with Chromium's side switched off macOS saw no player at all: the play button
 * on the keyboard or the headphones opened Apple Music instead. Music on mpv is
 * covered by mpv itself, which registers with the same macOS service.
 */
export const usesChromiumMediaKeys = ({
    isLinux,
    isMacOS,
    mediaSession,
    playbackType,
}: {
    isLinux: boolean;
    isMacOS: boolean;
    mediaSession: boolean;
    playbackType: PlayerType;
}): boolean => {
    if (isMacOS) return true;
    return !isLinux && playbackType === PlayerType.WEB && mediaSession;
};
