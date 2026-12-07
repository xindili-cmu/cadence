/*
 * Cadence Evidence — draft the daily poster's AUTHORED copy (claim + context)
 * and write linkedin/<date>/poster.day.json for linkedin-poster.js.
 *
 * Why an LLM step: the poster handoff (design_handoff_daily_poster, 2026-09-22)
 * makes `claim` the single most important field and bans raw article titles in
 * it — "a raw title is jargon-first and makes the poster a content dump". The
 * edition JSON has no such field, so it has to be written. Cindy's decision
 * (2026-09-22): the cron DRAFTS, she REVIEWS before publishing. Nothing here
 * publishes; the draft is committed with the rest of linkedin/<date>/ and the
 * morning task shows it to her.
 *
 * Papers: the SAME five as the post text (topItems from linkedin-brief.js —
 * evidence lane, per-journal cap), in the same order; #1 is the lead.
 *
 * Non-negotiables, enforced in code (not just asked of the model):
 *   - no number may appear in claim/context unless it appears in that paper's
 *     own title/summary/reason text (handoff rule 1: never fabricate study data)
 *   - study-design words (RCT, cohort, meta-analysis, …) only if the source says so
 *   - claim may not be (near-)copy of the raw title
 *   - lengths, middot ban, font glyph coverage — shared with the renderer
 *     (validateDay in linkedin-poster.js), so draft and render can't disagree
 *   - journal resolved via journal-short.js (≤34, never truncated); unresolvable → fail
 * One retry with the violations fed back; still bad → fail loudly and write
 * linkedin/<date>/POSTER-FAILED.txt so the morning task sees it (a non-blocking
 * CI step must not mean a silent one).
 *
 * Illustration (2026-12-04): the same reply also picks one `motif` per paper
 * from the closed list in vendor/illustrations/poster/motifs.json. It travels
 * in the same object as that paper's claim (aligned by "i", like the copy), so
 * it can't drift onto another slide. An unknown/missing pick is NOT a rule
 * violation worth a retry — it falls back (fallbackMotif) and poster.review.json
 * marks it `motifFallback: true` for the morning review.
 * Picture vs text (2026-12-06): every pick is checked by pictureError() — the
 * slide's own words or the paper's title must name what the picture shows
 * (motifs.json `topic` / `not`), and people pictures must fit the paper's
 * population. A failed pick is retried; the fallback goes through the same check
 * (specialty default if it passes, else the neutral picture), so nothing reaches
 * the slide unchecked. Same day, two more rules: headline first (a picture named
 * only in the context or title loses to one the claim names) and no treatment
 * picture for the comparator or for a treatment the claim says did not help.
 * Picture log (2026-12-06): poster.review.json records, per slide, every picture
 * the model offered and why it was refused (`motifTries`), next to the drafted
 * `motifDrafted` (what the draft shipped — never edited afterwards). If a person
 * later changes the picture in poster.day.json, write why in that slide's
 * `motifNote`. `node scripts/poster-picture-stats.js` counts it all.
 *
 * Review state lives in linkedin/<date>/poster.review.json (the day.json itself
 * must stay schema-exact): status "draft" | "approved". An approved day is never
 * overwritten by a re-run (manual dispatch) unless FORCE=1.
 *
 * Usage:
 *   node scripts/linkedin-poster-claims.js [YYYY-MM-DD]
 * Needs the same LLM env as the other cron LLM steps (LLM_PROVIDER + key).
 * Cannot run in the Cowork sandbox (no route to the LLM APIs).
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const DAILY_DIR = path.join(ROOT, 'briefs', 'daily');
const N_PAPERS = 5;

const { topItems } = require('./linkedin-brief');
const { shortJournal } = require('./journal-short');
const { loadTaxonomy, validateDay, loadMotifs } = require('./linkedin-poster');

const JOURNAL_AGGREGATORS = new Set(['pubmed', 'exa', 'google scholar']);

const DESIGN_TERMS = [
  [/\brandomi[sz]ed\b|\bRCTs?\b|\bcontrolled trial/i, /randomi[sz]ed|\bRCT|controlled trial/i],
  [/\bmeta-?analys[ie]s\b/i, /meta-?analys/i],
  [/\bsystematic review/i, /systematic review/i],
  [/\bscoping review/i, /scoping review/i],
  [/\bumbrella review/i, /umbrella review/i],
  [/\bcohort\b/i, /cohort/i],
  [/\bcross-?sectional\b/i, /cross-?sectional/i],
  [/\bcase (report|series)\b/i, /case (report|series)/i],
  [/\bcase-?control\b/i, /case-?control/i],
  [/\bqualitative\b/i, /qualitative/i],
  [/\bmixed-?methods?\b/i, /mixed-?method/i],
  [/\bpilot\b/i, /pilot/i],
  [/\bfeasibility\b/i, /feasib/i],
  [/\bdelphi\b/i, /delphi/i],
  [/\bprotocol\b/i, /protocol/i],
  [/\bcrossover\b/i, /cross-?over/i],
];

const decode = (s) => String(s == null ? '' : s)
  .replace(/&#x([0-9a-fA-F]+);/g, (_, x) => String.fromCodePoint(parseInt(x, 16)))
  .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
  .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<')
  .replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
  .replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();

// Models sometimes wrap copy in markdown ("_Why this matters: …_", "*Why this
// matters*:" — 2026-10-13/10-22/12-03 shipped them). The canvas prints them
// literally, and neither character belongs in poster copy, so drop them.
const cleanCopy = (s) => decode(s).replace(/[*_]+/g, '').replace(/\s+/g, ' ').trim();

const sourceText = (it) => decode([it.title, it.summary, it.curatedReasonEn, it.limitationEn].filter(Boolean).join(' '));
const words = (s) => new Set(String(s).toLowerCase().replace(/[^a-z0-9\s-]/g, ' ').split(/\s+/).filter((w) => w.length > 2));

/** Content rules the renderer can't know about (it never sees the source). */
function checkAgainstSource(copy, it) {
  const errs = [];
  const src = sourceText(it);
  const srcNums = new Set((src.match(/\d+(?:\.\d+)?/g) || []));
  for (const k of ['claim', 'context']) {
    const v = copy[k] || '';
    for (const n of v.match(/\d+(?:\.\d+)?/g) || []) {
      if (!srcNums.has(n)) errs.push(`${k} contains the number "${n}", which is not in the source text — never add numbers`);
    }
    for (const [inCopy, inSrc] of DESIGN_TERMS) {
      const m = v.match(inCopy);
      if (m && !inSrc.test(src)) errs.push(`${k} says "${m[0]}" but the source never states that study design`);
    }
  }
  // containment, not Jaccard: a claim that is a title PREFIX has low Jaccard
  // (the title is longer) but is still a scraped title.
  const tw = words(decode(it.title)), cw = words(copy.claim || '');
  const share = cw.size ? [...cw].filter((w) => tw.has(w)).length / cw.size : 0;
  if (cw.size >= 4 && share >= 0.75) errs.push(`claim reuses the raw title (${Math.round(share * 100)}% of its words come from it) — rewrite it as a plain-language clinical claim`);
  // Is this copy about THIS paper at all? (2026-11-18: paper 1 shipped with paper
  // 2's claim — every other rule passed.) Backtest over 35 editions: genuine copy
  // scores >= 0.53, copy paired with the wrong paper <= 0.54 only for same-topic
  // neighbours and 0.00-0.08 for the two real mix-ups; 0.35 separates them.
  const pe = pictureError(copy.motif, it, copy);
  if (pe) errs.push(pe);
  const rel = relevance(copy, it);
  if (rel != null && rel < MIN_RELEVANCE) errs.push(`claim/context do not match this paper's title or summary (only ${Math.round(rel * 100)}% of their key words appear there) — you may have written another paper's copy here; rewrite it from THIS paper's text`);
  return errs;
}

