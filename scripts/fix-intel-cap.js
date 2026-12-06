#!/usr/bin/env node
/**
 * fix-intel-cap.js — one-off data repair (2026-12-06).
 *
 * news.json carried an intel row (tags[0] = news) at curatedScore 80: the carry
 * path restored its archived score from when it was still tagged research, after
 * the intel cap had already run. pipeline-gates L5 caught it — and because every
 * cron workflow runs npm test BEFORE refreshing, the cron that would self-heal the
 * row can't run until the row is fixed. The code fix is in news-refresh.js (cap
 * re-applied after the carry restore); this caps what is already in news.json.
 *
 * Predicate and cap are IMPORTED from lane.js, not re-implemented.
 * No LLM, no network. Idempotent — a second pass finds nothing.
 * Run it LOCALLY and commit news.json promptly (cron-owned file).
 *
 *   DRY_RUN=true node scripts/fix-intel-cap.js   # report only
 *   node scripts/fix-intel-cap.js                # apply
 */
const fs = require('fs');
const path = require('path');
const { isIntel, INTEL_SCORE_CAP } = require('./lane');

const DRY = process.env.DRY_RUN === 'true';
const FILE = path.join(__dirname, '..', 'news.json');
const feed = JSON.parse(fs.readFileSync(FILE, 'utf8'));
const over = (feed.items || []).filter((i) => isIntel(i) && i.curatedScore > INTEL_SCORE_CAP);
for (const i of over) {
  console.log(`  ${i.curatedScore} → ${INTEL_SCORE_CAP}  ${(i.title || '').slice(0, 80)}`);
  if (!DRY) i.curatedScore = INTEL_SCORE_CAP;
}
if (!over.length) console.log('fix-intel-cap: nothing to fix');
else if (DRY) console.log(`fix-intel-cap: ${over.length} row(s) would be capped (DRY_RUN)`);
else {
  fs.writeFileSync(FILE, JSON.stringify(feed, null, 2));   // same bytes as news-refresh writes (no trailing newline)
  console.log(`fix-intel-cap: capped ${over.length} row(s) in news.json`);
}
