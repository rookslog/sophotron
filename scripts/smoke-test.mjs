#!/usr/bin/env node
/**
 * MCP stdio smoke test.
 *
 * Spawns the built server (dist/index.js) over stdio, performs the MCP
 * handshake, lists tools, and exercises a couple of real tool calls:
 *   - search_philarchive (local cache — always works offline)
 *   - search_papers      (live Semantic Scholar — may rate-limit without a key)
 *
 * Usage:  npm run build && node scripts/smoke-test.mjs
 * Exit 0 if the handshake + tools/list succeed and the local-cache search
 * returns results. Live S2 rate-limiting is reported but does NOT fail the run
 * (so this is safe to wire into CI).
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const serverEntry = resolve(__dirname, '..', 'dist', 'index.js');

const EXPECTED_TOOLS = [
  'search_papers',
  'get_paper',
  'get_citations',
  'get_references',
  'get_related',
  'get_pdf',
  'search_philarchive',
  'harvest_philarchive',
  'get_cache_stats',
  'search_openalex',
];

function firstText(result) {
  const block = result?.content?.find((c) => c.type === 'text');
  return block ? block.text : '';
}

async function main() {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverEntry],
    stderr: 'pipe',
  });
  const client = new Client({ name: 'philpapers-smoke-test', version: '1.0.0' });

  let failures = 0;
  const note = (ok, msg) => {
    console.log(`${ok ? '✓' : '✗'} ${msg}`);
    if (!ok) failures++;
  };

  await client.connect(transport);
  console.log('— Connected (initialize handshake OK)\n');

  // tools/list
  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name).sort();
  console.log(`tools/list → ${tools.length} tools:`);
  for (const t of tools) console.log(`   • ${t.name}`);
  console.log('');
  const missing = EXPECTED_TOOLS.filter((n) => !names.includes(n));
  note(
    missing.length === 0,
    `all ${EXPECTED_TOOLS.length} expected tools present` +
      (missing.length ? ` (MISSING: ${missing.join(', ')})` : ''),
  );

  // search_philarchive — local cache, deterministic
  const pa = await client.callTool({
    name: 'search_philarchive',
    arguments: { query: 'modal logic', limit: 3 },
  });
  let paCount = 0;
  try {
    paCount = JSON.parse(firstText(pa)).count ?? 0;
  } catch {}
  note(paCount > 0, `search_philarchive("modal logic") → ${paCount} cached results`);
  if (paCount > 0) {
    const sample = JSON.parse(firstText(pa)).papers[0];
    console.log(`   e.g. [${sample.id}] ${String(sample.title).slice(0, 70)}`);
  }

  // get_cache_stats — confirms caches loaded
  const stats = await client.callTool({ name: 'get_cache_stats', arguments: {} });
  let total = 0;
  try {
    total = JSON.parse(firstText(stats)).philarchive.totalRecords ?? 0;
  } catch {}
  note(total > 0, `get_cache_stats → ${total} PhilArchive records cached`);

  // search_openalex — live OpenAlex, OA-filtered (Cloudflare-free, reliable)
  const oa = await client.callTool({
    name: 'search_openalex',
    arguments: {
      query: 'epistemic injustice',
      philosophy_only: true,
      open_access_only: true,
      limit: 3,
    },
  });
  const oaText = firstText(oa);
  let oaCount = 0,
    oaFirst = null;
  try {
    const o = JSON.parse(oaText);
    oaCount = o.papers?.length ?? 0;
    oaFirst = o.papers?.[0];
  } catch {}
  note(
    oaCount > 0,
    `search_openalex("epistemic injustice", OA philosophy) → ${oaCount} results of ${(() => {
      try {
        return JSON.parse(oaText).total;
      } catch {
        return '?';
      }
    })()}`,
  );
  if (oaFirst)
    console.log(
      `   e.g. "${String(oaFirst.title).slice(0, 60)}" (${oaFirst.year ?? '?'}) oaPDF=${oaFirst.pdfUrl ? 'yes' : 'no'}`,
    );

  // get_pdf — exercises the S2 → Unpaywall → OpenAlex → PhilArchive resolver chain
  const pdf = await client.callTool({
    name: 'get_pdf',
    arguments: { paper_id: '10.1007/s11019-014-9560-2' }, // a known green-OA philosophy paper
  });
  let pdfObj = {};
  try {
    pdfObj = JSON.parse(firstText(pdf));
  } catch {}
  note(
    pdfObj.source && pdfObj.source !== 'none',
    `get_pdf(DOI) → source=${pdfObj.source ?? '?'} agentFetchable=${pdfObj.agentFetchable} ${pdfObj.pdfUrl ? '(pdf)' : pdfObj.landingPageUrl ? '(landing)' : ''}`,
  );

  // search_papers — live Semantic Scholar (rate-limit tolerant)
  const s2 = await client.callTool({
    name: 'search_papers',
    arguments: { query: 'epistemic injustice', fields_of_study: 'Philosophy', limit: 3 },
  });
  const s2text = firstText(s2);
  if (s2.isError || /rate limit|429/i.test(s2text)) {
    console.log(
      `⚠ search_papers("epistemic injustice") → live S2 rate-limited (expected without API key)`,
    );
  } else {
    let s2count = 0,
      first = null;
    try {
      const o = JSON.parse(s2text);
      s2count = o.papers?.length ?? 0;
      first = o.papers?.[0];
    } catch {}
    note(s2count > 0, `search_papers("epistemic injustice") → ${s2count} live S2 results`);
    if (first) console.log(`   e.g. "${String(first.title).slice(0, 70)}" (${first.year ?? '?'})`);
  }

  await client.close();
  console.log(
    `\n${failures === 0 ? 'SMOKE TEST PASSED' : `SMOKE TEST FAILED (${failures} check(s))`}`,
  );
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('SMOKE TEST ERROR:', err);
  process.exit(1);
});
