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
import { dirname, resolve, join } from 'node:path';
import os from 'node:os';
import fs from 'node:fs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const serverEntry = resolve(__dirname, '..', 'dist', 'index.js');

// Isolate the live download_paper check from the developer's / CI runner's real
// ~/.arxiv-mcp-server/papers library: the spawned server is pointed here, and it
// is removed on exit. Module-scoped so the top-level catch can clean up too.
let smokeStorageDir;
const cleanupSmokeStorage = () => {
  if (!smokeStorageDir) return;
  try {
    fs.rmSync(smokeStorageDir, { recursive: true, force: true });
  } catch {
    /* best-effort */
  }
};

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
  'browse_taxonomy',
  'category_papers',
  'download_paper',
  'read_paper',
  'library_add',
  'library_remove',
  'library_list',
  'recommend',
];

function firstText(result) {
  const block = result?.content?.find((c) => c.type === 'text');
  return block ? block.text : '';
}

async function main() {
  smokeStorageDir = fs.mkdtempSync(join(os.tmpdir(), 'philpapers-smoke-'));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverEntry],
    stderr: 'pipe',
    // Inherit the parent env (so .env-derived keys still reach the server) but
    // redirect paper storage to the throwaway dir for this run.
    env: { ...process.env, ARXIV_MCP_STORAGE_PATH: smokeStorageDir },
  });
  const client = new Client({ name: 'philpapers-smoke-test', version: '1.0.0' });

  let failures = 0;
  const note = (ok, msg) => {
    console.log(`${ok ? '✓' : '✗'} ${msg}`);
    if (!ok) failures++;
  };
  // Live third-party API checks are informational in CI (a transient upstream
  // hiccup shouldn't block a Dependabot PR); deterministic checks — handshake,
  // tools/list, local cache, taxonomy — still gate. Run locally for hard checks.
  const liveSoft = process.env.CI === 'true' || process.env.SMOKE_SKIP_LIVE === 'true';
  const liveNote = (ok, msg) =>
    liveSoft
      ? console.log(
          `${ok ? '✓' : 'ℹ'} ${msg}${ok ? '' : ' (live API unavailable — soft-skipped in CI)'}`,
        )
      : note(ok, msg);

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

  // browse_taxonomy — local cached PhilPapers taxonomy, deterministic
  const tax = await client.callTool({ name: 'browse_taxonomy', arguments: {} });
  let taxTotal = 0,
    taxTop = 0,
    topCategoryId = null,
    topCategoryName = null;
  try {
    const o = JSON.parse(firstText(tax));
    taxTotal = o.totalCategories ?? 0;
    taxTop = o.topLevel?.length ?? 0;
    // Pick the first NON-misc top-level area: a "*, Misc" catch-all is now flagged
    // low-confidence (PR #20 codex), so it would not demonstrate the distinct case.
    const isMisc = (n) => /(^|,\s*)misc(ellaneous)?$/i.test(String(n || '').trim());
    const top = (o.topLevel ?? []).find((c) => !isMisc(c?.name)) ?? o.topLevel?.[0] ?? null;
    topCategoryId = top?.id ?? null;
    topCategoryName = top?.name ?? null;
  } catch {}
  note(
    taxTotal > 0 && taxTop > 0,
    `browse_taxonomy → ${taxTop} top-level areas of ${taxTotal} categories`,
  );

  // category_papers — coarse-atlas check (Phase B2). A top-level area is the
  // maximally-distinct case where name-bootstrap should infer a confident region.
  // SOFT: needs live Semantic Scholar (search + batch embeddings), so it never
  // hard-fails CI; the assertion is RELATIVE (a non-empty region, confidence
  // surfaced), never an absolute-cosine threshold (spec §3, anisotropy).
  if (topCategoryId) {
    const cp = await client.callTool({
      name: 'category_papers',
      arguments: { category_id: topCategoryId, limit: 5 },
    });
    let cpObj = {};
    try {
      cpObj = JSON.parse(firstText(cp));
    } catch {}
    const cpOk = (cpObj.papers?.length ?? 0) > 0 && typeof cpObj.confidence === 'string';
    liveNote(
      cpOk,
      `category_papers("${topCategoryName}") → ${cpObj.papers?.length ?? 0} papers, confidence=${cpObj.confidence ?? '?'}, coverage=${cpObj.coverage ? `${cpObj.coverage.embedded}/${cpObj.coverage.considered}` : '?'}`,
    );
    if (cpOk) {
      const top = cpObj.papers[0];
      console.log(
        `   e.g. "${String(top.title).slice(0, 60)}" (infl=${top.influentialCitationCount ?? '?'}, proxRank=${top.proximityRank})`,
      );
    }
  } else {
    console.log('ℹ category_papers check skipped (no top-level category id surfaced)');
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
  liveNote(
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
  liveNote(
    pdfObj.source && pdfObj.source !== 'none',
    `get_pdf(DOI) → source=${pdfObj.source ?? '?'} agentFetchable=${pdfObj.agentFetchable} ${pdfObj.pdfUrl ? '(pdf)' : pdfObj.landingPageUrl ? '(landing)' : ''}`,
  );

  // download_paper → read_paper — exercises OA fetch → unpdf extract → store → read.
  // SOFT: depends on a live OA host serving fetchable PDF bytes, so it never hard-fails.
  const dl = await client.callTool({
    name: 'download_paper',
    arguments: { paper_id: '10.1007/s11019-014-9560-2' },
  });
  let dlObj = {};
  try {
    dlObj = JSON.parse(firstText(dl));
  } catch {}
  if (dlObj.paper_id && dlObj.storedPath) {
    liveNote(
      dlObj.charCount > 0,
      `download_paper(DOI) → stored ${dlObj.charCount} chars as "${dlObj.paper_id}" (source=${dlObj.source})`,
    );
    const rd = await client.callTool({
      name: 'read_paper',
      arguments: { paper_id: dlObj.paper_id, max_chars: 200 },
    });
    let rdObj = {};
    try {
      rdObj = JSON.parse(firstText(rd));
    } catch {}
    liveNote(
      rdObj.totalChars > 0 && rdObj.returnedChars >= 0,
      `read_paper("${dlObj.paper_id}") → ${rdObj.returnedChars}/${rdObj.totalChars} chars (hasMore=${rdObj.hasMore})`,
    );
  } else {
    console.log(
      `ℹ download_paper(DOI) → ${dlObj.unavailable ? 'not agent-fetchable' : 'no fetchable PDF'} (soft-skipped): ${String(dlObj.message ?? dlObj.error ?? '').slice(0, 80)}`,
    );
    // read_paper on a missing id must still return the drop-in "download first" error.
    const rdMiss = await client.callTool({
      name: 'read_paper',
      arguments: { paper_id: 'smoke-nonexistent-paper' },
    });
    let rdMissObj = {};
    try {
      rdMissObj = JSON.parse(firstText(rdMiss));
    } catch {}
    note(
      typeof rdMissObj.error === 'string' && /download_paper/.test(rdMissObj.error),
      `read_paper(missing) → returns "download first" error`,
    );
  }

  // search_papers — Semantic Scholar with automatic OpenAlex fallback on 429
  const s2 = await client.callTool({
    name: 'search_papers',
    arguments: { query: 'epistemic injustice', fields_of_study: 'Philosophy', limit: 3 },
  });
  const s2text = firstText(s2);
  let s2obj = {};
  try {
    s2obj = JSON.parse(s2text);
  } catch {}
  if (s2.isError) {
    console.log(`⚠ search_papers → both S2 and OpenAlex unavailable: ${s2text.slice(0, 80)}`);
  } else {
    const n = s2obj.papers?.length ?? 0;
    const fellBack =
      s2obj.source === 'openalex' ? ' [S2 rate-limited → fell back to OpenAlex]' : '';
    liveNote(
      n > 0,
      `search_papers("epistemic injustice") → ${n} results (source=${s2obj.source})${fellBack}`,
    );
    if (s2obj.papers?.[0]) console.log(`   e.g. "${String(s2obj.papers[0].title).slice(0, 70)}"`);
  }

  await client.close();
  cleanupSmokeStorage();
  console.log(
    `\n${failures === 0 ? 'SMOKE TEST PASSED' : `SMOKE TEST FAILED (${failures} check(s))`}`,
  );
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('SMOKE TEST ERROR:', err);
  cleanupSmokeStorage();
  process.exit(1);
});
