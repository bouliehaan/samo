/** Half a frame at 60 Hz: long enough to get somewhere, short enough that a tap
 *  waiting behind it is not felt. */
const SLICE_MS = 8;

interface RuntimeScheduler {
    unstable_NormalPriority: number;
    unstable_scheduleCallback: (priority: number, callback: () => void) => unknown;
}

/**
 * To the back of React Native's own queue, where a tap goes in front of us. Not a
 * timer: Android runs those once per drawn frame, so a long load would spend one
 * frame, and on a busy phone a slow one, waiting for each 8 ms of work.
 */
const nextTurn = (): Promise<void> =>
    new Promise((resolve) => {
        const { nativeRuntimeScheduler: scheduler } = globalThis as {
            nativeRuntimeScheduler?: RuntimeScheduler;
        };
        if (scheduler) {
            scheduler.unstable_scheduleCallback(scheduler.unstable_NormalPriority, resolve);
        } else {
            setTimeout(resolve, 0);
        }
    });

/**
 * For work over a list that grows with the library. Everything on the JS thread,
 * taps included, waits for a loop to end; one over a few thousand rows is a
 * stretch in which the app looks dead. `await breathe()` in the loop costs
 * nothing until the slice is used up, and then lets whatever is waiting go first.
 */
export const createBreather = (sliceMs = SLICE_MS): (() => Promise<void> | undefined) => {
    let startedAt = performance.now();
    return () => {
        if (performance.now() - startedAt < sliceMs) return undefined;
        return nextTurn().then(() => {
            startedAt = performance.now();
        });
    };
};

/** `items.map(transform)` without the null results, in slices. */
export const mapInSlices = async <Item, Result>(
    items: readonly Item[],
    transform: (item: Item, index: number) => null | Result | undefined,
): Promise<Result[]> => {
    const breathe = createBreather();
    const results: Result[] = [];
    for (let index = 0; index < items.length; index += 1) {
        const pause = breathe();
        // Awaiting nothing would still cost every row a turn of the microtasks.
        if (pause) await pause;
        const result = transform(items[index]!, index);
        if (result !== null && result !== undefined) results.push(result);
    }
    return results;
};
