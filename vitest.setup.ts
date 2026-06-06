// Loads .env (e.g. SEMANTIC_SCHOLAR_API_KEY) before tests run, so integration
// tests can use a configured key. Safe no-op when no .env is present.
import 'dotenv/config';