/**
 * People pictures carry an age and sex (motifs.json `population`). 2026-12-05/06 shipped an
 * older-adults paper under a young man lifting, a male cohort under a woman running, and a
 * burns cohort (no children anywhere in the text) under a parent and child. The prompt already
 * said "children" for child; the model picked it anyway when nothing else fitted — so check it.
 * Message starts with `motif "` — main() uses that to tell picture errors from copy errors.
 */
const KIDS = 'child|adolesc|paediatric|pediatric|youth|juvenile|school|\\bteen|cerebral palsy|infant|toddler|\\bboys?\\b|\\bgirls?\\b|\\bkids?\\b';
function populationProblem(motif, it) {
  const m = motif && loadMotifs().motifs[motif];
  const pop = m && m.population;
  if (!pop) return null;
  const src = sourceText(it);
  const re = (x) => new RegExp(x, 'i');
  if (pop.needs && !re(pop.needs).test(src)) return { kind: 'population-not-stated', message: `motif "${motif}" shows ${pop.who}, but this paper's text never says its participants are — pick a picture of the body region, condition or activity instead (or clinician when nothing else fits)` };
  if (pop.clashes) {
    const hit = src.match(re(pop.clashes));
    if (hit && !(pop.unless && re(pop.unless).test(src))) return { kind: 'population-clash', message: `motif "${motif}" shows ${pop.who}, but this paper is about "${hit[0]}" — pick a picture that does not contradict the paper's population` };
  }
  // an adult on a paper about children: judged on the title only — summaries mention
  // "children" in passing, titles name the population
  if (pop.adult) {
    const hit = decode(it.title).match(re(KIDS));
    if (hit) return { kind: 'adult-on-children', message: `motif "${motif}" shows ${pop.who} (an adult), but this paper is about "${hit[0]}" — pick child, a body region or clinician` };
  }
  return null;
}
const populationError = (motif, it) => (populationProblem(motif, it) || {}).message || null;

