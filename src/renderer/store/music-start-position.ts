/**
 * Where a restored song has to begin once an engine loads it.
 *
 * A relaunch puts the song back long before there is anything to seek in: mpv still has to
 * start and open the stream, and the web engine only asks for a url when play is pressed. A
 * seek sent in that window is lost and the song begins at 0. So the position waits here, tied
 * to the one queue entry it belongs to, and the engine takes it along with the load.
 */
let waiting: null | { position: number; uniqueId: string } = null;

export const setMusicStartPosition = (uniqueId: string | undefined, position: number) => {
    waiting = uniqueId && position > 0 ? { position, uniqueId } : null;
};

/** For the engine, at the load. Any other song loading first means the user has moved on. */
export const takeMusicStartPosition = (uniqueId: string | undefined): number => {
    const position = waiting && waiting.uniqueId === uniqueId ? waiting.position : 0;
    waiting = null;
    return position;
};

/** A seek before the song is loaded moves its start. False when nothing is waiting. */
export const moveMusicStartPosition = (uniqueId: string | undefined, position: number): boolean => {
    if (!waiting || waiting.uniqueId !== uniqueId) return false;
    waiting = { ...waiting, position };
    return true;
};
