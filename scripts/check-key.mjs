#!/usr/bin/env node
/**
 * Preflight / doctor: verifies the Semantic Scholar API key (if any) and that
 * the open-access sources are reachable. Never prints the key — only a
 * fingerprint you can compare against your S2 dashboard.
 *
 * Usage:  npm run check-key      (loads .env)
 * Exit 0 if usable (key valid OR running keyless with sources reachable);
 * exit 1 if a key is set but rejected, or all sources are unreachable.
 */
import 'dotenv/config';

const S2_KEY = process.env.SEMANTIC_SCHOLAR_API_KEY || '';

function fingerprint(k) {
  if (!k) return '(none)';
  return k.length > 6 ? `${k.slice(0, 2)}…${k.slice(-2)} (len ${k.length})` : `(len ${k.length})`;
}

async function timed(url, init = {}) {
  try {
    const r = await fetch(url, { ...init, signal: AbortSignal.timeout(20000) });
    return { status: r.status, ok: r.ok };
  } catch (e) {
    return {
      status: 0,
      ok: false,
      err: e?.name === 'TimeoutError' ? 'timeout' : (e?.message ?? 'error'),
    };
  }
}

let exitCode = 0;

console.log('Philosophy Papers MCP — preflight\n');

// --- Semantic Scholar key ---
console.log('Semantic Scholar API key:');
if (!S2_KEY) {
  console.log('  • not set → running KEYLESS. S2 works but rate-limits (429) on the shared pool.');
  console.log('    Optional: request a free key at https://www.semanticscholar.org/product/api');
} else {
  console.log(`  • key present, fingerprint ${fingerprint(S2_KEY)} (compare to your S2 dashboard)`);
  const url =
    'https://api.semanticscholar.org/graph/v1/paper/search?query=test&fields=title&limit=1';
  const withKey = await timed(url, {
    headers: { Accept: 'application/json', 'x-api-key': S2_KEY },
  });
  if (withKey.status === 200) {
    console.log('  • ✓ ACTIVE — S2 accepted the key (HTTP 200).');
  } else if (withKey.status === 429) {
    console.log(
      '  • ✓ valid but rate-limited right now (HTTP 429). The key was accepted; retry shortly.',
    );
  } else if (withKey.status === 403) {
    console.log('  • ✗ REJECTED (HTTP 403 Forbidden). The key is recognized but not authorized —');
    console.log(
      '      likely deactivated/rotated/expired. Re-request at the S2 API form, or confirm the',
    );
    console.log(
      '      fingerprint above matches your dashboard (a wrong character also yields 403).',
    );
    exitCode = 1;
  } else if (withKey.status === 0) {
    console.log(`  • ? could not reach S2 (${withKey.err}). Network issue, not a key verdict.`);
  } else {
    console.log(`  • ? unexpected HTTP ${withKey.status} from S2.`);
  }
}

// --- Open-access sources reachability ---
console.log('\nOpen-access sources (no key needed):');
const email =
  process.env.UNPAYWALL_EMAIL ||
  process.env.OPENALEX_EMAIL ||
  'philpapers-mcp@users.noreply.github.com';
const oa = await timed(
  `https://api.openalex.org/works?search=phenomenology&per-page=1&mailto=${email}`,
);
console.log(
  `  • OpenAlex   : ${oa.ok ? '✓ reachable' : `✗ HTTP ${oa.status}${oa.err ? ' ' + oa.err : ''}`}`,
);
const up = await timed(`https://api.unpaywall.org/v2/10.1007/s11019-014-9560-2?email=${email}`);
console.log(
  `  • Unpaywall  : ${up.ok ? '✓ reachable' : `✗ HTTP ${up.status}${up.err ? ' ' + up.err : ''}`}`,
);
const oai = await timed('https://philpapers.org/oai.pl?verb=Identify');
console.log(
  `  • PhilPapers OAI: ${oai.ok ? '✓ reachable (harvest host)' : `✗ HTTP ${oai.status} — philpapers.org/oai.pl may be Cloudflare-walled now (see DIAGNOSIS.md)`}`,
);

if (!oa.ok && !up.ok) {
  console.log('\n✗ Both OA sources unreachable — check your network.');
  exitCode = 1;
}

console.log(`\n${exitCode === 0 ? 'OK — server is usable.' : 'Action needed (see above).'}`);
process.exit(exitCode);