/**
 * Does the picture show something this slide is about? (2026-12-06)
 * Only people pictures were checked until now, so a phone could sit above a strength-training
 * trial (12-06 slide 3) and the specialty default (a knee for any orthopaedic paper, a massage
 * for any manual-therapy one) went out unchecked. Now every picture except the neutral one must
 * be NAMED by what the reader sees — claim or context — or by the paper's title (motifs.json
 * `topic`; the summary doesn't count: it mentions many things the slide isn't about), and must
 * not hit its `not` words (forearm electrodes on an ear-stimulation paper). Then the population check.
 */
/** topic / not / population — the checks that look at one picture on its own. */
function basicProblem(motif, it, copy) {
  const m = motif && loadMotifs().motifs[motif];
  if (!m) return null;                                   // unknown pick → fallbackMotif, not an error
  const re = (x) => new RegExp(x, 'i');
  const head = decode([it.title, (copy || {}).claim, (copy || {}).context].filter(Boolean).join(' . '));
  if (!m.neutral) {
    if (![].concat(m.topic || []).every((t) => re(t).test(head))) return { kind: 'not-named', message: `motif "${motif}" shows ${m.label}, but neither your claim, your context nor the paper's title is about that — pick a picture of something they name, or clinician when nothing fits` };
    const hit = m.not && head.match(re(m.not));
    if (hit) return { kind: 'ruled-out', message: `motif "${motif}" shows ${m.label}, which is wrong for "${hit[0]}" — pick the body region, condition or population instead, or clinician` };
  }
  return populationProblem(motif, it);
}

/**
 * Where the slide names what the picture shows: 'claim' (the big headline), 'context' (the small
 * line under it) or 'title' (the paper's title — not printed on the slide). null when nothing
 * names it, and for the neutral picture or an unknown id. Judged on the picture's subject, i.e. the first `topic` entry.
 */
function namedIn(motif, it, copy) {
  const m = motif && loadMotifs().motifs[motif];
  if (!m || m.neutral) return null;
  const t = new RegExp([].concat(m.topic)[0], 'i');
  if (t.test(decode((copy || {}).claim || ''))) return 'claim';
  if (t.test(decode((copy || {}).context || ''))) return 'context';
  return t.test(decode(it.title || '')) ? 'title' : null;         // null: the slide and the title never name it
}

