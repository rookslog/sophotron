/**
 * Initial PhilArchive Harvest
 *
 * Builds local cache with recent philosophy papers from PhilArchive.
 * Due to ~97% deleted records, we need to harvest a large batch to get useful papers.
 *
 * Run: npx tsx src/experiments/harvest-cache.ts
 */

import {
  harvestPhilArchive,
  loadCache,
  saveCache,
  updateCache,
  getCacheStats,
} from '../adapters/philarchive.js';

const MAX_RECORDS = 20000; // Target batch size
const FROM_DATE = '2026-01-01'; // Very recent - highest active rate

async function main() {
  console.log('=== PhilArchive Initial Harvest ===\n');
  console.log(`Target: ${MAX_RECORDS} records from ${FROM_DATE}\n`);

  const cache = loadCache();
  const initialStats = getCacheStats(cache);
  console.log(`Initial cache: ${initialStats.totalRecords} records\n`);

  let totalFetched = 0;
  let activeCount = 0;
  let resumptionToken: string | undefined;
  let batchNum = 0;

  while (totalFetched < MAX_RECORDS) {
    batchNum++;
    const result = await harvestPhilArchive({
      from: batchNum === 1 ? FROM_DATE : undefined,
      resumptionToken,
    });

    if (result.error) {
      console.error(`ERROR on batch ${batchNum}: ${result.error}`);
      break;
    }

    const batchActive = result.records.filter((r) => !r.deleted);
    totalFetched += result.records.length;
    activeCount += batchActive.length;

    // Update cache with active records
    updateCache(cache, batchActive);

    console.log(
      `Batch ${batchNum}: ${result.records.length} records, ${batchActive.length} active ` +
        `(${((batchActive.length / result.records.length) * 100).toFixed(1)}%)`,
    );

    resumptionToken = result.resumptionToken;
    if (!resumptionToken) {
      console.log('No more records available.');
      break;
    }
  }

  // Save cache
  saveCache(cache);

  const finalStats = getCacheStats(cache);
  console.log('\n=== Harvest Complete ===\n');
  console.log(`Total fetched: ${totalFetched}`);
  console.log(
    `Active records: ${activeCount} (${((activeCount / totalFetched) * 100).toFixed(1)}%)`,
  );
  console.log(`Cache size: ${finalStats.totalRecords} records`);
  console.log(`Last datestamp: ${finalStats.lastDatestamp}`);
}

main().catch((err) => {
  console.error('Harvest failed:', err);
  process.exit(1);
});
