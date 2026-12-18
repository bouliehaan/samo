import { type ServerAuthenticationResult } from '@samo/core/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { testServerAuthentication } from '../../../../packages/core/src/test-fixtures';

const mocks = vi.hoisted(() => ({
    appState: { currentState: 'active' },
    findServer: vi.fn(),
    listeners: new Set<() => void>(),
    offline: false,
    session: null as null | ServerAuthenticationResult,
    sync: vi.fn(),
}));
const listen = (listener: () => void) => void mocks.listeners.add(listener);
vi.mock('react-native', () => ({
    AppState: {
        addEventListener: (_: string, listener: () => void) => listen(listener),
        get currentState() {
            return mocks.appState.currentState;
        },
    },
}));
vi.mock('../state/auth-session', () => ({
    getAuthSession: () => ({ serverConnection: mocks.session }),
    subscribeAuthSession: (listener: () => void) => listen(listener),
}));
vi.mock('../state/network-state', () => ({
    isOfflineNow: () => mocks.offline,
    subscribeNetworkState: (listener: () => void) => listen(listener),
}));
vi.mock('./headless-catalog-sync', () => ({ triggerCatalogSyncNow: mocks.sync }));
vi.mock('./server-address', () => ({ findServer: mocks.findServer }));

class FakeStream {
    static readonly DONE = 4;
    static readonly LOADING = 3;
    static opened: FakeStream[] = [];

    onreadystatechange: (() => void) | null = null;
    readyState = 0;
    responseText = '';
    status = 0;
    url = '';
    aborted = false;

    open(_method: string, url: string) {
        this.url = url;
        FakeStream.opened.push(this);
    }
    setRequestHeader = vi.fn();
    send = vi.fn();
    abort() {
        this.aborted = true;
        this.end(0);
    }
    say(text: string) {
        this.status = 200;
        this.responseText += text;
        this.readyState = FakeStream.LOADING;
        this.onreadystatechange?.();
    }
    end(status = this.status) {
        this.status = status;
        this.readyState = FakeStream.DONE;
        this.onreadystatechange?.();
    }
}

const last = () => FakeStream.opened.at(-1)!;
const changed = () => mocks.listeners.forEach((listener) => listener());

const start = async () => {
    vi.resetModules();
    const { followCatalogChanges } = await import('./catalog-change-stream');
    followCatalogChanges();
};

beforeEach(() => {
    vi.useFakeTimers();
    vi.resetAllMocks();
    vi.stubGlobal('XMLHttpRequest', FakeStream);
    FakeStream.opened = [];
    mocks.listeners.clear();
    mocks.appState.currentState = 'active';
    mocks.offline = false;
    mocks.session = testServerAuthentication({ url: 'http://192.168.1.5:6969' });
});
afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

describe('the catalog change stream', () => {
    it('syncs once it is listening, and again when something changes elsewhere', async () => {
        await start();
        last().say(': connected\n\n');
        await vi.advanceTimersByTimeAsync(2_000);
        expect(mocks.sync).toHaveBeenCalledTimes(1);

        last().say('event: catalog-changed\nda');
        last().say('ta: {"origin":"desktop"}\n\nevent: catalog-changed\ndata: {"origin":"desktop"}\n\n');
        await vi.advanceTimersByTimeAsync(2_000);
        expect(mocks.sync).toHaveBeenCalledTimes(2);
    });

    it('ignores the echo of its own edits, and heartbeats', async () => {
        await start();
        const { getSamoClientId } = await import('@samo/core/server');
        last().say(': connected\n\n');
        await vi.advanceTimersByTimeAsync(2_000);
        mocks.sync.mockClear();

        last().say(': ping\n\n');
        last().say(`event: catalog-changed\ndata: {"origin":"${getSamoClientId()}"}\n\n`);
        await vi.advanceTimersByTimeAsync(2_000);
        expect(mocks.sync).not.toHaveBeenCalled();
    });

    it('comes back after a drop, more slowly each time nothing answers', async () => {
        await start();
        last().say(': connected\n\n');
        last().end();
        expect(mocks.findServer).toHaveBeenCalledOnce();

        await vi.advanceTimersByTimeAsync(2_000);
        expect(FakeStream.opened).toHaveLength(2);
        last().end(0);
        await vi.advanceTimersByTimeAsync(2_000);
        expect(FakeStream.opened).toHaveLength(2);
        await vi.advanceTimersByTimeAsync(2_000);
        expect(FakeStream.opened).toHaveLength(3);
    });

    it('notices a connection that went quiet without closing', async () => {
        await start();
        last().say(': connected\n\n');
        const quiet = last();
        await vi.advanceTimersByTimeAsync(60_000);
        quiet.say(': ping\n\n');
        await vi.advanceTimersByTimeAsync(60_000);
        expect(quiet.aborted).toBe(false);

        await vi.advanceTimersByTimeAsync(12_000);
        expect(quiet.aborted).toBe(true);
        expect(last()).not.toBe(quiet);
    });

    it('follows the server to its other address', async () => {
        await start();
        const old = last();
        mocks.session = { ...mocks.session!, url: 'https://music.example.com' };
        changed();

        expect(old.aborted).toBe(true);
        expect(last().url).toBe('https://music.example.com/api/v1/catalog/events');
    });

    it('listens only while somebody is looking and there is a server', async () => {
        await start();
        mocks.appState.currentState = 'background';
        changed();
        expect(last().aborted).toBe(true);
        await vi.advanceTimersByTimeAsync(120_000);
        expect(FakeStream.opened).toHaveLength(1);

        mocks.offline = true;
        mocks.appState.currentState = 'active';
        changed();
        expect(FakeStream.opened).toHaveLength(1);

        mocks.offline = false;
        changed();
        expect(FakeStream.opened).toHaveLength(2);
    });

    it('leaves a server alone that does not have the stream', async () => {
        await start();
        last().end(404);
        await vi.advanceTimersByTimeAsync(120_000);
        expect(FakeStream.opened).toHaveLength(1);
    });
});