// "… over X", "… than X", "X vs Y": what follows is the comparator, the side the claim is NOT recommending.
const COMPARATOR = /\b(?:over|than|versus|vs\.?|rather than|instead of|compared (?:with|to))\b/i;
// The claim says the thing named before it did not (clearly) help. "not inferior" is good news, so it is not here.
const NO_BENEFIT = /\b(?:no (?:extra |additional |added |clear |significant |real )?(?:benefit|effect|advantage|gain)s?|no better|not (?:be )?(?:superior|better|more effective|effective|recommended|first-line)|negligible|ineffective|little (?:benefit|effect)|(?:does not|doesn't|do not|don't|did not|didn't|fails? to) (?:improve|help|reduce|work|add))\b/i;

/**
 * A treatment picture says "this treatment, and it is what the slide is for" (2026-12-06). It is
 * wrong when the headline names that treatment only as the comparator ("consider acupuncture and
 * exercise OVER manual therapy" under a massage) or says it did not help ("motor control exercise
 * is NOT SUPERIOR to …"). A picture cannot say "not" or "less than". Body-region and population
 * pictures are unaffected: the knee is still the knee whichever arm won.
 * Deliberately narrow, position-based and keyword-based — "X and Y yield similar gains" and
 * "X beats Y" keep X's picture. It will miss rephrasings; the picture log shows how many.
 */
function stanceProblem(motif, copy) {
  const m = motif && loadMotifs().motifs[motif];
  if (!m || !m.treatment) return null;
  const claim = decode((copy || {}).claim || '');
  const t = new RegExp([].concat(m.topic)[0], 'i');
  const at = claim.search(t);
  if (at < 0) return null;                               // not in the headline: the headline rule deals with it
  const cmp = claim.search(COMPARATOR);
  if (cmp >= 0 && at > cmp) return { kind: 'comparator', message: `motif "${motif}" shows ${m.label}, but your claim names that only as what something else is compared against ("${claim.slice(cmp, cmp + 40).trim()}…") — show what the claim recommends, or the body region or population` };
  const neg = claim.match(NO_BENEFIT);
  if (neg && at < neg.index) return { kind: 'no-benefit', message: `motif "${motif}" shows ${m.label}, but your claim says it did not help ("${neg[0]}") — a picture cannot say "not": show the body region or population instead` };
  return null;
}

/**
 * Is this the right picture for this slide? basicProblem (does it show something the slide is
 * about, for the right people) → stanceProblem (not the losing or unhelpful treatment) → the
 * headline rule (2026-12-06): the reader sees one big picture over one big sentence, so the
 * picture should be of something THAT sentence names. A picture named only in the small context
 * line or in the paper's title is refused when another picture that passes is named in the claim
 * itself — "mentioned somewhere" is not "what the slide is about". When the claim names nothing
 * drawable, the context- or title-level picture stays allowed, so this adds no neutral slides.
 * (Backtest on 229 past slides: 69% had two or more pictures that passed the basic check; of 19
 * real picks, the 4 not named in their headline included both that had been questioned.)
 */
function pictureProblem(motif, it, copy) {
  const M = loadMotifs().motifs;
  const own = basicProblem(motif, it, copy) || stanceProblem(motif, copy);
  if (own || !M[motif] || M[motif].neutral) return own;
  const where = namedIn(motif, it, copy);
  if (where !== 'claim') {
    const better = Object.keys(M).filter((id) => id !== motif && !M[id].neutral && namedIn(id, it, copy) === 'claim' && !basicProblem(id, it, copy) && !stanceProblem(id, copy));
    if (better.length) return { kind: 'off-headline', message: `motif "${motif}" shows ${M[motif].label}, which only the ${where === 'context' ? 'context line' : "paper's title"} mentions — your claim itself names ${better.slice(0, 4).join(' / ')}: pick one of those` };
  }
  return null;
}
/** The message for the model (and the tests); `pictureProblem` also carries the `kind` the picture log records. */
const pictureError = (motif, it, copy) => (pictureProblem(motif, it, copy) || {}).message || null;

/**
 * The picture when the model's pick is missing, unknown or still wrong after the retries.
 * Not the specialty default any more (2026-12-06: a knee for every orthopaedic paper, a woman
 * running for every sports one). Of the pictures that PASS pictureError for this slide, take the
 * one the reader meets first — named earliest in the claim, then the context, then the title
 * (ties: the longer match, then the more specific picture); if none passes, the neutral picture
 * (motifs.json `fallback`).
 */
function fallbackMotif(it, copy) {
  const M = loadMotifs();
  const text = decode([(copy || {}).claim, (copy || {}).context, it.title].filter(Boolean).join(' . '));
  let best = null, key = null;
  for (const [id, m] of Object.entries(M.motifs)) {
    if (m.neutral || pictureError(id, it, copy)) continue;
    const topics = [].concat(m.topic);
    const hit = text.match(new RegExp(topics[0], 'i'));
    if (!hit) continue;
    // earliest mention wins; at the same spot the longer match ("cerebral palsy" over "cerebral"),
    // then the more specific picture (two conditions over one: cpwalker over child)
    const k = [hit.index, -hit[0].length, -topics.length];
    const d = key ? k.findIndex((v, n) => v !== key[n]) : 0;          // first place the two keys differ (-1: identical → keep the earlier motif)
    if (!key || (d >= 0 && k[d] < key[d])) { best = id; key = k; }
  }
  return best || M.fallback;
}
const isPictureError = (e) => /^paper \d+ motif "/.test(e);

const MIN_RELEVANCE = 0.35;
const STOP = new Set('this that with from were was are have has had study studies patients patient may can could should would into than then them they their there these those what when which while who why how for the and but not out about after before between during more most less also only over under such very been being does did its use used using among across within without looked explored examined found shows show showed help helps improve improves improved consider matters adults people care'.split(' '));
const stems = (s) => new Set(decode(s).toLowerCase().replace(/[^a-z0-9\s-]/g, ' ').split(/[\s-]+/).filter((w) => w.length > 3 && !STOP.has(w)).map((w) => w.slice(0, 5)));
/** Share of the copy's key words that occur in the paper's own source text (null = too short to judge). */
function relevance(copy, it) {
  const c = stems(`${copy.claim || ''} ${copy.context || ''}`);
  if (c.size < 3) return null;
  const s = stems(sourceText(it));
  return [...c].filter((w) => s.has(w)).length / c.size;
}

/**
 * Map the model's reply onto the papers STRICTLY by its "i" number. Never fall
 * back to array position: when a reply omits paper 1, position 0 holds paper 2's
 * copy and the lead silently gets another paper's claim (2026-09-25, 2026-11-18).
 */
function alignCopies(got, n) {
  const errs = [];
  const fresh = Array.from({ length: n }, (_, k) => {
    const hits = (Array.isArray(got) ? got : []).filter((p) => p && Number(p.i) === k + 1);
    if (hits.length === 1) return hits[0];
    errs.push(`paper ${k + 1} ${hits.length ? `was returned ${hits.length} times` : 'is missing from your reply'} — return every paper exactly once with its own "i" number`);
    return {};
  });
  return { fresh, errs };
}

/** No two papers may carry the same claim or context. */
function duplicateErrors(copies) {
  const errs = [];
  const norm = (s) => decode(s).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  for (const k of ['claim', 'context']) {
    for (let a = 0; a < copies.length; a++) for (let b = a + 1; b < copies.length; b++) {
      const x = norm((copies[a] || {})[k]), y = norm((copies[b] || {})[k]);
      if (x && x === y) {
        errs.push(`paper ${a + 1} ${k} is identical to paper ${b + 1}'s — each paper needs its own ${k}, written from its own text`);
        errs.push(`paper ${b + 1} ${k} is identical to paper ${a + 1}'s — each paper needs its own ${k}, written from its own text`);
      }
    }
  }
  return errs;
}

function resolveJournal(it) {
  const raw = decode(it.journal || '');
  if (!raw) {
    const src = decode(it.source || '');
    if (!src || JOURNAL_AGGREGATORS.has(src.toLowerCase())) throw new Error(`no journal for "${decode(it.title).slice(0, 70)}" (source "${src}") — can't print an aggregator as the venue`);
    return src;                       // preprint servers etc. (medRxiv) — the real venue
  }
  const r = shortJournal(raw);
  if (!r.ok) throw new Error(`journal "${raw}" (${raw.length} chars) has no ≤34 short name — add it to sources.json or journals.json aliases (see journal-short.js); never truncate`);
  return r.short;
}

const motifMenu = () => Object.entries(loadMotifs().motifs).map(([id, m]) => `  ${id}: ${m.use}`).join('\n');

const SYSTEM = `You write the copy for a daily LinkedIn poster that summarises physical-therapy / rehabilitation research for practising clinicians.
For each paper you get its raw title, summary and curator note. Write:
- "claim": ONE sentence (paper 1: AT MOST 80 characters; papers 2-5: AT MOST 90 characters; spaces count, hard limit, count them, shorter is better) a clinician can act on or would stop scrolling for. Plain language, lead with the clinical point, not the jargon. It must NOT restate the title. It may be a question if the paper asks one and does not answer it.
- "context": ONE sentence (max 200 characters), italic "why this matters": what the study actually looked at.
- "motif": the id of ONE illustration from the list below. It is printed large directly above YOUR claim, so pick what a reader of that headline expects to see: the population, activity or intervention the claim names — not anatomy the paper measured but the claim doesn't mention (e.g. "tactical athletes … high-intensity training" → landing, not knee; "motivational interviewing" → talk, not brain). Never use the specialty label alone. The picture must show something your CLAIM names — this is checked: a picture nothing on the slide names is rejected, and so is one that only the context or the paper's title names when the claim itself names another picture (only when the claim names nothing in the list may you use what the context or title names). A treatment picture is also rejected when your claim names that treatment only as the comparator (\"… over X\", \"… than X\") or says it did not help: show what the claim recommends, or the body region. Give each paper of the day a different illustration unless nothing else fits. A treatment picture (manual, needling, estim, legstim, talk, app, vr, aquatic, afo…) says that treatment was given: never use one as a filler for a paper about something else — when nothing fits, use clinician. The picture must never misstate the intervention: if no illustration shows it applied where it really is (e.g. an arm prosthesis, a shockwave or laser device, an injection), pick the body region, condition or population instead (e.g. brain for stroke, hand for arm function). It must also match how the intervention is delivered: an app, online or digital programme is app, never two people talking. Pictures of people show one age and sex — child = a young child, cpwalker = a child, teen = a teenage boy, cane / chairrise = an older woman, olderex = an older man, strength = a younger man, wheelchair = a man, runner / balance / cycling / aquatic / vr = an adult woman: pick one only if the paper's own text is about that population, otherwise pick a body region, condition, activity or clinician.
${motifMenu()}
HARD RULES:
1. Use ONLY facts stated in the provided text. Never add numbers, sample sizes, effect sizes, percentages, durations or study designs that are not written there. When unsure, leave the detail out.
2. Name a study design (RCT, cohort, systematic review, …) only if the text states it.
3. Do not overstate: a feasibility or observational study does not "prove" or "show that X works".
4. Never use the middot character "·". Plain ASCII punctuation plus the em dash "—" and curly apostrophe are fine; no arrows, no ≥/≤, no emoji.
5. Sentence case. No hashtags. No trailing ellipsis.
Return JSON only: {"papers":[{"i":1,"claim":"...","context":"...","motif":"..."}, ...]} with one entry per paper, same order.`;

function userPrompt(items, feedback) {
  const blocks = items.map((it, k) => [
    `PAPER ${k + 1}`,
    `title: ${decode(it.title)}`,
    `summary: ${decode(it.summary)}`,
    it.curatedReasonEn ? `curator note: ${decode(it.curatedReasonEn)}` : '',
    it.limitationEn ? `limitation: ${decode(it.limitationEn)}` : '',
  ].filter(Boolean).join('\n'));
  let s = blocks.join('\n\n');
  if (feedback) s += `\n\nYOUR PREVIOUS DRAFT BROKE THESE RULES — fix every one and return all ${items.length} papers again:\n${feedback}`;
  return s;
}

function parseJson(text) {
  const t = String(text || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  const a = t.indexOf('{'), b = t.lastIndexOf('}');
  if (a < 0 || b < a) throw new Error('model returned no JSON object');
  const o = JSON.parse(t.slice(a, b + 1));
  if (!Array.isArray(o.papers)) throw new Error('model JSON has no "papers" array');
  return o.papers;
}

function buildDay(date, items, copies) {
  const paper = (it, c) => {
    const p = {
      categoryId: it.category,
      claim: cleanCopy(c.claim),
      context: cleanCopy(c.context),
      journal: resolveJournal(it),
    };
    const M = loadMotifs();
    p.motif = M.motifs[c.motif] ? c.motif : fallbackMotif(it, c);
    if (it.tech === true) p.tech = true;
    if (Number.isInteger(it.curatedScore)) p.signal = it.curatedScore;
    if (it.sourceUrl) p.url = it.sourceUrl;
    return p;
  };
  return { date, lead: paper(items[0], copies[0]), supporting: items.slice(1).map((it, k) => paper(it, copies[k + 1])) };
}

function allErrors(day, items, copies, TAX) {
  const errs = validateDay(day, TAX).map((e) => e.replace(/^lead\./, 'paper 1 ').replace(/^supporting\[(\d)\]\./, (_, d) => `paper ${+d + 2} `));
  items.forEach((it, k) => { for (const e of checkAgainstSource(copies[k] || {}, it)) errs.push(`paper ${k + 1} ${e}`); });
  errs.push(...duplicateErrors(copies));
  return errs;
}

function pickEdition(arg) {
  if (arg && /^\d{4}-\d{2}-\d{2}$/.test(arg)) return path.join(DAILY_DIR, `${arg}.json`);
  const files = fs.readdirSync(DAILY_DIR).filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort();
  if (!files.length) throw new Error('no daily editions in ' + DAILY_DIR);
  return path.join(DAILY_DIR, files[files.length - 1]);
}

/**
 * Ask the model for the copy and pictures, check them, retry with the violations fed back.
 * Split out of main() (2026-12-06) so the retry / keep / fallback path runs in npm test with a
 * scripted model: until then it had only ever been simulated by hand, once.
 */
async function draft(date, items, TAX, callLLM, provider) {
  let feedback = '', copies = null, day = null, errs = [], lastRaw = '', attempts = 0;
  const MAX_ATTEMPTS = 4;
  const locked = items.map(() => null);
  // Copy that passed every rule except its picture (2026-12-06). Pictures are now checked
  // against the slide's words, so picture errors are common; a retry asked only for a better
  // picture must not be able to trade good copy for bad and fail the whole carousel. The text
  // is kept, and later attempts can only change that paper's motif.
  const keep = items.map(() => null);
  // Picture log (2026-12-06): every picture the model offered for a paper and why it was refused.
  // Written to poster.review.json (`motifTries`) so the mismatch rate can be counted from the
  // repo instead of guessed — scripts/poster-picture-stats.js reads it.
  const tries = items.map(() => []);
  const known = loadMotifs().motifs;
  const paperOf = (e) => +(e.match(/^paper (\d+) /) || [])[1] - 1;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    attempts = attempt;
    const raw = await callLLM(SYSTEM, userPrompt(items, feedback), { json: true, jsonObject: true });
    // A reply with no usable JSON is a failed ATTEMPT, not a fatal error:
    // retry with a format reminder; only the last attempt's failure is fatal.
    let got;
    try {
      if (!raw) throw new Error(`LLM (${provider}) returned nothing`);
      got = parseJson(raw);
    } catch (pe) {
      lastRaw = String(raw || '');
      errs = [`${pe.message}`];
      console.warn(`  attempt ${attempt}: unusable reply (${pe.message}); first 300 chars: ${JSON.stringify(lastRaw.slice(0, 300))}`);
      if (attempt === MAX_ATTEMPTS) throw new Error(`${pe.message} on all ${MAX_ATTEMPTS} attempts; last reply began: ${JSON.stringify(lastRaw.slice(0, 300))}`);
      feedback = `Your previous reply was not valid JSON (${pe.message}). Return ONLY the JSON object {"papers":[...]} with all ${items.length} papers, no prose.`;
      continue;
    }
    const aligned = alignCopies(got, items.length);
    const fresh = aligned.fresh;
    copies = items.map((_, k) => locked[k] || (keep[k] ? { ...keep[k], motif: (fresh[k] || {}).motif } : fresh[k]));
    day = buildDay(date, items, copies);
    // an alignment error only matters for a paper that still needs copy
    errs = [...aligned.errs.filter((e) => !locked[paperOf(e)] && !keep[paperOf(e)]), ...allErrors(day, items, copies, TAX)];
    items.forEach((_, k) => {
      if (locked[k]) return;
      const offered = (fresh[k] || {}).motif;
      const prob = typeof offered !== 'string' || !offered ? { kind: 'none-offered' } : !known[offered] ? { kind: 'unknown-id' } : pictureProblem(offered, items[k], copies[k]);
      const named = typeof offered === 'string' ? namedIn(offered, items[k], copies[k]) : null;
      tries[k].push({ attempt, motif: typeof offered === 'string' && offered ? offered : null, ...(named ? { named } : {}), ...(prob ? { rejected: prob.kind } : {}) });
      const mine = errs.filter((e) => paperOf(e) === k);
      if (!mine.length) locked[k] = copies[k];
      else if (!keep[k] && mine.every(isPictureError)) keep[k] = { claim: copies[k].claim, context: copies[k].context };
    });
    if (!errs.length) break;
    console.warn(`  attempt ${attempt}: ${errs.length} rule violation(s)\n    - ${errs.join('\n    - ')}`);
    if (attempt >= 2 && errs.every(isPictureError)) break;      // one retry for pictures alone is enough — the fallback below is checked
    feedback = errs.map((e) => `- ${e}`).join('\n') + '\nShorten every over-long claim well below its limit. Cut words, do not just trim a few letters.\nKeep each paper\'s original "i" number and return ALL papers.';
  }
  // Picture-only leftovers must not cost the whole carousel: drop the pick, and buildDay
  // falls back to a picture that passes the same check (fallbackMotif;
  // poster.review.json then flags motifFallback for the morning review).
  if (errs.length && errs.every(isPictureError)) {
    for (const e of errs) { const k = +e.match(/^paper (\d+) /)[1] - 1; copies[k] = { ...copies[k], motif: undefined }; console.warn(`  ${e} — using the fallback picture`); }
    day = buildDay(date, items, copies);
    errs = allErrors(day, items, copies, TAX).filter((e) => !isPictureError(e));
  }
  if (errs.length) throw new Error(`draft still breaks ${errs.length} rule(s) after retry:\n  - ${errs.join('\n  - ')}`);
  return { day, copies, tries, attempts };
}

async function main() {
  const ed = JSON.parse(fs.readFileSync(pickEdition(process.argv[2]), 'utf8'));
  const outDir = path.join(ROOT, 'linkedin', ed.date);
  const reviewFile = path.join(outDir, 'poster.review.json');
  const failFile = path.join(outDir, 'POSTER-FAILED.txt');
  fs.mkdirSync(outDir, { recursive: true });

  if (fs.existsSync(reviewFile) && process.env.FORCE !== '1') {
    const r = JSON.parse(fs.readFileSync(reviewFile, 'utf8'));
    if (r.status === 'approved') { console.log(`• ${ed.date}: poster copy already approved — not redrafting (FORCE=1 to override)`); return; }
  }

  try {
    const items = topItems(ed, N_PAPERS);
    if (!items.length) throw new Error('edition has no evidence items');
    const TAX = loadTaxonomy();
    for (const it of items) if (!TAX[it.category]) throw new Error(`category "${it.category}" is not one of the 8 specialties ("${decode(it.title).slice(0, 60)}")`);
    for (const it of items) resolveJournal(it);          // fail before spending LLM budget

    const { callLLM, LLM_PROVIDER } = require('./news-refresh.js');
    const { day, copies, tries, attempts } = await draft(ed.date, items, TAX, callLLM, LLM_PROVIDER);

    fs.writeFileSync(path.join(outDir, 'poster.day.json'), JSON.stringify(day, null, 2) + '\n');
    fs.writeFileSync(reviewFile, JSON.stringify({
      status: 'draft',
      draftedAt: new Date().toISOString(),
      provider: LLM_PROVIDER,
      attempts,
      note: 'Claims/context are LLM drafts. Review against the source titles below; edit poster.day.json if needed, re-render with `node scripts/linkedin-poster.js <date>` (rewrites the PNGs, the PDF and the .pdf.png together), commit linkedin/<date>/ and PUSH — the morning task attaches what is on origin — then set status to "approved".',
      sources: items.map((it, k) => {
        const p = k ? day.supporting[k - 1] : day.lead;
        const picked = (copies[k] || {}).motif;
        const s = { slide: k + 1, title: decode(it.title), url: it.sourceUrl || null, motif: p.motif };
        if (picked !== p.motif) s.motifFallback = true;     // model's pick missing, unknown or rejected → fallbackMotif
        const named = namedIn(p.motif, it, copies[k]);
        if (named) s.motifNamedIn = named;                  // where the slide names the shipped picture: claim | context | title
        s.motifDrafted = p.motif;                           // what THIS draft shipped. Never edit it: a later hand change shows up as day.json ≠ motifDrafted
        s.motifTries = tries[k];                            // every picture offered + why refused (poster-picture-stats.js)
        return s;
      }),
    }, null, 2) + '\n');
    if (fs.existsSync(failFile)) fs.unlinkSync(failFile);
    console.log(`✓ linkedin/${ed.date}/poster.day.json — ${items.length} papers drafted (${LLM_PROVIDER}), status: draft`);
    day.lead && [day.lead, ...day.supporting].forEach((p, k) => console.log(`   ${k + 1}. ${p.claim}`));
  } catch (e) {
    fs.writeFileSync(failFile, `linkedin-poster-claims.js failed at ${new Date().toISOString()}\n\n${e.message}\n\nThe carousel for ${ed.date} was NOT drafted. Fix the cause, then run:\n  node scripts/linkedin-poster-claims.js ${ed.date} && node scripts/linkedin-poster.js ${ed.date}\n`);
    throw e;
  }
}

module.exports = { populationError, pictureError, pictureProblem, namedIn, fallbackMotif, draft, checkAgainstSource, resolveJournal, buildDay, parseJson, alignCopies, duplicateErrors, relevance, cleanCopy };

if (require.main === module) main().catch((e) => { console.error('✗ linkedin-poster-claims:', e.message); process.exit(1); });
