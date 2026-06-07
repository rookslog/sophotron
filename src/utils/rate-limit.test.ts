/**
 * Tests for the serial rate limiter (utils/rate-limit.ts).
 */

import { describe, it, expect } from 'vitest';
import { createRateLimiter } from './rate-limit.js';

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('createRateLimiter', () => {
  it('runs tasks in order and returns each result to its caller', async () => {
    const limiter = createRateLimiter(0);
    const results = await Promise.all([
      limiter.schedule(async () => 'a'),
      limiter.schedule(async () => 'b'),
      limiter.schedule(async () => 'c'),
    ]);
    expect(results).toEqual(['a', 'b', 'c']);
  });

  it('serializes tasks — never more than one in flight', async () => {
    const limiter = createRateLimiter(0);
    let inFlight = 0;
    let maxInFlight = 0;
    const task = async () => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await delay(5);
      inFlight--;
    };
    await Promise.all([limiter.schedule(task), limiter.schedule(task), limiter.schedule(task)]);
    expect(maxInFlight).toBe(1);
  });

  it('spaces consecutive task starts by at least the interval', async () => {
    const interval = 40;
    const limiter = createRateLimiter(interval);
    const starts: number[] = [];
    await Promise.all([0, 1, 2].map(() => limiter.schedule(async () => starts.push(Date.now()))));
    expect(starts).toHaveLength(3);
    // Allow a tiny slack for timer/clock granularity.
    expect(starts[1] - starts[0]).toBeGreaterThanOrEqual(interval - 5);
    expect(starts[2] - starts[1]).toBeGreaterThanOrEqual(interval - 5);
  });

  it('does not delay when the interval is 0', async () => {
    const limiter = createRateLimiter(0);
    const start = Date.now();
    await Promise.all([0, 1, 2, 3, 4].map((n) => limiter.schedule(async () => n)));
    expect(Date.now() - start).toBeLessThan(30);
  });

  it('a failing task rejects to its caller but does not poison the queue', async () => {
    const limiter = createRateLimiter(0);
    const boom = limiter.schedule(async () => {
      throw new Error('boom');
    });
    await expect(boom).rejects.toThrow('boom');
    // A subsequent task still runs.
    await expect(limiter.schedule(async () => 'ok')).resolves.toBe('ok');
  });

  it('reads a function interval at call time', async () => {
    let interval = 0;
    const limiter = createRateLimiter(() => interval);
    // First two run back-to-back (interval 0).
    const t0 = Date.now();
    await limiter.schedule(async () => undefined);
    await limiter.schedule(async () => undefined);
    expect(Date.now() - t0).toBeLessThan(20);
    // Bump the interval; the next gap should be honored.
    interval = 40;
    const before = Date.now();
    await limiter.schedule(async () => undefined);
    await limiter.schedule(async () => undefined);
    expect(Date.now() - before).toBeGreaterThanOrEqual(35);
  });
});
