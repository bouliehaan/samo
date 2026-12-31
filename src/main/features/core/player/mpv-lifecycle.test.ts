import type MpvAPI from 'node-mpv';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createMpv, loadFrom, setPauseWanted } from './mpv-lifecycle';

const { send } = vi.hoisted(() => ({ send: vi.fn() }));

vi.mock('node-mpv', async () => {
    const { EventEmitter } = await import('node:events');
    return {
        default: class extends EventEmitter {
            pause = async () => {};
            setMultipleProperties = async () => {};
            start = async () => {};
        },
    };
});
vi.mock('/@/main/index', () => ({
    getMainWindow: () => ({ webContents: { send } }),
    sendToastToRenderer: vi.fn(),
}));
vi.mock('/@/main/utils', () => ({ createLog: vi.fn(), isWindows: () => false }));
vi.mock('./mpv-binary', () => ({ resolveMpvBinaryPath: vi.fn() }));

const fakeMpv = (load = async () => {}) => {
    const calls: string[] = [];
    const mpv = {
        load: async (url: string, mode: string) => {
            calls.push(`load ${url} ${mode}`);
            await load();
        },
        pause: async () => void calls.push('pause'),
        play: async () => void calls.push('play'),
        setProperty: async (name: string, value: string) => void calls.push(`${name}=${value}`),
    } as unknown as MpvAPI;
    return { calls, mpv };
};

describe('loadFrom', () => {
    it('tells mpv where to begin before the song is loaded, and only for that song', async () => {
        const { calls, mpv } = fakeMpv();
        await loadFrom(mpv, 'song', 45.5);
        expect(calls).toEqual(['start=45.5', 'load song replace', 'start=none']);
    });

    it('begins at the beginning when a load before it was never finished', async () => {
        const { calls, mpv } = fakeMpv();
        await loadFrom(mpv, 'song');
        expect(calls).toEqual(['start=none', 'load song replace']);
    });

    it('takes the position back when the song fails to load', async () => {
        const { calls, mpv } = fakeMpv(async () => {
            throw new Error('unreachable');
        });
        await expect(loadFrom(mpv, 'song', 45)).rejects.toThrow('unreachable');
        expect(calls.at(-1)).toBe('start=none');
    });
});

describe('play and pause around a load', () => {
    it('keeps a waiting song silent', async () => {
        const { calls, mpv } = fakeMpv();
        setPauseWanted(true);
        await loadFrom(mpv, 'song');
        expect(calls).toEqual(['pause', 'start=none', 'load song replace', 'pause']);
    });

    it('plays when play was pressed while the song was loading', async () => {
        const { calls, mpv } = fakeMpv(async () => setPauseWanted(false));
        setPauseWanted(true);
        await loadFrom(mpv, 'song', 45);
        expect(calls.at(-1)).toBe('play');
    });

    it('stays paused when pause was pressed while the song was loading', async () => {
        const { calls, mpv } = fakeMpv(async () => setPauseWanted(true));
        setPauseWanted(false);
        await loadFrom(mpv, 'song');
        expect(calls.at(-1)).toBe('pause');
    });
});

describe('a stopped mpv', () => {
    beforeEach(() => send.mockClear());

    it('is not reported while it has yet to play anything', async () => {
        const mpv = await createMpv({});
        mpv.emit('status', { property: 'playlist-pos', value: -1 });
        mpv.emit('stopped');
        expect(send).not.toHaveBeenCalled();
    });

    it('is reported at the end of the queue', async () => {
        const mpv = await createMpv({});
        mpv.emit('status', { property: 'playlist-pos', value: 0 });
        mpv.emit('status', { property: 'playlist-pos', value: -1 });
        mpv.emit('stopped');
        expect(send).toHaveBeenCalledWith('renderer-player-stop');
    });
});
