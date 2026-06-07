/**
 * Serial rate limiter.
 *
 * Runs scheduled tasks one at a time with a minimum interval between the START
 * of consecutive tasks, so callers stay *below* a hard per-second API quota
 * proactively instead of merely reacting to 429s (which is what
 * `fetchWithRetry` does). Built for Semantic Scholar's "1 request per second,
 * cumulative across all endpoints" key limit, but generic enough to reuse for
 * any single-host throttle (e.g. the PhilArchive harvester — see CLAUDE.md
 * known issues).
 *
 * The interval may be a number or a getter, so it can be read from the
 * environment at call time (and disabled in tests).
 */

export type IntervalMs = number | (() => number);

export interface RateLimiter {
  /** Queue `fn`; resolves with its result once a throttle slot is free. */
  schedule<T>(fn: () => Promise<T>): Promise<T>;
}

/**
 * Create a serial limiter. Tasks never overlap and consecutive tasks start at
 * least `interval` ms apart. A task's failure rejects to its own caller but does
 * NOT poison the queue — later tasks still run.
 */
export function createRateLimiter(interval: IntervalMs): RateLimiter {
  const getInterval = typeof interval === 'function' ? interval : () => interval;
  let tail: Promise<unknown> = Promise.resolve();
  let lastStartMs = 0;

  function schedule<T>(fn: () => Promise<T>): Promise<T> {
    const run = async (): Promise<T> => {
      const minIntervalMs = Math.max(0, getInterval());
      if (minIntervalMs > 0) {
        const wait = lastStartMs + minIntervalMs - Date.now();
        if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
      }
      lastStartMs = Date.now();
      return fn();
    };
    // Chain onto the tail so tasks serialize; run on both fulfillment and
    // rejection so a failed task doesn't stall the queue. The chain swallows
    // errors; the real result still rejects to the caller.
    const result = tail.then(run, run);
    tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  return { schedule };
}
