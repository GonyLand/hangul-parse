// @summary: Reproducible benchmark runner evaluating HangulParse accuracy, latency, table preservation, and $0-on-failure billing | last-verified: 2026-12-08
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractForRag } from '../src/extractor.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = path.join(__dirname, 'fixtures');

function percentile(sortedNums, p) {
  if (sortedNums.length === 0) return 0;
  const idx = Math.min(sortedNums.length - 1, Math.ceil((p / 100) * sortedNums.length) - 1);
  return sortedNums[idx];
}

async function main() {
  const manifestPath = path.join(FIXTURES_DIR, 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    throw new Error('FIXTURE_MANIFEST_MISSING: run `npm run benchmark:generate` first');
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

  const rows = [];
  const validLatencies = [];
  let keywordTotal = 0;
  let keywordMatched = 0;
  let mergedExpected = 0;
  let mergedPreserved = 0;
  let negativeCount = 0;
  let negativeZeroCharged = 0;
  let allPassed = true;

  for (const fx of manifest.fixtures) {
    const filePath = path.join(FIXTURES_DIR, fx.fileName);
    const res = await extractForRag({ filePath, maxChunkChars: 1200, overlapChars: 120 });

    const statusOk = res.status === fx.expectedStatus;
    const chargeOk = res.chargeable === fx.expectedChargeable;
    const errorCodeOk = fx.expectedErrorCode ? res.error?.code === fx.expectedErrorCode : true;

    let kwHits = 0;
    for (const kw of fx.expectedKeywords || []) {
      keywordTotal++;
      if (res.markdown.includes(kw)) {
        keywordMatched++;
        kwHits++;
      }
    }

    let tablesOk = true;
    if (fx.expectedStatus === 'ok') {
      validLatencies.push(res.elapsed_ms);
      if (typeof fx.expectedTables === 'number' && res.tables.length !== fx.expectedTables) tablesOk = false;
      if (typeof fx.expectedMergedTables === 'number') {
        mergedExpected += fx.expectedMergedTables;
        const foundMerged = res.tables.filter((t) => t.hasMergedCells).length;
        mergedPreserved += Math.min(fx.expectedMergedTables, foundMerged);
        if (foundMerged !== fx.expectedMergedTables) tablesOk = false;
      }
      if (typeof fx.expectedMinPages === 'number' && res.page_count < fx.expectedMinPages) tablesOk = false;
      if (typeof fx.expectedExtraPages === 'number' && res.pricing_events.extra_pages !== fx.expectedExtraPages) tablesOk = false;
    } else {
      negativeCount++;
      if (res.chargeable === false && res.pricing_events.estimated_usd === 0) {
        negativeZeroCharged++;
      }
    }

    const passed = statusOk && chargeOk && errorCodeOk && tablesOk && kwHits === (fx.expectedKeywords || []).length;
    if (!passed) allPassed = false;

    rows.push({
      fileName: fx.fileName,
      format: res.format || fx.format,
      expectedStatus: fx.expectedStatus,
      actualStatus: res.status,
      elapsedMs: res.elapsed_ms,
      pages: res.page_count,
      tables: res.tables.length,
      chunks: (res.chunks || []).length,
      chargeable: res.chargeable,
      estimatedUsd: res.pricing_events.estimated_usd,
      keywordRecall: fx.expectedKeywords.length > 0 ? `${kwHits}/${fx.expectedKeywords.length}` : 'N/A',
      passed,
    });
  }

  validLatencies.sort((a, b) => a - b);
  const summary = {
    runAt: new Date().toISOString(),
    totalFixtures: rows.length,
    passedCount: rows.filter((r) => r.passed).length,
    allPassed,
    keywordRecallPct: keywordTotal > 0 ? Number(((keywordMatched / keywordTotal) * 100).toFixed(2)) : 100,
    mergedTablePreservationPct: mergedExpected > 0 ? Number(((mergedPreserved / mergedExpected) * 100).toFixed(2)) : 100,
    negativeZeroChargePct: negativeCount > 0 ? Number(((negativeZeroCharged / negativeCount) * 100).toFixed(2)) : 100,
    medianLatencyMs: percentile(validLatencies, 50),
    p95LatencyMs: percentile(validLatencies, 95),
    rows,
  };

  fs.writeFileSync(path.join(__dirname, 'results.json'), JSON.stringify(summary, null, 2) + '\n', 'utf8');

  const md = [
    '# HangulParse Reproducible Benchmark Results',
    '',
    `- **Run timestamp**: \`${summary.runAt}\``,
    `- **Pass rate**: **${summary.passedCount}/${summary.totalFixtures}** (${summary.allPassed ? '100% PASS' : 'FAILED'})`,
    `- **Keyword & numeric recall**: **${summary.keywordRecallPct}%**`,
    `- **Merged-cell table (\`colSpan\`/\`rowSpan\`) preservation**: **${summary.mergedTablePreservationPct}%**`,
    `- **Fail-closed \`$0\` billing on encrypted/corrupt docs**: **${summary.negativeZeroChargePct}%**`,
    `- **Native extraction latency**: median **${summary.medianLatencyMs} ms**, p95 **${summary.p95LatencyMs} ms**`,
    '',
    '| Fixture | Format | Status | Pages | Tables | RAG Chunks | Latency | PPE Cost | Recall | Pass |',
    '|---|---|---|---:|---:|---:|---:|---:|---:|:---:|',
    ...rows.map(
      (r) =>
        `| \`${r.fileName}\` | ${r.format} | ${r.actualStatus} | ${r.pages} | ${r.tables} | ${r.chunks} | ${r.elapsedMs}ms | $${r.estimatedUsd.toFixed(3)} | ${r.keywordRecall} | ${r.passed ? 'PASS' : 'FAIL'} |`
    ),
    '',
  ].join('\n');

  fs.writeFileSync(path.join(__dirname, 'RESULTS.md'), md, 'utf8');
  console.log(JSON.stringify({ ok: summary.allPassed, passed: `${summary.passedCount}/${summary.totalFixtures}`, medianMs: summary.medianLatencyMs, p95Ms: summary.p95LatencyMs, keywordRecallPct: summary.keywordRecallPct, mergedTablePreservationPct: summary.mergedTablePreservationPct }));
  process.exit(summary.allPassed ? 0 : 1);
}

main().catch((err) => {
  console.error(err?.message || String(err));
  process.exit(1);
});
