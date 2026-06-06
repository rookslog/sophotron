/**
 * OAI-PMH Smoke Test
 *
 * Quick validation that PhilArchive OAI-PMH harvesting works:
 * 1. Fetch recent records (from 2024)
 * 2. Count active vs deleted
 * 3. Print sample record details
 *
 * Run: npx tsx src/experiments/oai-smoke-test.ts
 */

import { harvestPhilArchive, type PhilArchiveRecord } from '../adapters/philarchive.js';

async function main() {
  console.log('=== PhilArchive OAI-PMH Smoke Test ===\n');

  // Fetch records from very recent date to find active records
  // Research showed active records appear primarily in very recent date ranges
  const fromDate = '2026-01-15';
  console.log(`Fetching records from ${fromDate}...\n`);

  const result = await harvestPhilArchive({
    from: fromDate,
  });

  if (result.error) {
    console.error('ERROR:', result.error);
    process.exit(1);
  }

  // Analyze results
  const total = result.records.length;
  const active = result.records.filter((r) => !r.deleted);
  const deleted = result.records.filter((r) => r.deleted);

  console.log(`Total records fetched: ${total}`);
  console.log(`Active records: ${active.length} (${((active.length / total) * 100).toFixed(1)}%)`);
  console.log(
    `Deleted records: ${deleted.length} (${((deleted.length / total) * 100).toFixed(1)}%)`,
  );
  console.log(`Resumption token: ${result.resumptionToken ? 'Yes (more available)' : 'No'}`);
  console.log(`Complete list size: ${result.completeListSize || 'Unknown'}`);

  // Print sample active records
  console.log('\n=== Sample Active Records ===\n');

  const samples = active.slice(0, 5);
  for (const record of samples) {
    printRecord(record);
  }

  // Validation checks
  console.log('\n=== Validation ===\n');

  const checks = [
    { name: 'Got any records', pass: total > 0 },
    { name: 'Got active records', pass: active.length > 0 },
    { name: 'Records have IDs', pass: active.every((r) => r.id) },
    { name: 'Records have titles', pass: active.every((r) => r.title) },
    { name: 'Some records have authors', pass: active.some((r) => r.authors.length > 0) },
    { name: 'Some records have years', pass: active.some((r) => r.year) },
    { name: 'Some records have abstracts', pass: active.some((r) => r.abstract) },
  ];

  let allPass = true;
  for (const check of checks) {
    const status = check.pass ? '✓' : '✗';
    console.log(`${status} ${check.name}`);
    if (!check.pass) allPass = false;
  }

  console.log('\n' + (allPass ? '✓ All checks passed!' : '✗ Some checks failed'));

  process.exit(allPass ? 0 : 1);
}

function printRecord(record: PhilArchiveRecord) {
  console.log(`ID: ${record.id}`);
  console.log(`Title: ${record.title}`);
  console.log(`Authors: ${record.authors.join(', ') || '(none)'}`);
  console.log(`Year: ${record.year || '(none)'}`);
  console.log(`Type: ${record.recordType || '(none)'}`);
  console.log(`Language: ${record.language || '(none)'}`);
  console.log(`Abstract: ${record.abstract ? record.abstract.slice(0, 100) + '...' : '(none)'}`);
  console.log(`Web URL: ${record.webUrl}`);
  console.log('---');
}

main().catch((err) => {
  console.error('Unexpected error:', err);
  process.exit(1);
});
