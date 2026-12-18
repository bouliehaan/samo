/**
 * An in-memory stand-in for `expo-file-system/legacy`, for tests of code that
 * has to survive being interrupted. Each call takes a turn of the event loop,
 * as the real bridge does, so calls made together interleave.
 */
export const createMemoryFileSystem = () => {
    const files = new Map<string, string>();
    const dirs = new Set<string>(['file:///data/']);
    const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
    const asDir = (uri: string) => (uri.endsWith('/') ? uri : `${uri}/`);

    return {
        deleteAsync: async (uri: string, options?: { idempotent?: boolean }) => {
            await tick();
            const dir = asDir(uri);
            let found = files.delete(uri) || dirs.delete(dir);
            for (const name of [...files.keys()]) {
                if (name.startsWith(dir)) {
                    files.delete(name);
                    found = true;
                }
            }
            if (!found && !options?.idempotent) {
                throw new Error(`no such file: ${uri}`);
            }
        },
        dirs,
        documentDirectory: 'file:///data/',
        downloadAsync: async (url: string, uri: string) => {
            await tick();
            files.set(uri, `downloaded ${url}`);
            return { status: 200, uri };
        },
        files,
        getInfoAsync: async (uri: string) => {
            await tick();
            const content = files.get(uri);
            if (content !== undefined) {
                return { exists: true, isDirectory: false, size: content.length, uri };
            }
            return dirs.has(asDir(uri))
                ? { exists: true, isDirectory: true, size: 0, uri }
                : { exists: false, isDirectory: false, uri };
        },
        makeDirectoryAsync: async (uri: string) => {
            await tick();
            dirs.add(asDir(uri));
        },
        moveAsync: async ({ from, to }: { from: string; to: string }) => {
            await tick();
            const content = files.get(from);
            if (content === undefined) {
                throw new Error(`no such file: ${from}`);
            }
            files.delete(from);
            files.set(to, content);
        },
        readAsStringAsync: async (uri: string) => {
            await tick();
            const content = files.get(uri);
            if (content === undefined) {
                throw new Error(`no such file: ${uri}`);
            }
            return content;
        },
        readDirectoryAsync: async (uri: string) => {
            await tick();
            const dir = asDir(uri);
            if (!dirs.has(dir)) {
                throw new Error(`no such directory: ${uri}`);
            }
            return [...files.keys()]
                .filter((name) => name.startsWith(dir))
                .map((name) => name.slice(dir.length));
        },
        writeAsStringAsync: async (uri: string, content: string) => {
            // Two turns: a write is not over the moment it starts.
            files.set(uri, content.slice(0, Math.floor(content.length / 2)));
            await tick();
            files.set(uri, content);
            await tick();
        },
    };
};
