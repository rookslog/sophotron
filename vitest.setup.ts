// Loads .env (e.g. SEMANTIC_SCHOLAR_API_KEY) before tests run, so integration
// tests can use a configured key. Safe no-op when no .env is present.
import 'dotenv/config';

// Disable the Semantic Scholar client-side throttle during tests: unit tests
// mock fetch (no spacing needed) and integration tests tolerate 429 via retry.
// Respects an explicit override if one is already set in the environment.
process.env.SEMANTIC_SCHOLAR_MIN_INTERVAL_MS =
  process.env.SEMANTIC_SCHOLAR_MIN_INTERVAL_MS ?? '0';
