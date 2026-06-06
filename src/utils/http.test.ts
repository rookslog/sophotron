/**
 * Tests for the shared HTTP retry/backoff helper.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fetchWithRetry, httpGetJson, backoffDelay, parseRetryAfter } from './http.js';

const mockFetch = vi.fn();
global.fetch = mockFetch as unknown as typeof fetch;

const res = (status: number, body: unknown = {}, retryAfter?: string) => ({
  ok: status >= 200 && status < 300,
  status,
  statusText: `Status ${status}`,
  headers: {
    get: (h: string) => (h.toLowerCase() === 'retry-after' ? (retryAfter ?? null) : null),
  },
  json: async () => body,
});

describe('http.ts', () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => vi.useRealTimers());

  describe('backoffDelay', () => {
    it('increases with attempt and respects the cap', () => {
      const d0 = backoffDelay(0, 500, 8000);
      const d3 = backoffDelay(3, 500, 8000);
      expect(d0).toBeGreaterThanOrEqual(500);
      expect(d0).toBeLessThan(1100); // base + jitter(<base)
      expect(d3).toBeLessThanOrEqual(8000);
      expect(backoffDelay(10, 500, 8000)).toBe(8000); // capped
    });
  });

  describe('parseRetryAfter', () => {
    it('parses delta-seconds', () => {
      expect(parseRetryAfter('5')).toBe(5000);
      expect(parseRetryAfter('0')).toBe(0);
    });
    it('parses an HTTP-date relative to now', () => {
      const now = 1_000_000;
      expect(parseRetryAfter(new Date(now + 3000).toUTCString(), now)).toBeGreaterThanOrEqual(2000);
    });
    it('returns undefined for empty/garbage', () => {
      expect(parseRetryAfter(null)).toBeUndefined();
      expect(parseRetryAfter('not-a-date')).toBeUndefined();
    });
  });

  describe('fetchWithRetry', () => {
    it('returns immediately on success', async () => {
      mockFetch.mockResolvedValueOnce(res(200));
      const r = await fetchWithRetry('https://x', {}, { timeoutMs: 0 });
      expect(r.status).toBe(200);
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it('does not retry on 404', async () => {
      mockFetch.mockResolvedValueOnce(res(404));
      const r = await fetchWithRetry('https://x', {}, { timeoutMs: 0 });
      expect(r.status).toBe(404);
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it('retries on 429 then succeeds', async () => {
      vi.useFakeTimers();
      mockFetch.mockResolvedValueOnce(res(429)).mockResolvedValueOnce(res(200));
      const p = fetchWithRetry('https://x', {}, { baseDelayMs: 10, timeoutMs: 0 });
      await vi.runAllTimersAsync();
      const r = await p;
      expect(r.status).toBe(200);
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    it('gives up after exhausting retries on persistent 503', async () => {
      vi.useFakeTimers();
      mockFetch.mockResolvedValue(res(503));
      const p = fetchWithRetry('https://x', {}, { retries: 2, baseDelayMs: 5, timeoutMs: 0 });
      await vi.runAllTimersAsync();
      const r = await p;
      expect(r.status).toBe(503);
      expect(mockFetch).toHaveBeenCalledTimes(3); // 1 + 2 retries
    });

    it('honors a Retry-After header', async () => {
      vi.useFakeTimers();
      mockFetch.mockResolvedValueOnce(res(429, {}, '0')).mockResolvedValueOnce(res(200));
      const p = fetchWithRetry('https://x', {}, { timeoutMs: 0 });
      await vi.runAllTimersAsync();
      const r = await p;
      expect(r.status).toBe(200);
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });
  });

  describe('httpGetJson', () => {
    it('returns parsed data on success', async () => {
      mockFetch.mockResolvedValueOnce(res(200, { hello: 'world' }));
      const r = await httpGetJson<{ hello: string }>('https://x', {}, { timeoutMs: 0 });
      expect(r.ok).toBe(true);
      expect(r.data?.hello).toBe('world');
    });

    it('returns an error for non-OK status', async () => {
      mockFetch.mockResolvedValueOnce(res(500));
      const r = await httpGetJson('https://x', {}, { retries: 0, timeoutMs: 0 });
      expect(r.ok).toBe(false);
      expect(r.error).toContain('500');
    });

    it('returns an error when fetch throws', async () => {
      mockFetch.mockRejectedValueOnce(new Error('Network down'));
      const r = await httpGetJson('https://x', {}, { timeoutMs: 0 });
      expect(r.ok).toBe(false);
      expect(r.error).toContain('Network down');
    });
  });
});
