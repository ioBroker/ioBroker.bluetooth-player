/**
 * Timers of the library classes.
 *
 * While the adapter runs, they are the timers of the adapter (adapter.setTimeout / setInterval): js-controller
 * clears them when the instance stops, so nothing fires on a stopped adapter.
 *
 * Once the instance stops, the adapter does not start timers any more (adapter.setTimeout returns undefined and
 * never calls back). The cleanup that runs then needs its timers though, e.g. to kill an ffmpeg that does not end,
 * or to give up waiting for a process. From `releaseAdapterTimers()` on (the first thing in onUnload), and without
 * an adapter (unit tests), Node's timers are used.
 */
import * as nodeTimers from 'node:timers';

declare const timerBrand: unique symbol;
/** A running timeout or interval */
export type Timer = { readonly [timerBrand]: true };

/** The timer methods of the adapter */
interface TimerHost {
    setTimeout: (cb: () => void, ms: number) => unknown;
    clearTimeout: (timer: never) => void;
    setInterval: (cb: () => void, ms: number) => unknown;
    clearInterval: (interval: never) => void;
}

let adapter: TimerHost | null = null;

/** js-controller throws for a negative timeout or one above 32 bit; Node clamps them */
const clamp = (ms: number): number => Math.min(Math.max(0, ms), 2_147_483_647);

/** Lets the library classes use the timers of the adapter */
export function useAdapterTimers(host: TimerHost): void {
    adapter = host;
}

/** The adapter stops: the timers started from now on are Node's (the ones of the adapter are cleared anyway) */
export function releaseAdapterTimers(): void {
    adapter = null;
}

/**
 * Calls `cb` once after `ms` milliseconds
 *
 * @param cb callback
 * @param ms delay in milliseconds
 * @param options options
 * @param options.unref do not keep the process alive for this timer
 */
export function startTimeout(cb: () => void, ms: number, options?: { unref?: boolean }): Timer {
    // an adapter that already stops refuses the timer (undefined): a timeout is then a cleanup and must still fire
    const timer = (adapter?.setTimeout(cb, clamp(ms)) as object | undefined) ?? nodeTimers.setTimeout(cb, ms);
    if (options?.unref) {
        (timer as { unref?: () => void } | undefined)?.unref?.();
    }
    return timer as unknown as Timer;
}

/**
 * Stops a timeout (one of the adapter or of Node: both are Node timer objects)
 *
 * @param timer the timer, or nothing
 */
export function stopTimeout(timer: Timer | null | undefined): void {
    if (timer) {
        if (adapter) {
            adapter.clearTimeout(timer as never);
        } else {
            nodeTimers.clearTimeout(timer as unknown as NodeJS.Timeout);
        }
    }
}

/**
 * Calls `cb` every `ms` milliseconds
 *
 * @param cb callback
 * @param ms interval in milliseconds
 */
export function startInterval(cb: () => void, ms: number): Timer | null {
    // no interval on an adapter that stops (undefined)
    const interval = adapter ? adapter.setInterval(cb, clamp(ms)) : nodeTimers.setInterval(cb, ms);
    return (interval ?? null) as Timer | null;
}

/**
 * Stops an interval
 *
 * @param interval the interval, or nothing
 */
export function stopInterval(interval: Timer | null | undefined): void {
    if (interval) {
        if (adapter) {
            adapter.clearInterval(interval as never);
        } else {
            nodeTimers.clearInterval(interval as unknown as NodeJS.Timeout);
        }
    }
}

/**
 * Waits `ms` milliseconds
 *
 * @param ms milliseconds
 */
export function sleep(ms: number): Promise<void> {
    return new Promise(resolve => startTimeout(resolve, ms));
}
