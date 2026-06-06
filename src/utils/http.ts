/**
 * Shared HTTP helper: bounded retry + exponential backoff with jitter.
 *
 * Retries ONLY on transient HTTP statuses (429, 502, 503, 504) and honors a
 * `Retry-After` header when present. Thrown errors (network/abort) are NOT
 * auto-retried — callers keep their existing try/catch semantics. A per-attempt
 * timeout aborts hung requests and is always cleared (no lingering timers).
 *
 * Rationale: Semantic Scholar rate-limits aggressively without an API key
 * (HTTP 429), and the new OpenAlex/Unpaywall/PhilPapers-OAI calls go over the
 * public internet — all benefit from uniform, polite retry behavior.
 */

export interface RetryOptions {
  /** Max additional attempts after the first try (default 3). */
  retries?: number;
  /** Base backoff in ms (default 500). */
  baseDelayMs?: number;
  /** Backoff cap in ms (default 8000). */
  maxDelayMs?: number;
  /** Per-attempt timeout in ms via AbortController (default 20000; 0 disables). */
  timeoutMs?: number;
  /** HTTP statuses that trigger a retry (default 429, 502, 503, 504). */
  retryStatuses?: number[];
  /** Observability hook, called before each backoff sleep. */
  onRetry?: (info: { attempt: number; status: number; delayMs: number }) => void;
}

const DEFAULT_RETRY_STATUSES = [429, 502, 503, 504];

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Exponential backoff with full jitter, capped at maxDelayMs. */
export function backoffDelay(attempt: number, baseDelayMs: number, maxDelayMs: number): number {
  const exp = Math.min(maxDelayMs, baseDelayMs * 2 ** attempt);
  const jitter = Math.random() * baseDelayMs;
  return Math.min(maxDelayMs, Math.round(exp + jitter));
}

/** Parse a Retry-After header (delta-seconds or HTTP-date) into ms. */
export function parseRetryAfter(
  headerValue: string | null | undefined,
  now: number = Date.now(),
): number | undefined {
  if (!headerValue) return undefined;
  const seconds = Number(headerValue);
  if (!Number.isNaN(seconds)) return Math.max(0, seconds * 1000);
  const dateMs = Date.parse(headerValue);
  if (!Number.isNaN(dateMs)) return Math.max(0, dateMs - now);
  return undefined;
}

async function fetchOnce(url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  if (!timeoutMs) return fetch(url, init);
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new Error(`Request timed out after ${timeoutMs}ms`)),
    timeoutMs,
  );
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * fetch() with bounded retry/backoff on transient statuses.
 * Returns the final Response (which may still be an error status once retries
 * are exhausted). Throws only what fetch() itself throws (network/abort).
 */
export async function fetchWithRetry(
  url: string,
  init: RequestInit = {},
  opts: RetryOptions = {},
): Promise<Response> {
  const retries = opts.retries ?? 3;
  const baseDelayMs = opts.baseDelayMs ?? 500;
  const maxDelayMs = opts.maxDelayMs ?? 8000;
  const timeoutMs = opts.timeoutMs ?? 20000;
  const retryStatuses = opts.retryStatuses ?? DEFAULT_RETRY_STATUSES;

  let response: Response;
  for (let attempt = 0; ; attempt++) {
    response = await fetchOnce(url, init, timeoutMs);

    if (!retryStatuses.includes(response.status) || attempt >= retries) {
      return response;
    }

    const retryAfter = parseRetryAfter(response.headers?.get?.('retry-after'));
    const delayMs = retryAfter ?? backoffDelay(attempt, baseDelayMs, maxDelayMs);
    opts.onRetry?.({ attempt: attempt + 1, status: response.status, delayMs });
    await sleep(delayMs);
  }
}

export interface JsonResult<T> {
  ok: boolean;
  status: number;
  data?: T;
  error?: string;
}

/**
 * GET JSON with retry. Never throws: network errors and non-OK statuses are
 * returned as `{ ok: false, error }`. Convenience for the simpler adapters.
 */
export async function httpGetJson<T = unknown>(
  url: string,
  init: RequestInit = {},
  opts: RetryOptions = {},
): Promise<JsonResult<T>> {
  try {
    const response = await fetchWithRetry(url, { ...init, method: init.method ?? 'GET' }, opts);
    if (!response.ok) {
      return {
        ok: false,
        status: response.status,
        error: `HTTP ${response.status} ${response.statusText}`.trim(),
      };
    }
    const data = (await response.json()) as T;
    return { ok: true, status: response.status, data };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    return { ok: false, status: 0, error: message };
  }
}
