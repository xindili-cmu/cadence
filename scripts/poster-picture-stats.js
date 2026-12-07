/*
 * Cadence Evidence — how often does the daily poster's picture miss? (2026-12-06)
 *
 * The picture rules (motifs.json `topic` / `not` / `population`, pictureError in
 * linkedin-poster-claims.js) were written from a handful of mismatches Cindy
 * spotted and a backtest on old copy. Nobody had a number for "how often is the
 * picture wrong, and in what way" — so every fix was a guess. This counts it from
 * what the cron already commits:
 *
 *   linkedin/<date>/poster.review.json   sources[].motifDrafted the picture the draft shipped (never edited afterwards;
 *                                                               days before the log: sources[].motif, which was
 *                                                               sometimes hand-synced, so their hand changes are lost)
 *                                        sources[].motifTries   every picture the model offered + why refused
 *                                        sources[].motifFallback the model never produced an acceptable one
 *                                        sources[].motifNamedIn where the slide names the shipped picture: claim (the
 *                                                               headline) | context | title. The check prefers the
 *                                                               headline; if hand changes pile up on pictures that
 *                                                               WERE named in the headline, keyword rules have run out.
 *                                        sources[].motifNote    (hand-written) why a person changed it
 *   linkedin/<date>/poster.day.json      the picture as published — differs from the draft's
 *                                        when a person changed it. That difference is the only
 *                                        ground truth there is: the rules passed it, a human didn't.
 *
 * Read-only, offline, pure node. Run when reviewing (every couple of weeks):
 *   node scripts/poster-picture-stats.js [SINCE=YYYY-MM-DD]
 * Days drafted before the log existed (no motifTries) are counted for hand changes
 * and repeats only.
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');

/** One day's slides, from its two JSON files (pure: no disk, so npm test can run it anywhere). */
function slidesOf(date, day, review, neutral) {
  const papers = [day.lead, ...(day.supporting || [])];
  const out = [];
  for (const s of review.sources || []) {
    const p = papers[s.slide - 1];
    const drafted = s.motifDrafted || s.motif;
    if (!p || !drafted) continue;                               // text-only days (before 2026-12-04)
    const tries = Array.isArray(s.motifTries) ? s.motifTries : null;
    out.push({
      date, slide: s.slide, title: s.title || '', drafted, published: p.motif || null,
      tracked: !!tries, tries: tries || [], fallback: !!s.motifFallback,
      neutral: neutral.has(p.motif), changedByHand: !!p.motif && p.motif !== drafted, note: s.motifNote || '', namedIn: s.motifNamedIn || (neutral.has(drafted) ? 'neutral' : null),
    });
  }
  return out;
}

function collect(root = ROOT, since = '') {
  const M = JSON.parse(fs.readFileSync(path.join(root, 'vendor', 'illustrations', 'poster', 'motifs.json'), 'utf8'));
  const neutral = new Set(Object.keys(M.motifs).filter((id) => M.motifs[id].neutral));
  const dir = path.join(root, 'linkedin');
  const slides = [];
  for (const date of fs.readdirSync(dir).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d) && d >= since).sort()) {
    try {
      const day = JSON.parse(fs.readFileSync(path.join(dir, date, 'poster.day.json'), 'utf8'));
      const review = JSON.parse(fs.readFileSync(path.join(dir, date, 'poster.review.json'), 'utf8'));
      slides.push(...slidesOf(date, day, review, neutral));
    } catch (_) { /* no poster that day */ }
  }
  return slides;
}

function summarise(slides) {
  const tracked = slides.filter((s) => s.tracked);
  const count = (xs) => xs.reduce((o, x) => { o[x] = (o[x] || 0) + 1; return o; }, {});
  const refused = tracked.flatMap((s) => s.tries.filter((t) => t.rejected).map((t) => ({ ...t, date: s.date, slide: s.slide })));
  const byDay = {};
  for (const s of slides) (byDay[s.date] = byDay[s.date] || []).push(s.published);
  const repeats = Object.entries(byDay).map(([date, ms]) => [date, Object.entries(count(ms)).filter(([, n]) => n > 1)]).filter(([, r]) => r.length);
  return {
    days: Object.keys(byDay).length, slides: slides.length, trackedSlides: tracked.length,
    firstPickAccepted: tracked.filter((s) => s.tries.length && !s.tries[0].rejected).length,
    retried: tracked.filter((s) => s.tries.length > 1).length,
    fallback: tracked.filter((s) => s.fallback).length,
    neutral: slides.filter((s) => s.neutral).length,
    namedIn: count(tracked.map((s) => s.namedIn || 'not recorded')),
    refusedByKind: count(refused.map((t) => t.rejected)),
    refusedByPicture: count(refused.map((t) => t.motif || '(none)')),
    published: count(slides.map((s) => s.published)),
    repeats,
    changedByHand: slides.filter((s) => s.changedByHand),
  };
}

function report(slides) {
  const r = summarise(slides);
  const pct = (n, d) => (d ? `${n} of ${d} (${Math.round((100 * n) / d)}%)` : `${n} of 0`);
  const top = (o, n = 8) => Object.entries(o).sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, v]) => `${k} ${v}`).join(', ') || '—';
  const L = [];
  L.push(`Poster pictures — ${r.days} day(s), ${r.slides} slide(s) with a picture; ${r.trackedSlides} have a picture log`);
  L.push('');
  L.push('The model (slides with a log)');
  L.push(`  first pick accepted     ${pct(r.firstPickAccepted, r.trackedSlides)}`);
  L.push(`  needed a retry          ${pct(r.retried, r.trackedSlides)}`);
  L.push(`  ended on the fallback   ${pct(r.fallback, r.trackedSlides)}`);
  L.push(`  shipped picture named in ${top(r.namedIn)}`);
  L.push(`  refused, by reason      ${top(r.refusedByKind)}`);
  L.push(`  refused, by picture     ${top(r.refusedByPicture)}`);
  L.push('');
  L.push('What was published (all slides)');
  L.push(`  neutral picture         ${pct(r.neutral, r.slides)}`);
  L.push(`  same picture twice/day  ${r.repeats.length} day(s)${r.repeats.length ? ': ' + r.repeats.map(([d, x]) => `${d} ${x.map(([m, n]) => `${m}×${n}`).join(' ')}`).join('; ') : ''}`);
  L.push(`  most used               ${top(r.published)}`);
  L.push('');
  L.push(`Changed by a person after the draft — the rules passed these, a human did not: ${pct(r.changedByHand.length, r.slides)}`);
  for (const s of r.changedByHand) L.push(`  ${s.date} slide ${s.slide}: ${s.drafted} → ${s.published}${s.note ? ` — ${s.note}` : ' — (no motifNote)'}${s.namedIn ? ` [draft picture was named in: ${s.namedIn}]` : ''}\n      ${s.title.slice(0, 110)}`);
  if (!r.changedByHand.length) L.push('  none');
  return L.join('\n');
}

module.exports = { slidesOf, collect, summarise, report };

if (require.main === module) console.log(report(collect(ROOT, process.argv[2] || '')));
