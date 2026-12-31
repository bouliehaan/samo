import { ipcRenderer, IpcRendererEvent } from 'electron';

import { subscribe } from './subscribe';

import { PlayerData } from '/@/shared/types/domain-types';

const initialize = (data: { extraParameters?: string[]; properties?: Record<string, any> }) => {
    return ipcRenderer.invoke('player-initialize', data);
};

const restart = (data: {
    binaryPath?: string;
    extraParameters?: string[];
    properties?: Record<string, any>;
}) => {
    return ipcRenderer.invoke('player-restart', data);
};

const isRunning = () => {
    return ipcRenderer.invoke('player-is-running');
};

const cleanup = () => {
    return ipcRenderer.invoke('player-clean-up');
};

const setProperties = (data: Record<string, any>) => {
    ipcRenderer.send('player-set-properties', data);
};

const autoNext = (url?: string) => {
    ipcRenderer.send('player-auto-next', url);
};

const currentTime = () => {
    ipcRenderer.send('player-current-time');
};

const mute = (mute: boolean) => {
    ipcRenderer.send('player-mute', mute);
};

const next = () => {
    ipcRenderer.send('player-next');
};

const pause = () => {
    ipcRenderer.send('player-pause');
};

const play = () => {
    ipcRenderer.send('player-play');
};

const previous = () => {
    ipcRenderer.send('player-previous');
};

const seek = (seconds: number) => {
    ipcRenderer.send('player-seek', seconds);
};

const seekTo = (seconds: number) => {
    ipcRenderer.send('player-seek-to', seconds);
};

const setQueue = (current?: string, next?: string, pause?: boolean, startAt?: number) => {
    ipcRenderer.send('player-set-queue', current, next, pause, startAt);
};

const setQueueNext = (url?: string) => {
    ipcRenderer.send('player-set-queue-next', url);
};

const stop = () => {
    ipcRenderer.send('player-stop');
};

const volume = (value: number) => {
    ipcRenderer.send('player-volume', value);
};

const quit = () => {
    ipcRenderer.send('player-quit');
};

const getCurrentTime = async () => {
    return ipcRenderer.invoke('player-get-time');
};

const updateMetadata = (data: PlayerData) => {
    ipcRenderer.send('player-update-metadata', data);
};

const getMetadata = async () => {
    return ipcRenderer.invoke('player-metadata');
};

const getStreamMetadata = async (streamUrl?: string) => {
    return ipcRenderer.invoke('player-stream-metadata', streamUrl);
};

const getAudioDevices = async () => {
    return ipcRenderer.invoke('player-get-audio-devices');
};

const refreshAudioDevices = async () => {
    return ipcRenderer.invoke('player-refresh-audio-devices');
};

const rendererAutoNext = (cb: (event: IpcRendererEvent, data: PlayerData) => void) =>
    subscribe('renderer-player-auto-next', cb);

const rendererCurrentTime = (cb: (event: IpcRendererEvent, data: number) => void) =>
    subscribe('renderer-player-current-time', cb);

const rendererNext = (cb: (event: IpcRendererEvent, data: PlayerData) => void) =>
    subscribe('renderer-player-next', cb);

const rendererPause = (cb: (event: IpcRendererEvent, data: PlayerData) => void) =>
    subscribe('renderer-player-pause', cb);

const rendererPlay = (cb: (event: IpcRendererEvent, data: PlayerData) => void) =>
    subscribe('renderer-player-play', cb);

const rendererPlayPause = (cb: (event: IpcRendererEvent, data: PlayerData) => void) =>
    subscribe('renderer-player-play-pause', cb);

const rendererPrevious = (cb: (event: IpcRendererEvent, data: PlayerData) => void) =>
    subscribe('renderer-player-previous', cb);

const rendererStop = (cb: (event: IpcRendererEvent, data: PlayerData) => void) =>
    subscribe('renderer-player-stop', cb);

const rendererSkipForward = (cb: (event: IpcRendererEvent, data: PlayerData) => void) =>
    subscribe('renderer-player-skip-forward', cb);

const rendererSkipBackward = (cb: (event: IpcRendererEvent, data: PlayerData) => void) =>
    subscribe('renderer-player-skip-backward', cb);

const rendererVolumeUp = (cb: (event: IpcRendererEvent, data: PlayerData) => void) =>
    subscribe('renderer-player-volume-up', cb);

const rendererVolumeDown = (cb: (event: IpcRendererEvent, data: PlayerData) => void) =>
    subscribe('renderer-player-volume-down', cb);

const rendererVolumeMute = (cb: (event: IpcRendererEvent, data: PlayerData) => void) =>
    subscribe('renderer-player-volume-mute', cb);

const rendererToggleRepeat = (cb: (event: IpcRendererEvent, data: PlayerData) => void) =>
    subscribe('renderer-player-toggle-repeat', cb);

const rendererToggleShuffle = (cb: (event: IpcRendererEvent, data: PlayerData) => void) =>
    subscribe('renderer-player-toggle-shuffle', cb);

const rendererQuit = (cb: (event: IpcRendererEvent) => void) =>
    subscribe('renderer-player-quit', cb);

const rendererError = (cb: (event: IpcRendererEvent, data: string) => void) =>
    subscribe('renderer-player-error', cb);

const rendererPlayerFallback = (cb: (event: IpcRendererEvent, data: boolean) => void) =>
    subscribe('renderer-player-fallback', cb);

/**
 * Turn mpv's spectrum feed on or off. Resolves to whether a feed is actually
 * live — false on Windows, or if mpv is not running.
 */
const setVisualizerTap = (enabled: boolean): Promise<boolean> =>
    ipcRenderer.invoke('player-visualizer-tap', enabled);

/** One frame of per-band levels in dB, ~47 times a second while the tap is on. */
const rendererVisualizerBands = (cb: (event: IpcRendererEvent, data: number[]) => void) =>
    subscribe('renderer-visualizer-bands', cb);

export const mpvPlayer = {
    autoNext,
    cleanup,
    currentTime,
    getAudioDevices,
    getCurrentTime,
    getMetadata,
    getStreamMetadata,
    initialize,
    isRunning,
    mute,
    next,
    pause,
    play,
    previous,
    quit,
    refreshAudioDevices,
    restart,
    seek,
    seekTo,
    setProperties,
    setQueue,
    setQueueNext,
    setVisualizerTap,
    stop,
    updateMetadata,
    volume,
};

export const mpvPlayerListener = {
    rendererAutoNext,
    rendererCurrentTime,
    rendererError,
    rendererNext,
    rendererPause,
    rendererPlay,
    rendererPlayerFallback,
    rendererPlayPause,
    rendererPrevious,
    rendererQuit,
    rendererSkipBackward,
    rendererSkipForward,
    rendererStop,
    rendererToggleRepeat,
    rendererToggleShuffle,
    rendererVisualizerBands,
    rendererVolumeDown,
    rendererVolumeMute,
    rendererVolumeUp,
};

export type MpvPLayer = typeof mpvPlayer;
export type MpvPlayerListener = typeof mpvPlayerListener;
