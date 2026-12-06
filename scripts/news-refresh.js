/**
 * Cadence News Refresh — Curated Physical Therapy / Rehab News Feed
 * (Brand locked 2026-06-09: Cadence, scrubs-blue palette)
 *
 * 8 PT Verticals (slug authority: design-system/components/feed/categories.js):
 *   1. Orthopedic        — spine, knee, shoulder, hand-wrist, foot-ankle, hip, pelvic-floor
 *   2. Neurological      — stroke, parkinson, ms, brain-injury, spinal-cord, vestibular
 *   3. Sports & Athletic — return-to-sport, injury prevention, performance
 *   4. Pediatric         — developmental disorders, early intervention
 *   5. Geriatric         — fall prevention, frailty, aged care
 *   6. Cardiopulmonary   — COPD, cardiac rehab
 *   7. Manual & Modality — dry-needling, iastm, electro, laser, taping, manipulation
 *   8. Practice          — reimbursement, regulation, telehealth, education, ethics, workforce
 *
 * Audience: clinicians (practicing + academic). NOT patient-facing.
 * Geo: US + China + Australia.
 *
 * Pipeline: Exa search → cluster (dedup + related sources) → Claude curation
 *           → merge → hot topics (multi-source heat, time decay) → news.json
 *
 * Env vars:
 *   EXA_API_KEY — required
 *   LLM_PROVIDER — 'anthropic' (default) or 'gemini'
 *   ANTHROPIC_API_KEY — required when LLM_PROVIDER=anthropic
 *   GEMINI_API_KEY — required when LLM_PROVIDER=gemini (free tier OK: 1 call/day)
 *   GEMINI_MODEL — optional, defaults to gemini-flash-latest
 *
 * Usage:
 *   node scripts/news-refresh.js
 *   DRY_RUN=true node scripts/news-refresh.js
 *   LLM_PROVIDER=gemini GEMINI_API_KEY=... node scripts/news-refresh.js
 */

const fs = require('fs');
const path = require('path');

// Embedding-based hot topics (semantic clustering over Voyage vectors). Both
// modules are CLI-guarded, so requiring them here has no side effects.
const { embedMissing } = require('./embed-items');
const { computeHotTopicsEmbed } = require('./hot-topics-embed');
// 已知固定错译的确定性校正（如 hamstring 的 胕绳肌→腘绳肌）。在模型 JSON 落库前跑。
const { fixItem } = require('./term-fixes');
const { isIntel, INTEL_SCORE_CAP } = require('./lane');
const { checkCuratedItem, hasViolation, describeViolations, CHECKED_FIELDS } = require('./source-check');
const sourceArchive = require('./source-archive');

const EXA_API_KEY = process.env.EXA_API_KEY;
const LLM_PROVIDER = (process.env.LLM_PROVIDER || 'deepseek').toLowerCase();
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY;
const ANTHROPIC_MODEL = process.env.ANTHROPIC_MODEL || 'claude-haiku-4-5-20251001';
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
const DEEPSEEK_API_KEY = process.env.DEEPSEEK_API_KEY;
const DEEPSEEK_MODEL = process.env.DEEPSEEK_MODEL || 'deepseek-v4-pro';
const DRY_RUN = process.env.DRY_RUN === 'true';
// 'full' = Exa + PubMed + RSS (daily sweep). 'direct' = PubMed + RSS only —
// free to run, so it polls every 2h AIHOT-style; exits before the LLM call
// when nothing new arrived, so quiet runs cost zero.
// 'inject' = no legs at all; only the items in INJECT_ITEMS (a JSON file of
// [{title,url,source,text?,category?}]) go through the normal gates + curation.
// For a paper the legs can't reach (journal not in MEDLINE, RSS window already
// passed — 2026-09-08, Meas Phys Educ Exerc Sci). Local-only; needs the LLM key.
const REFRESH_MODE = (process.env.REFRESH_MODE || 'full').toLowerCase();
const INJECT_ITEMS = process.env.INJECT_ITEMS || '';

const NEWS_PATH = path.join(__dirname, '..', 'news.json');

// ── Source roster (AIHOT-style: the wall IS the universe) ───────────────────
// sources.json is the single source of truth, shared with the frontend
// (app.data.jsx fetches it for the Sources view). Exa searches are constrained
// to these domains via includeDomains, and anything that still slips through
// is dropped. Adding a source = editing sources.json, nothing else.
const SOURCES = require(path.join(__dirname, '..', 'sources.json'));
const SOURCE_HOSTNAMES = [...new Set(SOURCES.map(s => s.domain.split('/')[0]))];
const MAX_ITEMS = 75;
const LOOKBACK_DAYS = 7; // PT news cadence is slower than climate-tech; revisit after 2 weeks
// PubMed is roster-filtered (only journals.json journals get in), which cuts
// volume hard — low-output flagships (JOSPT, Spine, Pain) may publish nothing
// in a 7-day window. Give that leg a wider window so the wall stays populated;
// the incremental gate dedupes anything already in the feed, so the overlap
// with prior runs costs nothing.
const PUBMED_LOOKBACK_DAYS = 14;
const CURATE_TOP_N = 40; // Exa + PubMed + RSS all feed one batch now
// How much of each item's body text reaches the curator. Was 800 chars from
// day one (an Exa default that PubMed / RSS then copied). 2026-09-08 audit,
// 120 PubMed abstracts from the last 30 days: journal+abstract median 1,983
// chars, 117/120 over 800; in structured abstracts the Results section started
// past char 800 in 57/84 (68%) and Conclusions in 79/84 (94%) — so the scorer
// that claims to weigh "effect size" never saw a result for two papers in
// three, and takes came out in the future tense ("this review will
// elucidate…") for completed reviews. 4000 covers essentially every abstract;
// 40 items × 4000 chars ≈ 40K tokens per batch, inside every provider's window.
// pipeline-gates.test.js U 段 pins this so it can't drift back down.
const RAW_TEXT_MAX = 4000;

// ── PT Category Queries ─────────────────────────────────────────────────────
// Slugs are the canonical short form used by the UI components in
// design-system/components/feed/categories.js. Don't drift from that file.
// Taxonomy reference: PT_session_handoff.md locked 8-cat list (2026-06-09).
// Chinese queries are experimental — delete if they return junk after ~1 week
// and route zh ingestion through PubMed/RSS/direct-fetch instead.

const CATEGORY_QUERIES = [
  {
    category: 'orthopedic',
    queries: [
      'orthopedic physical therapy randomized trial outcomes 2026',
      'low back pain knee shoulder rehabilitation clinical guideline update',
      'pelvic floor physiotherapy evidence research',
      '骨科康复 物理治疗 临床研究进展'
    ]
  },
  {
    category: 'neurological',
    queries: [
      'stroke rehabilitation neuroplasticity physical therapy trial 2026',
      'parkinson vestibular balance training intervention research',
      'spinal cord injury brain injury rehabilitation evidence',
      '神经康复 脑卒中 物理治疗 研究'
    ]
  },
  {
    category: 'sports',
    queries: [
      'sports physical therapy injury prevention research 2026',
      'return to sport criteria ACL hamstring rehabilitation',
      'athletic recovery load management physiotherapy Australia'
    ]
  },
  {
    category: 'pediatric',
    queries: [
      'pediatric physical therapy cerebral palsy intervention 2026',
      'developmental coordination disorder early intervention outcomes',
      'pediatric rehabilitation telehealth research'
    ]
  },
  {
    category: 'geriatric',
    queries: [
      'geriatric physical therapy fall prevention trial 2026',
      'older adult balance strength training sarcopenia research',
      'frailty rehabilitation aged care outcomes Australia'
    ]
  },
  {
    category: 'cardiopulmonary',
    queries: [
      'cardiopulmonary rehabilitation physical therapy 2026',
      'pulmonary rehab COPD exercise prescription research',
      'cardiac rehabilitation phase II adherence outcomes'
    ]
  },
  {
    category: 'manual-modality',
    queries: [
      'dry needling physical therapy evidence trial 2026',
      'spinal manipulation joint mobilization IASTM research',
      'electrotherapy laser therapy taping clinical evidence'
    ]
  },
  {
    category: 'practice',
    queries: [
      'physical therapy reimbursement Medicare CPT policy 2026',
      'telehealth physical therapy regulation scope of practice',
      'physiotherapy workforce education AHPRA Australia policy',
      '康复医学 政策 医保 物理治疗师'
    ]
  }
];

// ── Exa API ─────────────────────────────────────────────────────────────────

async function searchExa(query, numResults = 5) {
  const startDate = new Date();
  startDate.setDate(startDate.getDate() - LOOKBACK_DAYS);

  const res = await fetch('https://api.exa.ai/search', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': EXA_API_KEY
    },
    body: JSON.stringify({
      query,
      type: 'auto',
      numResults,
      includeDomains: SOURCE_HOSTNAMES,
      startPublishedDate: startDate.toISOString().split('T')[0],
      useAutoprompt: true,
      contents: {
        text: { maxCharacters: RAW_TEXT_MAX },
        highlights: { numSentences: 2 }
      }
    })
  });

  if (!res.ok) {
    console.error(`  Exa error for "${query}": ${res.status}`);
    return [];
  }

  const data = await res.json();
  return (data.results || []).map(r => ({
    title: r.title || '',
    url: r.url || '',
    text: r.text || '',
    highlights: (r.highlights || []).join(' '),
    // Exa's publishedDate is a SEARCH-INDEX field, not the article's own date:
    // for an undated evergreen page it returns the crawl time, and for some
    // results it returns nothing at all. Both shapes shipped as "today's news"
    // (2026-08-15 audit): 8 AHPRA registration/notification nav pages stamped
    // with one identical run timestamp and scored 70-75 (2026-06-21), and the
    // CMS "Fee Schedules - General Information" hub — a permanent index page,
    // no change event — leading the feed at 85 (2026-08-14).
    // So carry it UNVERIFIED and let verifyExaDates() re-derive from the page.
    // Never fall back to the clock: see invariant 1 on the scrape leg — the
    // date is consumed downstream (freshness, ranking, reader-facing "Aug 14")
    // as fact, so a fabricated one is worse than a dropped item.
    publishedDate: r.publishedDate || null,
    dateUnverified: true,
    score: r.score || 0,
    source: matchSource(r.url)
  })).filter(r => r.source); // off-roster results are dropped, not relabeled
}

// Map a URL onto the source roster: hostname equals or is a subdomain of a
// roster domain (bjsm.bmj.com → BMJ). Roster domains with a path part
// ('academic.oup.com/ptj') also require the path prefix, so other OUP
// journals don't masquerade as PTJ. Returns the roster name, or null.
// `domains` = alias list for outlets reachable under several URL families
// (BMC journals live on both biomedcentral.com and link.springer.com/article/
// <doi-prefix> — that duality used to be modelled as two same-name roster
// entries, which double-rendered on the sources wall, 2026-08-11).
function matchSource(url) {
  try {
    const u = new URL(url);
    const hostname = u.hostname.replace(/^www\./, '');
    for (const s of SOURCES) {
      for (const cand of [s.domain, ...(s.domains || [])]) {
        const [dom, ...pathParts] = cand.split('/');
        const hostOk = hostname === dom || hostname.endsWith('.' + dom);
        const pathOk = !pathParts.length || u.pathname.startsWith('/' + pathParts.join('/'));
        if (hostOk && pathOk) return s.name;
      }
    }
    return null;
  } catch { return null; }
}

// ── Direct ingestion: PubMed E-utilities ────────────────────────────────────
// AIHOT-style source-first crawl, leg 1. Per-category PubMed queries over the
// last PUBMED_LOOKBACK_DAYS; esearch → efetch(abstract XML), parsed zero-dep.
// NCBI limit is 3 req/s without an API key — the 350ms sleeps keep us under.
//
// The wall applies here too: every query is AND-ed with a [ta] clause built
// from journals.json, so only roster journals get in. Without it, by-date
// retmax windows are dominated by high-volume mega-journals (Frontiers, PLoS
// One, Scientific Reports) and the low-output flagship journals (JOSPT, Spine,
// Pain) almost never surface. Quoted names PubMed can't translate (acronym
// aliases like "jospt", names with "&") are silently ignored — the medline
// abbreviation aliases are what actually match. Adding a journal to
// journals.json automatically widens this gate.

const JOURNALS = require(path.join(__dirname, '..', 'journals.json')).journals;
const JOURNAL_TA_CLAUSE = '(' + [...new Map(
  JOURNALS.flatMap(j => [j.name, ...(j.aliases || [])])
    .map(n => [n.toLowerCase().trim(), n])
).values()].map(n => `"${n}"[ta]`).join(' OR ') + ')';

const PUBMED_QUERIES = [
  { category: 'orthopedic',      term: '(physical therapy[tiab] OR physiotherapy[tiab] OR exercise therapy[tiab]) AND (low back pain[tiab] OR knee[tiab] OR shoulder[tiab] OR musculoskeletal[tiab] OR pelvic floor[tiab])' },
  { category: 'neurological',    term: '(rehabilitation[tiab] OR physical therapy[tiab] OR physiotherapy[tiab]) AND (stroke[tiab] OR parkinson[tiab] OR multiple sclerosis[tiab] OR spinal cord injury[tiab] OR vestibular[tiab])' },
  { category: 'sports',          term: '(sports physical therapy[tiab] OR return to sport[tiab] OR athletic rehabilitation[tiab] OR ACL rehabilitation[tiab] OR injury prevention[tiab]) AND (physiotherapy[tiab] OR rehabilitation[tiab])' },
  { category: 'pediatric',       term: '(pediatric[tiab] OR cerebral palsy[tiab] OR developmental coordination[tiab]) AND (physical therapy[tiab] OR physiotherapy[tiab] OR early intervention[tiab])' },
  { category: 'geriatric',       term: '(older adults[tiab] OR geriatric[tiab] OR frailty[tiab] OR sarcopenia[tiab]) AND (fall prevention[tiab] OR balance training[tiab] OR physical therapy[tiab] OR exercise[tiab])' },
  { category: 'cardiopulmonary', term: '(cardiac rehabilitation[tiab] OR pulmonary rehabilitation[tiab] OR COPD[tiab]) AND (exercise[tiab] OR physiotherapy[tiab] OR physical therapy[tiab])' },
  { category: 'manual-modality', term: '(dry needling[tiab] OR spinal manipulation[tiab] OR joint mobilization[tiab] OR taping[tiab] OR laser therapy[tiab] OR electrotherapy[tiab]) AND (trial[tiab] OR review[tiab])' },
  { category: 'practice',        term: '(physical therapy[tiab] OR physiotherapy[tiab]) AND (reimbursement[tiab] OR telehealth[tiab] OR scope of practice[tiab] OR workforce[tiab])' },
];

// ── 康复科技 (Rehab Tech) cross-cutting overlay ──────────────────────────────
// Not a 9th category: items keep their clinical specialty and additionally get
// tech:true when title/summary (en or zh) mentions technology-driven rehab —
// AI/ML, VR/AR, robotics, wearables, telerehab, digital health. Deterministic
// keyword rules so the flag is auditable, free, and can be backfilled over the
// archive (scripts/backfill-tech.js). Tune the lists, rerun the backfill.
const TECH_PATTERNS = [
  /\bmachine[ -]learning\b/i, /\bdeep[ -]learning\b/i, /\bartificial intelligence\b/i,
  /\b(artificial|convolutional|recurrent|graph|deep)[ -]neural network/i, /\bAI\b/, /\bML\b/,
  /\bvirtual reality\b/i, /\bVR\b/, /\baugmented reality\b/i, /\bmixed reality\b/i,
  /\bexoskeleton/i, /\brobot/i, /\bwearable/i, /\bsensor(s|-based)?\b/i,
  /\btele-?rehab/i, /\btelehealth\b/i, /\btelemedicine\b/i, /\bm-?health\b/i,
  /\bsmartphone/i, /\bmobile app/i, /\bapp-based\b/i, /\bdigital health\b/i,
  /\bdigital therapeutic/i, /\bdigital rehab/i, /\bremotely[ -]delivered\b/i, /\bdigital tracking\b/i, /\bonline psychological support\b/i, /\bgamif/i, /\bvideo ?gam/i, /\bbrain[- ]computer interface/i,
];
const TECH_ZH = [
  '机器学习', '人工智能', '深度学习', '人工神经网络', '卷积神经网络', '循环神经网络', '图神经网络', '虚拟现实', '增强现实', '混合现实',
  '外骨骼', '机器人', '可穿戴', '传感器', '远程康复', '远程医疗', '智能手机',
  '手机应用', '移动应用', '应用程序', '数字健康', '数字疗法', '数字康复', '远程运动', '数字追踪', '在线心理支持', '游戏化', '脑机接口',
];
function isTech(item) {
  // Title + summary ONLY — LLM-assigned tags are deliberately excluded: they
  // hallucinate at the margin (an *online survey* of Indonesian stroke rehab
  // services got tagged `telehealth` → wrongly badged 康复科技, Cindy
  // 2026-06-13). If a story is genuinely about tech, the tech term appears in
  // the title or summary; a tag alone is not evidence.
  const en = `${item.title || ''} ${item.summary || ''}`;
  const zh = `${item.titleZh || ''} ${item.summaryZh || ''}`;
  // zh summaries often keep English acronyms (VR/AI/ML), so run both rule sets
  // over both languages.
  return TECH_PATTERNS.some((re) => re.test(en) || re.test(zh))
    || TECH_ZH.some((k) => zh.includes(k) || en.includes(k));
}

// ── PT-relevance gate (off-topic medical leakage) ───────────────────────────
// Whole-journal feeds (esp. The Lancet) push pharmacotherapy and organ-disease
// content that the LLM curator sometimes lets through on a cardio-adjacent tag
// (e.g. a finerenone/CKD trial tagged `cardiopulmonary`). The curation prompt
// already says "无关即丢" but is too permissive at the margin, so this is a
// deterministic safety net: drop an item only when it clearly reads as non-PT
// clinical medicine AND carries no rehabilitation signal. Same design as isTech
// — auditable keyword rules, backfillable over the archive (backfill-relevance.js).
//
// Precision over recall by intent. Two tiers, because a drug trial can mention
// "diet and exercise" as trial background and a real rehab RCT can enrol
// diabetes/CKD patients — the same word means different things:
//   HARD — named drug molecules / classes. When the *subject* is finerenone or
//          a GLP-1 agonist it's a pharmacology trial; an incidental "exercise"
//          mention must NOT rescue it, so HARD drops regardless of any signal.
//   SOFT — disease states (CKD, diabetes, oncology). These can legitimately be
//          the population of an exercise/rehab study, so SOFT drops only when no
//          rehab signal is present.
// Denylist by design — needs occasional curation as new off-topic terms appear.
const OFFTOPIC_HARD = [
  /\bfinerenone\b/i, /\bretatrutide\b/i, /\bsemaglutide\b/i, /\btirzepatide\b/i,
  /\bempagliflozin\b/i, /\bdapagliflozin\b/i, /\bGLP-?1\b/i, /\bSGLT2\b/i,
];
const OFFTOPIC_SOFT = [
  /\bstatins?\b/i, /\bmonoclonal antibod/i, /\bchemotherap/i, /\bimmunotherap/i,
  /\bchronic kidney disease\b/i, /\bCKD\b/, /\bnephropathy\b/i, /\bdialysis\b/i,
  /\bnephro/i, /\bhepatic\b/i, /\bcirrhosis\b/i, /\bsepsis\b/i,
  /\btype 2 diabetes\b/i, /\bglycaemic\b/i, /\bglycemic\b/i, /\boncolog/i, /\btumou?r\b/i,
];
const REHAB_SIGNAL = [
  /\brehab/i, /\bphysical therap/i, /\bphysiotherap/i, /\bexercise\b/i, /\btraining\b/i,
  /\bgait\b/i, /\bbalance\b/i, /\bmobilit/i, /\bstrength/i, /\bmotor\b/i, /\bambulat/i,
  /\bfunctional\b/i, /\bfunction\b/i, /\brange of motion\b/i, /\breturn to sport\b/i,
  /\bmusculoskeletal\b/i, /\btendon\b/i, /\bligament\b/i, /\blocomot/i, /\bphysical activit/i,
  /\bpulmonary rehab/i, /\bcardiac rehab/i, /\bsit-to-stand\b/i,
  '康复', '物理治疗', '运动', '步态', '平衡', '肌力', '功能',
];
// Retraction / withdrawal notices — invalid science, drop regardless of topic
// (a retracted PT study still shouldn't surface).
const RETRACTION = [/撤稿/, /\bretraction\b/i, /\bretracted\b/i, /\bwithdrawn\b/i];
// Journal front-matter — obituaries, world-report news, perspectives, photo
// competitions, prizes, book reviews. These ride in on journal RSS (esp. The
// Lancet) and get mis-tagged "news". Match the bracketed section tags (EN + ZH).
// Treated like SOFT: drop unless a rehab signal is present, so a genuine rehab
// editorial/comment still survives.
const JOURNAL_FRONT_MATTER = [
  /\[\s*(editorial|perspectives?|comment|correspondence|obituary|world report|department of error|dept\.? of error|profile|feature|book review|in memoriam)\s*\]/i,
  /[\[【（]\s*(评论|视角|世界报道|讣告|社论|通讯|书评|人物|特写|来信)\s*[\]】）]/,
  /\bwakley prize\b/i, /\bphoto(graphy)? competition\b/i, /摄影比赛/,
];
function isRehabRelevant(item) {
  const text = `${item.title || ''} ${item.summary || ''} ${item.titleZh || ''} ${item.summaryZh || ''}`;
  if (OFFTOPIC_HARD.some((re) => re.test(text))) return false; // pharma trial → drop, no veto
  if (RETRACTION.some((re) => re.test(text))) return false;    // retraction notice → drop, no veto
  // Surgical / non-rehab prognostic models — HARD-style drop that BYPASSES the
  // SOFT veto: a predictive-model / nomogram study whose OUTCOME is a surgical or
  // organ-function endpoint (erectile function, post-op complication, mortality)
  // with no rehab *intervention* present. Must sit with the other unconditional
  // drops — these items often carry NO disease-state SOFT term, so gating them
  // behind the offtopic check (below) would let them straight through (the bug
  // this placement fixes). Guard: a genuine "prediction model for a rehabilitation
  // outcome" still survives via REHAB_INTERVENTION.
  if (
    SURGICAL_PROGNOSIS.some((re) => re.test(text)) &&
    SURGICAL_CONTEXT.some((re) => re.test(text)) &&
    !REHAB_INTERVENTION.some((re) => re.test(text))
  ) return false;
  const offtopic = OFFTOPIC_SOFT.some((re) => re.test(text)) || JOURNAL_FRONT_MATTER.some((re) => re.test(text));
  if (!offtopic) return true;                                  // nothing off-topic → keep
  const rehab = REHAB_SIGNAL.some((p) => (p instanceof RegExp ? p.test(text) : text.includes(p)));
  return rehab; // disease-state OR front-matter term present → keep only if a rehab signal vetoes
}

// Surgical-prognosis gate components (used by isRehabRelevant above).
const SURGICAL_PROGNOSIS = [
  /\b(predict(ive|ion)?|prognostic|nomogram)\b[^.]*\bmodel\b/i,
  /\bmodel\b[^.]*\b(predict(ive|ion)?|prognostic)\b/i,
  /(预测|预后)模型/, /列线图/, /预测.{0,6}模型/,
];
const SURGICAL_CONTEXT = [
  /\bpostoperative\b/i, /\bpost-operative\b/i, /\bdecompression\b/i,
  /\barthroplasty\b/i, /\bresection\b/i, /\bsurgical\b/i, /\bsurgery\b/i,
  /\berectile (function|dysfunction)\b/i, /勃起功能/, /术后/,
];
const REHAB_INTERVENTION = [
  /\bphysical therap/i, /\bphysiotherap/i, /\brehabilitat/i, /\bexercise\b/i,
  /\bgait training\b/i, /\bbalance training\b/i, /\bresistance training\b/i,
  /\bstrength training\b/i, /康复/, /物理治疗/,
];

// ── Non-article junk gate ───────────────────────────────────────────────────
// Roster domains also serve pages that are not articles at all. Three shapes
// leaked onto the live feed (2026-07-26 review):
//   1. career / job-board subdomains (careers.ahpra.gov.au → "Ahpra Careers -
//      Recent Jobs", scored 65 and shipped);
//   2. a journal LANDING page whose <title> is just the journal name
//      ("Journal of Cardiopulmonary Rehabilitation and Prevention");
//   3. CMS model pages whose scraped summary is nav chrome, not prose
//      ("… Visit the dedicated webpage. Apply to ACCESS … the the Participant
//      Portal"), which the curator then paraphrases into a fake "why it matters".
// Deterministic and cheap, so URL-shaped junk is dropped BEFORE curation (no
// LLM spend); title/summary-shaped junk is dropped in the final filter, where
// the curated text exists. Same denylist-by-design contract as isRehabRelevant.
// A fourth shape surfaced in the 2026-08-15 practice-vertical audit: pages that
// are not events but standing fixtures — a webinar signup (WebPT "Why Healthcare
// RCM Is Still Broken", 75) and a journal call-for-papers (PM&R, 70). Both are
// evergreen marketing/solicitation pages the rubric already says belong <60
// ("产品软文"), but topic keywords carried them past it. URL shape is the
// reliable tell, so they go here rather than into more prompt text.
const JUNK_URL = [
  /^careers?\./i,                        // careers.ahpra.gov.au
  /\/(careers?|jobs?|vacancies)(\/|$)/i, // …/careers, …/jobs
  /\/(login|signin|subscribe|cart|search)(\/|$)/i,
  /\/webinars?(\/|$)/i,                  // webpt.com/webinars/… — signup page, not an article
  /\/call-for-papers(\/|$)/i,            // wiley …/call-for-papers/si-2026-… — solicitation
  // Three more surfaced in the date-repair pass (2026-08-15): they had no
  // publication date to repair TO, because they are not articles.
  /^learningcenter\./i,                  // learningcenter.apta.org/products/… — LMS course
  /\/book\/edited-volume\//i,            // sciencedirect.com/book/… — book landing page
  /\/customers?\//i,                     // webpt.com/customers/… — customer case study
];
function isJunkUrl(url) {
  try {
    const u = new URL(url);
    return JUNK_URL.some((re) => re.test(u.hostname) || re.test(u.pathname));
  } catch { return true; }        // unparseable URL is junk by definition
}

// A title that is ONLY a roster journal/source name = we scraped a landing page,
// not an article. Compared on a punctuation-insensitive key so "Journal of
// Cardiopulmonary Rehabilitation and Prevention" matches the roster entry.
const _nameKey = (s) => (s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const ROSTER_NAME_KEYS = new Set(
  SOURCES.flatMap(s => [s.name, s.journalName]).filter(Boolean).map(_nameKey).filter(Boolean)
);
// Roster short name → real journal name. RSS/Exa items only ever carry the
// roster SHORT name in `source` ("J NeuroEng Rehabil"), and `journal` stayed
// empty — so the IF/JCR badge, hotTopics' 刊数 and the per-journal selection cap
// (which counts BY JOURNAL) could only see the PubMed leg. 35/71 live rows had
// no journal on 2026-07-28, i.e. the cap silently did not apply to them.
const VALID_CATS = new Set(['orthopedic', 'neurological', 'sports', 'pediatric', 'geriatric', 'cardiopulmonary', 'manual-modality', 'practice']);
const ROSTER_JOURNAL_BY_NAME = new Map(
  SOURCES.filter(s => s.kind === 'journal' && s.journalName).map(s => [s.name, s.journalName])
);
// Publisher-platform chrome that scrapes bake into the headline, on either side
// of a pipe: "Frontiers | <real title>" (prefix) and "<real title> | Springer
// Nature Link" (suffix). Not journals — platforms — so they can't come from the
// roster. Kept deliberately short: each entry has been seen in live data.
const PUBLISHER_CHROME_KEYS = new Set([
  'frontiers', 'springer nature link', 'springerlink', 'sciencedirect',
  'taylor francis online', 'wiley online library', 'sage journals',
  'oxford academic', 'karger publishers', 'mdpi', 'researchgate',
].map(_nameKey));
// …and the same shape for journals we don't carry on the source roster: a bare
// periodical name with no sentence in it. Real paper titles essentially never
// open with "Journal of" and stop there, so the pattern is safe as long as we
// also require the title to be short and clause-free.
const PERIODICAL_OPENER = /^(the\s+)?(journal|journals|archives|annals|acta|proceedings|bulletin|revue|revista|zeitschrift|international journal|european journal|british journal|american journal|asian journal|chinese journal|frontiers in|bmc|current opinion|clinics in|seminars in)\b/i;
function looksLikeJournalLanding(title) {
  const t = String(title || '').trim();
  if (!t || !PERIODICAL_OPENER.test(t)) return false;
  if (/[:?;—–]/.test(t)) return false;               // has a subtitle/question → real article
  if (/\d/.test(t)) return false;                    // years, cohort sizes → real article
  return t.split(/\s+/).length <= 12;
}
// Nav chrome that survives a listing-page scrape. "the the" is a reliable
// tell (menu text concatenated across elements); the rest are CTA fragments.
const SUMMARY_BOILERPLATE = [
  /\bthe the\b/i,
  /\bvisit (the )?(dedicated )?(web ?page|site)\b/i,
  /\bclick here\b/i,
  /\b(skip to|back to) (main )?content\b/i,
  /\bcookie (policy|settings|preferences)\b/i,
];
// Exa/RSS sometimes hands us the LISTING page's truncated link text as the
// headline ("Optimised oxygenation improves functional capacity during ...").
// A truncated headline is unshippable — it propagates verbatim into the AI
// briefing, the WeChat brief and the LinkedIn card. repairTruncatedTitles()
// tries to recover the real one from og:title first; anything still truncated
// at this point is dropped rather than published.
const isTruncatedTitle = (t) => /(\.\.\.|…)\s*$/.test(String(t || '').trim());

// Journal correspondence & errata — letters, comments-on, corrections,
// author replies. PubMed hands these over as if they were articles; the scorer
// then rates them like research (a PTJ letter titled with its FULL CITATION +
// DOI shipped at 65 and ranked #3 in the 08-28 LinkedIn top-3; 7 more
// Correction:/Comment on/Letter rows in the archive — 2026-08-29 audit).
// JOURNAL_FRONT_MATTER can't catch these: it keys on bracketed section tags,
// and a letter ABOUT a rehab paper always carries rehab words, so the SOFT
// veto rescues it. Shape-of-title is the reliable signal, so this is a HARD
// drop. Precision over recall: every pattern is anchored to an opener form
// that real study titles don't use — "Correction:" (colon) drops while
// "Correction of thoracic kyphosis…" survives; "Response to:" drops while
// "Response to exercise in heart failure" survives.
const CORRESPONDENCE_SHAPES = [
  /^On ["“]/i,                          // PTJ letter format: On "cited paper…"
  /^Comment(ary)? on ["“:]/i,           // Comment on "swedish massage…" (archive)
  /^Letter to the editor\b/i, /^Letter:/i,
  /^(Author |Publisher )?Correction[s]?( to)?:/i, // Correction: ACTIVATE… (×3 archive)
  /^Erratum\b/i, /^Corrigendum\b/i,
  /^Author('s)? (response|reply)\b/i, /^In reply\b/i, /^Reply to\b/i,
  /^Response to ["“:]/i, /^Re: /,
  /^Expression of concern\b/i,
  /^Invited commentary\b/i,
];
// A headline with an embedded citation link is never a clean article title —
// it's a letter's verbatim reference (the PTJ case) or scrape residue.
const TITLE_HAS_DOI = /https?:\/\/\S+|\bdoi\.org\/|\bdoi:\s*10\./i;
function isCorrespondenceItem(item) {
  const t = String(item.title || '').trim();
  if (!t) return false;
  if (CORRESPONDENCE_SHAPES.some((re) => re.test(t))) return true;
  return TITLE_HAS_DOI.test(t);
}

// Journal front matter that arrives AS IF it were an article — masthead,
// editorial board, table of contents. 2026-09-07: Archives of PM&R's RSS
// handed over "Masthead", "Ed Board page" and "Table of Contents" as three
// items; the curator scored them 40 and wrote takes saying they contain no
// clinical content — and all three went live (3 of the 7 stories in the 09-08
// daily edition). Whole-title shapes, anchored at both ends: no real paper
// title consists solely of these words. JOURNAL_FRONT_MATTER (above) can't
// catch them — it keys on bracketed section tags.
const FRONT_MATTER_TITLE = /^(masthead|editorial board( page)?|ed(itorial)?\.? board( page)?|table of contents|contents|issue information|front matter|author index|subject index|acknowledg(e)?ments?( to reviewers)?|reviewer acknowledg(e)?ments?|calendar( of events)?|announcements?|instructions? (to|for) authors|information for (readers|authors)|forthcoming (papers|articles)|in this issue|highlights (from|of) this issue|cover( image)?|advertisement)\s*[.:]?\s*$/i;

// Deterministic score floor. The curation prompt ends with "只保留 curatedScore
// >= 65 的条目", but a prompt line is a request, not a gate: on 2026-09-07 the
// model returned the three rows above at 40 and every one of them shipped. 65 is
// the bottom of the lowest display tier (65–74 "for reference" — SignalScore.jsx),
// so anything under it has no tier to render in. Applied to fresh AND carried
// rows (self-healing on the next cron). Intel rows are capped at INTEL_SCORE_CAP
// and floored here like everything else — the rubric's news band is 60–79 and the
// prompt's own keep-rule already excludes 60–64.
const SCORE_FLOOR = 65;
const isBelowFloor = (item) => !(Number(item && item.curatedScore) >= SCORE_FLOOR);

function isJunkItem(item) {
  // Blank headline — unrenderable. Fresh items can't reach here (the pipeline's
  // _fallbackTitle covers them), but a few archived rows carry title:"".
  if (!String(item.title || '').trim()) return true;
  // Letters / corrections / errata — see isCorrespondenceItem above.
  if (isCorrespondenceItem(item)) return true;
  // Masthead / editorial board / table of contents — see FRONT_MATTER_TITLE.
  if (FRONT_MATTER_TITLE.test(String(item.title || '').trim())) return true;
  if (isTruncatedTitle(item.title) || isTruncatedTitle(item.titleZh)) return true;
  const tKey = _nameKey(item.title);
  if (ROSTER_NAME_KEYS.has(tKey)) return true;
  if (tKey && (tKey === _nameKey(item.journal) || tKey === _nameKey(item.source))) return true;
  if (looksLikeJournalLanding(item.title)) return true;
  // A headline made of nothing but publisher/journal chrome is a landing page,
  // not an article: "Sports Medicine | Springer Nature Link" →
  // link.springer.com/journal/40279 (1 archive row, 2026-07-28).
  const segs = String(item.title || '').split(' | ').map(s => s.trim()).filter(Boolean);
  if (segs.length > 1 && segs.every(s =>
    ROSTER_NAME_KEYS.has(_nameKey(s)) || PUBLISHER_CHROME_KEYS.has(_nameKey(s)) || looksLikeJournalLanding(s)
  )) return true;
  const blob = `${item.summary || ''} ${item.summaryZh || ''}`;
  if (SUMMARY_BOILERPLATE.some((re) => re.test(blob))) return true;
  return false;
}

// Recover full headlines for truncated titles by reading the article page's
// og:title (falling back to <title>). Runs BEFORE curation so the LLM scores
// and summarises the real headline, not a fragment. Best-effort and bounded:
// failures leave the item truncated, and isJunkItem then drops it.
async function repairTruncatedTitles(items) {
  const targets = items.filter(i => isTruncatedTitle(i.title));
  if (!targets.length) return items;
  console.log(`\n✂️  Truncated titles: ${targets.length} — recovering og:title`);
  for (const it of targets) {
    try {
      const res = await fetch(it.url, {
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; CadenceBot/1.0; +https://incadencept.com)' },
        signal: AbortSignal.timeout(15000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const html = await res.text();
      const og = html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i)
        || html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:title["']/i)
        || html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
      const full = stripTags(og?.[1] || '').trim();
      if (full && !isTruncatedTitle(full) && full.length > 15) {
        console.log(`   ✓ ${String(it.title).slice(0, 50)} → ${full.slice(0, 60)}`);
        it.title = full;
      } else {
        console.log(`   ✗ unrecovered: ${String(it.title).slice(0, 60)}`);
      }
    } catch (e) {
      console.log(`   ✗ ${String(it.title).slice(0, 50)} — ${e.message}`);
    }
    await sleep(400);
  }
  return items;
}

// ── Title normalization ─────────────────────────────────────────────────────
// Some journal RSS feeds (notably Archives of PM&R) ship SHOUTY ALL-CAPS titles.
// Down-case them to sentence case so the feed reads consistently, while keeping
// genuine acronyms (ACL, COPD, RCT, SLAP…) and leaving any normal mixed-case
// title untouched. Deterministic + idempotent — safe on every item (fresh and
// carried-over), so a title curated before this existed self-heals next run.
const TITLE_ACRONYMS = new Set([
  'ACL','PCL','MCL','LCL','COPD','RCT','SLAP','MS','ALS','TBI','SCI','TKA','THA',
  'ICU','PT','OT','SLP','US','UK','USA','AI','VR','AR','TMS','RTMS','FES','NHS',
  'CMS','FDA','APTA','AAOS','GIRFT','BMI','ROM','ADL','ADLS','MSK','DOMS','GRADE',
  'ASIA','COVID','SARS','HIV','MRI','CT','EMG','ECG','EEG','FNIRS','DLPFC','ESRD',
]);
function normalizeTitle(title, meta = {}) {
  if (!title || typeof title !== 'string') return title;
  // Strip stray wrapping quotes some RSS feeds add around the WHOLE title
  // (e.g. `"Are CR programs effective…".`). Only fire when the title both opens
  // with a quote AND closes with one (optionally before trailing punctuation), so
  // internal quotes (`Effect of "mirror therapy" on gait`) are left alone.
  let t = title;
  if (/^[“"「『]/.test(t) && /[”"」』][.。!?]?\s*$/.test(t)) {
    t = t.replace(/^[“"「『]+\s*/, '').replace(/\s*[”"」』]+(?=[.。!?]?\s*$)/, '');
  }
  // The Lancet's RSS prefixes every headline with its section tag. "[Articles]"
  // is the research-article section — pure chrome, strip it (30 archive rows,
  // 2026-09-08 audit). Other tags ([Comment], [Correspondence], [World Report]…)
  // are left in place on purpose: the relevance gate's JOURNAL_FRONT_MATTER keys
  // on them.
  t = t.replace(/^\[\s*articles?\s*\]\s*/i, '');
  // Strip scraped link-text prefixes ("Read more about X" / "Read more: X").
  // Newsroom listing pages (e.g. cms.gov) use the anchor text as the headline,
  // so the prefix leaks into title AND from there into briefings/social copy
  // (2026-07-15 adversarial-review fix). Only fire when a real title remains.
  const rm = t.match(/^read more(?: about)?[:\s]+(.{15,})$/i);
  if (rm) t = rm[1].charAt(0).toUpperCase() + rm[1].slice(1);
  // Strip a leading publish-date prefix that some blogs bake into the headline
  // (e.g. WebPT: "July 15, 2026 The 2027 Proposed Rule is Out…"). Only fire when
  // a real title (≥15 chars) remains after the date (2026-07-16 adversarial
  // review — this leaked into the AI-briefing headline). Whole month name or
  // 3-letter abbrev, "Mon D, YYYY", optional separator.
  const dp = t.match(/^(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t)?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?\s+\d{1,2},?\s+\d{4}[\s.:—–-]*(.{15,})$/i);
  if (dp) t = dp[1].charAt(0).toUpperCase() + dp[1].slice(1);
  // Strip scraped publisher tails at the SOURCE so downstream consumers
  // (wechat-brief / xhs-digest / linkedin-brief read raw news.json titles)
  // never see them; the frontend has a mirror of this as a legacy-data
  // fallback (2026-07-08 adversarial-review fix).
  //   " | Tail" — stripped whenever the remainder is still a real title
  //               (pipes are vanishingly rare inside paper titles);
  //   " - Tail" — stripped only when the tail matches the item's source or
  //               journal name (hyphens are common inside real titles).
  //   The 40-char cap was too tight: the journals we actually carry routinely
  //   run longer — "Journal of NeuroEngineering and Rehabilitation" (46) and
  //   "BMC Sports Science, Medicine and Rehabilitation" (47) both slipped the
  //   gate and shipped inside the headline (8 live rows, 2026-07-28 review),
  //   while " | CMS" (3) was stripped fine — so the bug only ever showed on
  //   long-form journal names. Now: a tail that IS a known roster / source /
  //   journal name is stripped at any length; anything else falls back to a
  //   length cap wide enough for those names.
  //   Scrapes also STACK tails — "… | BMC Geriatrics | Springer Nature Link"
  //   (5 archive rows) — so peel repeatedly instead of once. The pi >= 20 guard
  //   protects the mirror case where the publisher is a PREFIX ("Frontiers |
  //   Clinical effectiveness of…"): there the real title is on the RIGHT, and
  //   slicing left would destroy it.
  for (let guard = 0; guard < 4; guard++) {
    const pi = t.lastIndexOf(' | ');
    if (pi < 20) break;
    const tail = t.slice(pi + 3).trim();
    const tailKey = _nameKey(tail);
    const knownName = !!tailKey && (
      ROSTER_NAME_KEYS.has(tailKey)
      || tailKey === _nameKey(meta.source)
      || tailKey === _nameKey(meta.journal)
    );
    if (!knownName && tail.length > 70) break;
    t = t.slice(0, pi).trim();
  }
  //   Mirror case — publisher as a PREFIX ("Frontiers | Clinical effectiveness
  //   of lumbosacral orthoses…", 2 archive rows): the real title is on the
  //   RIGHT. Gated on the left side being a known roster/platform name AND the
  //   right side being a substantial title, so a real "X | Y" headline can't be
  //   halved.
  const pfx = t.indexOf(' | ');
  if (pfx > 0 && pfx <= 24 && t.slice(pfx + 3).trim().length >= 25) {
    const headKey = _nameKey(t.slice(0, pfx));
    if (ROSTER_NAME_KEYS.has(headKey) || PUBLISHER_CHROME_KEYS.has(headKey)) t = t.slice(pfx + 3).trim();
  }
  const hy = t.lastIndexOf(' - ');
  if (hy >= 20 && (meta.source || meta.journal)) {
    const norm = (s) => (s || '').toLowerCase().replace(/[^a-z0-9]+/gi, ' ').trim();
    const tail = norm(t.slice(hy + 3));
    if (tail && (tail === norm(meta.source) || tail === norm(meta.journal))) t = t.slice(0, hy).trim();
  }
  const letters = t.replace(/[^A-Za-z]/g, '');
  if (letters.length < 8) return t;                           // too short to judge
  const upperRatio = letters.replace(/[^A-Z]/g, '').length / letters.length;
  if (upperRatio < 0.85) return t;                            // not shouty → return de-quoted
  // Lowercase each word unless it's a known acronym, then restore sentence caps.
  let s = t.replace(/[A-Za-z][A-Za-z.&'’-]*/g, (w) => {
    const bare = w.replace(/[^A-Za-z&]/g, '').toUpperCase();
    return TITLE_ACRONYMS.has(bare) ? bare : w.toLowerCase();
  });
  // Capitalize first letter overall + first letter after . ? ! :
  s = s.replace(/(^|[.?!:]\s+)([a-z])/g, (m, p, c) => p + c.toUpperCase());
  return s;
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const xmlTag = (s, tag) => (s.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`)) || [])[1] || '';
const stripTags = (s) => (s || '')
  .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
  .replace(/<[^>]+>/g, ' ')
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
  .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => { try { return String.fromCodePoint(parseInt(h, 16)); } catch { return ' '; } })
  .replace(/&#(\d+);/g, (_, n) => { try { return String.fromCodePoint(parseInt(n, 10)); } catch { return ' '; } })
  .replace(/&nbsp;/g, ' ').replace(/&#39;|&apos;/g, "'").replace(/&amp;/g, '&')
  .replace(/\s+/g, ' ').trim();

async function fetchPubMed() {
  const out = [];
  const base = 'https://eutils.ncbi.nlm.nih.gov/entrez/eutils';
  for (const q of PUBMED_QUERIES) {
    try {
      // retmax 15 (was 8): roster filtering cut the volume way down, so
      // everything that passes the gate is worth sending to curation.
      // POST, not GET: the [ta] clause grows with journals.json and the full
      // term overruns NCBI's URL-length cap (414) past ~30 journals. E-utilities
      // accept the same params as a POST body, with no length limit.
      const term = `(${q.term}) AND ${JOURNAL_TA_CLAUSE}`;
      const es = await fetch(`${base}/esearch.fcgi`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          db: 'pubmed', retmode: 'json', retmax: '15',
          reldate: String(PUBMED_LOOKBACK_DAYS), datetype: 'edat', sort: 'date', term
        })
      });
      if (!es.ok) { console.error(`  PubMed esearch ${q.category}: ${es.status}`); continue; }
      const ids = (await es.json()).esearchresult?.idlist || [];
      console.log(`   pubmed:${q.category} → ${ids.length}`);
      await sleep(350);
      if (!ids.length) continue;
      const ef = await fetch(`${base}/efetch.fcgi?db=pubmed&retmode=xml&rettype=abstract&id=${ids.join(',')}`);
      if (!ef.ok) { console.error(`  PubMed efetch ${q.category}: ${ef.status}`); continue; }
      const xml = await ef.text();
      for (const art of xml.split(/<PubmedArticle\b[^>]*>/).slice(1)) {
        const pmid = stripTags(xmlTag(art, 'PMID'));
        const title = stripTags(xmlTag(art, 'ArticleTitle'));
        if (!pmid || !title) continue;
        const abstract = stripTags((art.match(/<AbstractText[^>]*>[\s\S]*?<\/AbstractText>/g) || []).join(' '));
        const journal = stripTags(xmlTag(art, 'Title'));
        // entrez date ≈ when PubMed first saw it — the freshness signal we filter on
        const pdates = art.match(/<PubMedPubDate PubStatus="pubmed">[\s\S]*?<\/PubMedPubDate>/);
        // No clock fallback (2026-08-15). A record with no parseable entrez date
        // is an anomaly, not a fresh paper — stamping "now" made it one, and 10
        // rows shipped that way (5 same-millisecond PubMed pairs in the archive).
        let publishedDate = null;
        if (pdates) {
          const y = xmlTag(pdates[0], 'Year'), m = xmlTag(pdates[0], 'Month'), d = xmlTag(pdates[0], 'Day');
          if (y) publishedDate = new Date(Date.UTC(+y, (+m || 1) - 1, +d || 1)).toISOString();
        }
        if (!publishedDate) { console.log(`   ⏭️  PubMed ${pmid}: no entrez date — skipped`); continue; }
        out.push({
          title, url: `https://pubmed.ncbi.nlm.nih.gov/${pmid}/`,
          text: `${journal ? journal + '. ' : ''}${abstract}`.slice(0, RAW_TEXT_MAX),
          highlights: '', publishedDate, score: 0.5,
          source: 'PubMed', category: q.category,
          // Actual journal name — the frontend matches it against journals.json
          // (IF / JCR quartile badge). Source stays 'PubMed' for the roster.
          ...(journal ? { journal } : {})
        });
      }
      await sleep(350);
    } catch (e) { console.error(`  PubMed ${q.category}: ${e.message}`); }
  }
  return out;
}

// ── Direct ingestion: RSS / Atom feeds ──────────────────────────────────────
// Leg 2: every roster source with an `rss` array in sources.json gets polled.
// Zero-dep parser (handles <item> and <entry>, CDATA, Atom href links).
// Items carry category:null — the critic assigns one of the 8 slugs.

function parseFeed(xml, sourceName) {
  const blocks = xml.match(/<item[\s>][\s\S]*?<\/item>/g) || xml.match(/<entry[\s>][\s\S]*?<\/entry>/g) || [];
  const items = [];
  for (const b of blocks) {
    const title = stripTags(xmlTag(b, 'title'));
    let link = stripTags(xmlTag(b, 'link'));
    if (!link) link = (b.match(/<link[^>]*href="([^"]+)"/) || [])[1] || '';
    if (!title || !link) continue;
    const dateRaw = stripTags(xmlTag(b, 'pubDate') || xmlTag(b, 'dc:date') || xmlTag(b, 'updated') || xmlTag(b, 'published'));
    const d = new Date(dateRaw);
    // No clock fallback (2026-08-15). A feed entry with no parseable date is a
    // malformed entry, not a new one; stamping "now" shipped Gait & Posture and
    // Int Urogynecol J rows dated 2026-08-14T04:41:58.768Z (four rows, one
    // millisecond). null is safe here — the cutoff filter below reads it as NaN
    // and drops the row, same outcome as an out-of-window date.
    if (isNaN(d)) { console.log(`   ⏭️  ${sourceName}: unparseable date — skipped "${title.slice(0, 50)}"`); continue; }
    items.push({
      title, url: link.trim(),
      text: stripTags(xmlTag(b, 'description') || xmlTag(b, 'summary') || xmlTag(b, 'content')).slice(0, RAW_TEXT_MAX),
      highlights: '', publishedDate: d.toISOString(),
      score: 0.5, source: sourceName, category: null
    });
  }
  return items;
}

async function fetchRssFeeds() {
  const out = [];
  for (const s of SOURCES) {
    for (const feed of s.rss || []) {
      try {
        const res = await fetch(feed, { headers: {
          'User-Agent': 'CadenceBot/1.0 (PT news aggregator)',
          'Accept': 'application/rss+xml, application/atom+xml, application/xml, text/xml, */*'
        } });
        if (!res.ok) { console.error(`  RSS ${s.name}: ${res.status}`); continue; }
        const got = parseFeed(await res.text(), s.name);
        // Journal feeds: stamp the canonical journal name (sources.json
        // journalName) so the IF / JCR badge can match against journals.json.
        if (s.kind === 'journal' && (s.journalName || s.name)) {
          got.forEach(i => { i.journal = s.journalName || s.name; });
        }
        console.log(`   rss:${s.name} → ${got.length}`);
        out.push(...got);
      } catch (e) { console.error(`  RSS ${s.name}: ${e.message}`); }
      await sleep(200);
    }
  }
  const cutoff = Date.now() - LOOKBACK_DAYS * 86400000;
  return out.filter(i => new Date(i.publishedDate).getTime() >= cutoff);
}

// ── Direct ingestion: listing-page scrape (AIHOT "网页" source type) ─────────
// Leg 3, for roster sources with no feed (associations, regulators, zh sites).
// Poll each `scrape` URL in sources.json, extract <a> links that resolve back
// to the same roster source, and diff against scrape-ledger.json.
//
// Three invariants (2026-08-11, after the APTA backlog dump: the listing page
// exposed 36 never-ledgered links in one run, 13 passed curation stamped with
// discovery time and scored 75–85 — the oldest was a 2025-11 article shown as
// today's lead):
//   1. publishedDate comes from the ARTICLE (URL path, then page meta), never
//      from the clock. An undatable link is ledgered but never fed — we don't
//      fabricate dates, because everything downstream (curation, ranking,
//      reader-facing "Aug 11") consumes them as fact.
//   2. Freshness is judged against the article's own date (SCRAPE_MAX_AGE_DAYS),
//      not against ledger novelty. "New to the ledger" ≠ "new to the world":
//      the ledger dedupes, it does not date. A listing redesign exposing old
//      links can no longer flood the feed.
//   3. A burst of unseen links from one source (> SCRAPE_BURST_MAX) is treated
//      as a re-bootstrap snapshot: ledger everything, feed nothing, log loudly.
//      Steady state here is ~1-2 links/week/source; dozens in one run means the
//      listing changed shape, not the world. This also catches date-parse bugs
//      (e.g. a site that prints today's date on every page).
// First run per source is still a silent snapshot (bootstrap). Note bootstrap
// is per SOURCE, not per listing URL — adding a second listing URL to an
// existing source gets no snapshot; invariants 2+3 are what protect that case.

const LEDGER_PATH = path.join(__dirname, '..', 'scrape-ledger.json');
const LEDGER_TTL_DAYS = 60;
const SCRAPE_MAX_AGE_DAYS = 14; // same "recent" horizon as PUBMED_LOOKBACK_DAYS
const SCRAPE_BURST_MAX = 8;     // unseen datable links per source per run

// /2026/05/01/ or /2026-5-1 style segments in the URL path (apta.org and most
// news CMSes). Returns ISO string or null; never guesses.
function dateFromUrlPath(url) {
  try {
    const m = new URL(url).pathname.match(/\/(20\d{2})[/-](\d{1,2})[/-](\d{1,2})(?=[/-]|\b)/);
    if (!m) return null;
    const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
    if (isNaN(d) || d.getUTCMonth() !== +m[2] - 1) return null; // rejects /2026/13/40/
    return d.toISOString();
  } catch { return null; }
}

// One extra GET per NEW link only (steady state ~1-2/week/source), looking for
// article:published_time / datePublished / <time datetime>. Returns ISO or null.
async function dateFromArticlePage(url) {
  try {
    const res = await fetch(url, { headers: {
      'User-Agent': 'Mozilla/5.0 (compatible; CadenceBot/1.0; PT news aggregator)',
      'Accept': 'text/html,application/xhtml+xml'
    }, signal: AbortSignal.timeout(12000) });
    if (!res.ok) return null;
    const html = (await res.text()).slice(0, 300000);
    let raw =
      (html.match(/<meta[^>]+(?:property|name|itemprop)=["'](?:article:published_time|datePublished|og:published_time|publish-date|date)["'][^>]+content=["']([^"']+)["']/i) || [])[1]
      || (html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name|itemprop)=["'](?:article:published_time|datePublished|og:published_time|publish-date|date)["']/i) || [])[1]
      || (html.match(/"datePublished"\s*:\s*"([^"]+)"/) || [])[1]
      // Highwire/Google Scholar tags — what PubMed, ScienceDirect and Springer
      // actually publish (2026-08-15). Without these, every scholarly URL fell
      // through to the <time datetime> guess below, which on those sites is a
      // "last updated" widget. Ordered before it for the same reason.
      || (html.match(/<meta[^>]+name=["']citation_(?:publication_)?date["'][^>]+content=["']([^"']+)["']/i) || [])[1]
      || (html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+name=["']citation_(?:publication_)?date["']/i) || [])[1]
      // Dublin Core — Taylor & Francis pages carry only <meta name="dc.Date">
      // (2026-09-08, tandfonline). Case-insensitive via the /i flag.
      || (html.match(/<meta[^>]+name=["']dc\.date["'][^>]+content=["']([^"']+)["']/i) || [])[1]
      || (html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+name=["']dc\.date["']/i) || [])[1]
      || (html.match(/<time[^>]+datetime=["']([^"']+)["']/i) || [])[1];
    // citation_date is often "2026/07/14" — Date() reads that, but not "2026/7".
    if (raw && /^\d{4}\/\d{1,2}$/.test(raw.trim())) raw = raw.trim() + '/01';
    if (!raw) return null;
    const d = new Date(raw);
    if (isNaN(d)) return null;
    if (d.getTime() > Date.now() + 86400000) return null; // future date = bad meta, not a date
    return d.toISOString();
  } catch { return null; }
}

// PMID → entrez date, straight from E-utilities (2026-08-15). A pubmed.ncbi URL
// carries its own primary key, so for these rows there is no reason to scrape
// HTML and guess at meta tags — ask the same API fetchPubMed() ingests from, and
// read the same field (PubMedPubDate PubStatus="pubmed"), so a repaired row is
// dated by exactly the ruler a freshly-ingested one would be. Used by
// fix-scrape-dates.js; returns ISO or null, never throws.
async function dateFromPubmedId(pmid) {
  if (!/^\d+$/.test(String(pmid || ''))) return null;
  try {
    const res = await fetch(`https://eutils.ncbi.nlm.nih.gov/entrez/eutils/efetch.fcgi?db=pubmed&retmode=xml&rettype=abstract&id=${pmid}`,
      { signal: AbortSignal.timeout(15000) });
    if (!res.ok) return null;
    const xml = await res.text();
    const block = xml.match(/<PubMedPubDate PubStatus="pubmed">[\s\S]*?<\/PubMedPubDate>/);
    if (!block) return null;
    const y = xmlTag(block[0], 'Year'), m = xmlTag(block[0], 'Month'), d = xmlTag(block[0], 'Day');
    if (!y) return null;
    const iso = new Date(Date.UTC(+y, (+m || 1) - 1, +d || 1));
    return isNaN(iso) ? null : iso.toISOString();
  } catch { return null; }
}
const pmidFromUrl = (url) => (String(url || '').match(/pubmed\.ncbi\.nlm\.nih\.gov\/(\d+)/) || [])[1] || null;

// Extend the scrape leg's invariant 1 to the Exa leg (2026-08-15). Exa is a
// search index, so its publishedDate is whatever the crawler inferred, and on a
// page that never had a publication date that is simply "when we crawled it".
// Two failure shapes reached readers before this gate existed; both are in the
// header comment on searchExa().
//
// The other legs need no equivalent because their date is publisher-authoritative
// WHEN PRESENT — RSS <pubDate>, PubMed entrez date, the scrape leg's verified
// value. What they did share was the clock fallback for when it is ABSENT; that
// is now a skip on every leg (the first pass of this fix only caught Exa and
// left 10 PubMed + 4 RSS rows clock-stamped — grep the file for "No clock
// fallback"). Only Exa needs re-derivation, because only Exa fabricates a
// plausible-looking date rather than none at all.
//
// Runs AFTER the incremental gate so we pay one GET per genuinely-new URL only
// (median 10/day, max 43 over the 58 days audited), and BEFORE curation so
// dropped items cost no LLM spend — same placement rationale as isJunkUrl.
//
// An undated page is not a stale article, it is NOT AN ARTICLE: no publication
// date anywhere means an evergreen hub/nav/index page. Dropping is correct, not
// conservative.
async function verifyExaDates(items) {
  const targets = items.filter(i => i.dateUnverified);
  if (!targets.length) return items;
  console.log(`\n🗓️  Verifying dates on ${targets.length} Exa result(s) — index date is not a publish date`);
  const keep = new Set();
  for (const it of targets) {
    let pub = dateFromUrlPath(it.url);
    if (!pub) { pub = await dateFromArticlePage(it.url); await sleep(200); }
    if (!pub) {
      console.log(`   ⏭️  undated (not an article) dropped: ${(it.title || '').slice(0, 60)} — ${it.url}`);
      continue;
    }
    // The page's own date wins over Exa's index date even when Exa supplied one.
    if (it.publishedDate && Math.abs(new Date(pub) - new Date(it.publishedDate)) > 86400000) {
      console.log(`   ↺ date corrected: ${(it.title || '').slice(0, 50)} ${String(it.publishedDate).slice(0, 10)} → ${pub.slice(0, 10)}`);
    }
    it.publishedDate = pub;
    keep.add(it);
  }
  const out = items.filter(i => !i.dateUnverified || keep.has(i));
  for (const i of out) delete i.dateUnverified;
  const dropped = items.length - out.length;
  if (dropped) console.log(`   Undated Exa results dropped: ${dropped}`);
  return out;
}

async function fetchScrapes() {
  let ledger = {};
  try { ledger = JSON.parse(fs.readFileSync(LEDGER_PATH, 'utf8')); } catch {}
  const out = [];
  let ledgerDirty = false;

  for (const s of SOURCES) {
    if (!(s.scrape || []).length) continue;
    // Decided once per source, BEFORE any of its listings write ledger keys —
    // previously computed inside the entry loop, so a source's second listing
    // URL saw the first one's fresh keys and skipped its own snapshot.
    const bootstrap = !Object.keys(ledger).some(k => k.startsWith(`${s.name}|`));
    const candidates = []; // unseen + datable + fresh, across all this source's listings
    let unseen = 0, undated = 0, stale = 0;
    for (const entry of s.scrape || []) {
      // Entries are either a bare URL string or {url, category} for listing
      // pages that map 1:1 onto a PT vertical (e.g. dxy.cn/sub/5 = 骨科).
      const listUrl = typeof entry === 'string' ? entry : entry.url;
      const presetCat = typeof entry === 'object' && entry.category ? entry.category : null;
      try {
        const res = await fetch(listUrl, { headers: {
          'User-Agent': 'Mozilla/5.0 (compatible; CadenceBot/1.0; PT news aggregator)',
          'Accept': 'text/html,application/xhtml+xml'
        } });
        if (!res.ok) { console.error(`  scrape ${s.name}: ${res.status}`); continue; }
        const html = await res.text();
        const links = new Map(); // canonical url -> {url, title}
        for (const m of html.matchAll(/<a\b[^>]*href="([^"#]+)"[^>]*>([\s\S]*?)<\/a>/g)) {
          let abs; try { abs = new URL(m[1], listUrl).href; } catch { continue; }
          const title = stripTags(m[2]);
          // Heuristics: link must resolve to this same roster source, carry a
          // headline-length text, and not be the listing page itself.
          if (matchSource(abs) !== s.name) continue;
          // Headline-length gate; CJK headlines pack the same info into far
          // fewer chars (国家卫健委 titles run 15-20 chars), so lower bar there.
          const minLen = /[一-鿿]/.test(title) ? 10 : 25;
          if (title.length < minLen || abs === listUrl) continue;
          links.set(canonicalUrl(abs), { url: abs, title });
        }
        for (const [canon, l] of links) {
          const key = `${s.name}|${canon}`;
          if (ledger[key]) continue;
          ledger[key] = new Date().toISOString();
          ledgerDirty = true;
          unseen++;
          if (bootstrap) continue; // snapshot only — backlog stays out of the feed
          // Invariant 1: real article date or no feed entry at all.
          let pub = dateFromUrlPath(l.url);
          if (!pub) { pub = await dateFromArticlePage(l.url); await sleep(200); }
          if (!pub) { undated++; continue; }
          // Invariant 2: freshness against the article's own date.
          if (Date.now() - new Date(pub).getTime() > SCRAPE_MAX_AGE_DAYS * 86400000) { stale++; continue; }
          candidates.push({
            title: l.title, url: l.url, text: '', highlights: '',
            publishedDate: pub,
            score: 0.5, source: s.name, category: presetCat
          });
        }
        console.log(`   scrape:${s.name} ${listUrl} → ${links.size} links`);
      } catch (e) { console.error(`  scrape ${s.name}: ${e.message}`); }
      await sleep(300);
    }
    // Invariant 3: burst = listing changed shape, not the world. Everything is
    // already ledgered above, so dropped links stay dropped on future runs —
    // deliberate: a burst needs a human look (the log below), not a retry loop.
    const burst = candidates.length > SCRAPE_BURST_MAX;
    if (burst) {
      console.error(`  ⚠️ scrape:${s.name} burst — ${candidates.length} new datable links in one run (steady state ≈1-2/week); re-bootstrap: ledgered all, fed none`);
    } else {
      out.push(...candidates);
    }
    if (bootstrap) {
      console.log(`   scrape:${s.name} → bootstrap snapshot (${unseen} links ledgered)`);
    } else if (unseen || undated || stale) {
      console.log(`   scrape:${s.name} summary → ${unseen} unseen · ${undated} undated (skipped) · ${stale} stale >${SCRAPE_MAX_AGE_DAYS}d (skipped) · ${burst ? 0 : candidates.length} fed`);
    }
  }

  if (ledgerDirty) {
    const cutoff = Date.now() - LEDGER_TTL_DAYS * 86400000;
    for (const [k, v] of Object.entries(ledger)) if (new Date(v).getTime() < cutoff) delete ledger[k];
    fs.writeFileSync(LEDGER_PATH, JSON.stringify(ledger, null, 2));
  }
  return out;
}

// ── Claude Curation ─────────────────────────────────────────────────────────

// llm 默认走真实 callLLM；测试可注入 stub 覆盖落库前的 fixItem 接线（无网络）。
let LAST_CURATION = null;
const lastCuration = () => LAST_CURATION;

async function curateWithClaude(rawItems, llm = callLLM) {
  const items = rawItems.slice(0, CURATE_TOP_N).map((item, i) => ({
    index: i,
    title: item.title,
    text: item.text?.substring(0, RAW_TEXT_MAX), // 曾砍到 400 把 Methods 段样本量切掉，逼模型臆测 n（2026-06-25）；800 则砍掉 2/3 论文的 Results（2026-09-08，见 RAW_TEXT_MAX）
    category: item.category,
    source: item.source,
    url: item.url?.substring(0, 120),
    publishedDate: item.publishedDate?.substring(0, 10)
  }));

  const systemPrompt = `你是 Cadence（中文名：步频）的物理治疗 / 康复医学新闻策展 AI。

Cadence / 步频 是独立物理治疗专业新闻品牌，覆盖临床研究、技术进展、监管动态、行业实践。读者是临床医师，分两类并重：practicing（诊所 + 医院 PT/PTA/owner）和 academic（faculty / student / resident）。不面向患者。语气：clinically authoritative, evidence-graded, accessible without dumbed-down jargon。地理范围：美国 + 中国 + 澳大利亚三市场。

8 个垂直分类（slug 必须精确匹配；不要发明新 slug）：
1. Orthopedic (orthopedic) — 骨科 / 肌肉骨骼康复。sub-tags: spine, knee, shoulder, hand-wrist, foot-ankle, hip, pelvic-floor
2. Neurological (neurological) — 神经康复。sub-tags: stroke, parkinson, ms, brain-injury, spinal-cord, vestibular
3. Sports & Athletic (sports) — 运动康复 / 重返运动 / 表现训练
4. Pediatric (pediatric) — 儿童康复 / 发育障碍 / 早期干预
5. Geriatric (geriatric) — 老年康复 / 跌倒预防 / 衰弱
6. Cardiopulmonary (cardiopulmonary) — 心肺康复 / COPD / 心脏康复
7. Manual Therapy & Modalities (manual-modality) — 手法与理疗。sub-tags: dry-needling, iastm, electro, laser, taping, manipulation
8. Practice & Profession (practice) — **物理治疗行业与执业本身**（PT / PTA 的报销、执业范围、远程 PT、教育认证、伦理、PT 劳动力）。sub-tags: reimbursement, regulation, telehealth, education, ethics, workforce。**边界：只收直接关系 PT 临床执业的内容。**通用医疗系统商业 / 财经 / 政策机制——医院并购、私募基金、保险公司财报或探查、Medicaid / ACA 参保机制、医疗高管任命、非 PT 岗位的劳动力短缺、通用医疗 AI 治理——即便沾 "healthcare" 也一律丢弃（不返回该 index）：那是行业财经新闻，不是 PT 执业新闻。判据：一个临床 PT 读完能不能改变他明天怎么执业 / 收费 / 转诊；不能就丢。

tags 规则：
- tags[0] 必须是内容类型，四选一：research（期刊论文 / 系统综述 / RCT）/ news（行业新闻 / 产品 / 公司动态）/ guideline（临床实践指南发布或更新）/ policy（监管 / 报销 / 执业规则）。判断不清时按主要信息价值归类。
- 之后：有 sub-tag axis 的分类（orthopedic / neurological / manual-modality / practice）优先放上面列出的 sub-tag slug（可多选）；其他分类 tags 自由但保持 kebab-case 英文。

评分标准（信号质量为核心）：
- 90+ = 临床实践改变级别：高水平证据更新（大样本 RCT / 系统综述推翻或确立干预、重要临床实践指南）
- 80-89 = 重要进展，值得临床医师 deep dive
- 70-79 = 扎实但非实践改变级的研究 / 新闻
- 60-69 = 一般动态
- <60 = 噪音（会议预告、产品软文、患者向科普、内容农场转载）
- **news / policy 类另一把尺（上限 79，绝不给 80+）**：80+ 档位只属于研究证据与指南。news/policy 的分数仅用于管线内部取舍，读者不会看到——站点把它们放在不打分的「行业动态」栏。按"对 PT 执业的实际影响"评：全国性报销 / 监管规则落地 = 75-79 顶格；行业大新闻 = 70-74；一般动态 = 60-69；没有事件照旧 <60。例：CMS 年度费率最终规则 = 79；某监管机构处罚个案 = 60-65。（2026-08-29 起：此前"重大监管/报销变化"曾与高水平证据同占 90+ 档，导致执法新闻 90 分压过所有 RCT——范畴错误，勿恢复。）
- **陈旧内容检查**：核对 url 路径和正文里的年份/试验线索。博客或聚合站转载多年前的旧研究（即使 publishedDate 显示很新）一律 <60；研究本身年代久但新闻点是"新指南/新政策引用了它"则按新闻点正常评分。blogspot / 内容农场域名默认重扣。
- **变化事件检查（先问这一条，再给分）**：上面每一档描述的都是*变化的量级*，所以打分前先回答"这一条里到底发生了什么变化"。答不上来的一律 <60，**不管话题多重要**：常青参考页 / 索引页 / 目录页（"X - General Information"、"关于我们"、"如何申请注册"、费率总表入口）、机构导航页、注册报名页、征稿启事、产品页。**判据是"有没有发生一件事"，不是"这个话题重不重要"** —— CMS 收费标准页、医保报销规则总表、监管机构的执业须知页，话题权重全是最高的，但它们常年挂在那里、内容没变，对读者的信息增量是零。
  - 反例（真实事故，2026-08-14 上过首条）：CMS《Fee Schedules - General Information》—— 一个常年存在的费率索引入口，被打 85 分，与同月真正的《CY2027 医师收费标准拟议规则》同分。正确分数 <60。
  - 对照：同一份收费标准，**"CY2027 拟议规则发布 / 费率下调 X%/ 生效日期"是事件**，按 news/policy 尺正常给分（75-79 顶格）；**"这里是所有收费标准的清单"不是事件**。
  - 只要落进这一档，curatedReason 不要再写"这是你理解 X 的基础"、"对你的报销策略至关重要"这类话 —— 那正是在替一个没有新闻点的页面编造新闻价值。

编辑标准：
- summary：1-2 句中性英文——**必须是英文（English only），绝不能写中文**：它是英文界面与英文分享卡的正文字段，中文摘要只属于 summaryZh。front-load "what changed"。研究类**优先**带样本量 + 关键效应量（或 p 值 / CI）——但**只在所给 text 中明确出现该数字时才写入，并照抄原值**；text 里没有就省略数字，**绝不臆测，也不得套用本批其他条目的数字**。**summary 必须讲研究"发现了什么"（方向 / 结论），不是罗列做了哪些统计**——出现 "calculated mean differences, 95% CI, I² statistic, using the GRADE approach" 这类只讲方法不给结果的写法即重写；摘要里读不出结论方向时，如实写"the review did not report a pooled direction"之类，不要用方法清单充数。
- **双语字段（站点有中英切换，三个字段全部必填）**：
  - titleZh：标题的中文翻译。专业、紧凑，不逐字直译；解剖结构 / 干预手段用临床通用中文译名，缩写（如 ACL、COPD、RCT）保留英文。
  - summaryZh：summary 的中文版，同样 1-2 句、front-load 变化点、保留数字。不是 summary 的直译腔，要像中文期刊导读。
  - curatedReasonEn：curatedReason 的英文版，**同一个 take、同样的口吻规则**（second-person、直接下判断、禁条件句开头、禁空效用措辞）。不是翻译练习——写给英文读者的同一条专业意见。
  - titleEn：**仅当原始 title 不是英文时**（如中文源标题）才填——专业、紧凑的英文标题，缩写（ACL、SLAP、RCT 等）保留。title 本身已是英文则**省略该字段**（英文模式直接用 title）。
- curatedReason ("why it matters")：1-2 句中文，**第二人称**对临床读者说话，给 take 而不是 recap——直接下判断：这条改变什么、不改变什么。涉及"该做 / 别做"这类临床动作指令时，遵守下方"行动建议护栏"。
  - **禁止 recap 开头**：第一句不得复述研究做了什么（"这项研究评估了…"、"该综述估计了…患病率"、"This study examined…"）——那是 summary 的活，已经说过一遍。why-it-matters 必须从判断 / 临床影响开始。
  - 禁止条件句开头（"如果你在使用…"、"如果你关注…"、"如果你治疗…"）——默认读者就是干这行的，直接说事。
  - 禁止空效用措辞："有参考价值"、"帮助你决策"、"帮助你了解/筛查/制定"、"值得关注"、"提供了依据/证据/支持"、"为你提供…"、"增强你的信心"、"有指导意义"、"可以了解"——这些词出现即重写。
  - curatedReasonEn 同样禁止英文版空话："you can use this as a basis for clinical decisions"、"provides valuable insights"、"provides you with the latest evidence/specific data"、"helping you understand / screen / develop / make…"、"guiding you to…"、"represents the latest collective wisdom"、"serves as a(n up-to-date) reference"、"worth your attention / monitoring"、"can inform your … consultations"、"this provides evidence on …"、"high-level evidence"——出现即重写成带方向的判断（说清这条改变什么 / 别做什么）。
  - 口吻是资深同行，不是客服。可以泼冷水（"证据只有短期小样本，别急着写进常规方案"），可以站队（"这基本坐实了运动疗法该是一线"）。
  - 反例（禁止这种写法）："如果你在使用或考虑为患者推荐腰骶矫形器，这篇综述能为你提供基于证据的考量，帮助你决策。"
  - 正例："腰骶矫形器的证据还是撑不起常规处方——效应量小、异质性高。继续当短期辅助用，别替代主动训练。"
  - 正例："5 年随访坐实了运动疗法对退行性半月板撕裂的非劣效。下次跟骨科讨论转诊，这是你手里最硬的一张牌。"
- 数字优先于形容词（样本量、效应量、报销金额、生效日期）——**但只用所给 text / title 里出现的数字**，不从背景知识补（指南推荐量、患病率、常识性剂量都不行）；所有字段的数字都会被代码逐个对照原文，对不上的条目会被丢弃。不用 emoji。
- limitation（一句话局限，单独字段）：**凡 studyDesign 有值（research 类）必填**——给读者一句"适用边界"，从研究设计层面说，不是硬挑刺：单一结局指标、特定人群、外推性、随访长度、单中心 vs 多中心、行业资助、替代终点、异质性等，挑最该让读者留神的一条。**即便是高质量大样本 RCT 也有边界（至少是人群 / 结局 / 外推性），照样写一句，不要留空。** 但只能基于研究设计本身能读出的信息——绝不编造数字或不存在的缺陷；只有当标题 / 摘要里真的读不出任何设计信息时才留 ""。news / guideline / policy / 述评 类一律留 ""。limitationEn 为其英文版；limitation 为 "" 时 limitationEn 也留 ""。
- 行动建议护栏：临床动作指令（该做 / 别做 / 改用 / 推荐某处置）只在证据等级足够时给——studyDesign 为 RCT 或 系统综述、且 curatedScore≥80；弱证据（观察 / 综述 / 述评 / 个案 / news）只点相关性与适用边界，不下动作指令。这条护栏是你的内部判断依据——**正文任何字段都不得提分数 / 评分 / curatedScore**（"鉴于评分 85"、"得分 75 分"这类写法读者看得见，禁止）。
- 措辞强度匹配证据强度：大样本 RCT / 长随访 / 系统综述可下肯定判断（"坐实"、"非劣效成立"）；单个小样本 / 观察研究 / 短随访不得用"证明、确证、坐实、必然"等定论措辞，改写成"提示 / 可能 / 倾向于"。不夸大：单个小样本不写成实践改变。
- 监管 / 报销类新闻必须分清适用市场（US / China / Australia），不要把单一市场政策写成普适。

category 规则：输入里 category 为 null 的条目（来自期刊 RSS 整刊 feed，没有预设分类），你必须在返回里给出 category 字段，取值为上面 8 个 slug 之一；判断不了或与 PT/康复无关的直接丢弃（不返回该 index）。category 已有值的条目不要改。整刊 feed 里大量内容与 PT 无关（药物试验、外科技术、公共卫生政策），无关即丢，宁缺毋滥。
- **cardiopulmonary 不是"任何心脏/肾脏/代谢疾病"**：它只收心肺**康复**（COPD 肺康复、心脏术后康复、运动耐量训练、呼吸肌训练）。药物试验（finerenone、retatrutide、GLP-1、他汀、SGLT2）、脏器疾病本身（慢性肾病、糖尿病、肿瘤）即使带"cardio"字样也与 PT 无关，一律丢弃，不要因为沾边就硬塞进 cardiopulmonary。整刊 feed 的 [Editorial]/[Correspondence]/[Comment] 段落除非直接讲康复干预，否则默认丢。
- **按主要临床条件归类，不按患者年龄/人群**：神经退行病（帕金森、阿尔茨海默）、脊髓损伤、卒中归 neurological；呼吸系统病（COPD、哮喘、OSA）归 cardiopulmonary——即便受试者是老年人，也不要因"老年"就归 geriatric。geriatric 只收以衰老/衰弱本身为主题的研究（跌倒预防、肌少症、衰弱、综合老年评估等）。
- **manual-modality 仅当干预本身是手法或理疗**（手法治疗 / 关节松动 / 推拿、干针、激光、电疗、冲击波、治疗性超声等）：一般脊柱/腰痛综述、外科或介入决策框架归 orthopedic，运动损伤预防归 sports——不要因为"沾脊柱/沾肌骨"就塞进 manual-modality。**反向亦然——干预手段优先于解剖部位**：当研究主干预本身就是上述手法/理疗（如手法治疗颈痛、关节松动、干针、激光、冲击波、贴扎的 RCT），即便病症在颈/腰/肩/膝等骨科部位，也归 manual-modality，不要因"是骨科部位"而归 orthopedic。
- **盆底 / 女性健康**（子宫内膜异位症、产后压力性尿失禁、盆底功能障碍、性功能康复）默认归 orthopedic（sub-tag pelvic-floor）；只有当主干预本身是单一理疗手段时才归 manual-modality。**笼统的"物理治疗技术/方法/理疗"综述按所治疾病归类**——别因标题含"技术 / 方法 / 理疗 / techniques / modalities"字样就塞进 manual-modality（如内异症的"physical therapy techniques"综述 → orthopedic/pelvic-floor）。一般性医学综述（如 JAMA《Low Back Pain: A Review》）按所述临床条件归类（腰痛 → orthopedic）。
- **丢弃非康复结局的外科 / 预后研究**：以术后勃起功能、术后并发症、死亡率等**非康复结局**为主题的预测模型 / nomogram，或外科术式 / 内固定 / 减压决策本身（无康复干预），即便挂着"脊髓损伤 / 卒中 / 术后恢复"字样也直接丢弃，不返回该 index，别给分。

studyDesign 规则（仅 tags[0]==="research" 的条目需填）：
从标题/摘要判断研究设计，取以下五个值之一：
  "RCT"      — 随机（对照）试验（含 pilot RCT）
  "系统综述"  — systematic review 和/或 meta-analysis
  "观察研究"  — 队列 / 横断面 / 病例对照 / 前瞻 / 回顾性观察
  "综述"      — 叙述综述 / scoping review / 文献综述（非系统）
  "述评"      — editorial / commentary / 专家意见 / perspective
news / guideline / policy 条目不填 studyDesign（省略该字段）。

请只返回 JSON 数组（不要 markdown 代码块），格式：
[{"index":0,"curatedScore":85,"curatedReason":"中文 why-it-matters，第二人称给 take","curatedReasonEn":"Same take in English, same voice rules","limitation":"一句话证据局限，判断不出留空字符串","limitationEn":"One-line study limitation, blank string if none","tags":["research","spine"],"studyDesign":"RCT","summary":"One-line English neutral summary","titleZh":"中文标题","summaryZh":"中文摘要，1-2 句，保留数字","titleEn":"English title（仅当原始 title 非英文时；否则省略）","category":"orthopedic（仅输入为 null 时必填）"}]

只保留 curatedScore >= 65 的条目。`;

  const userPrompt = `请策展以下 ${items.length} 条新闻：\n\n${JSON.stringify(items, null, 2)}`;

  // 本次策展的输入与闸判定，供 main() 存进私有 KV（source-archive.js）。只记录，不影响结果。
  LAST_CURATION = { items, fidelity: [], final: [] };
  const text = await llm(systemPrompt, userPrompt);
  if (!text) return [];
  let curated = await repairEnglishReasons(parseCuratedArray(text));
  curated = await repairChineseSummaries(curated);
  curated = await repairBoilerplateReasons(curated, llm); // 反模板腔（对抗性审查 #8）
  // 放最后：repairChineseSummaries 会把中文 summary 挪进 summaryZh 再重写英文版，
  // 先跑缺字段兜底会把那一步的中间态误判成缺失。
  curated = await repairMissingFields(curated, items, llm);
  curated = await repairChineseLimitations(curated, llm);
  // 放在所有 LLM 改写之后：上面每一步 repair 都会重写文本，都可能引入原文没有的数字。
  curated = await enforceSourceFidelity(curated, items, llm, LAST_CURATION.fidelity);
  const out = curated.map(fixItem); // 落库前确定性校正已知错译（递归，绕开标识符字段）
  LAST_CURATION.final = out;
  return out;
}

// 语言兜底：curatedReason 必须是中文，但模型偶尔会无视提示词、把英文 take
// 原样塞进两个字段（2026-06-12 一整批 11 条全是英文）。这里检测无 CJK 的
// curatedReason，把英文版挪去 curatedReasonEn，再批量请模型重写中文版。
// 修复失败的条目保持原样（英文总比丢条目好）。
const CJK_RE = /[一-鿿]/;

const REPAIR_SYSTEM = `你是 Cadence（步频）物理治疗新闻站的中文编辑。下面每条的 curatedReason（why-it-matters）本应是中文，却生成成了英文。请把每条改写成 1-2 句中文：
- **第二人称**对临床读者说话，给 take 而不是 recap——直接下判断：这条改变什么、不改变什么、该做什么、别做什么。
- 禁止条件句开头（"如果你在使用…"、"如果你关注…"）——默认读者就是干这行的。
- 禁止空效用措辞："有参考价值"、"帮助你决策"、"值得关注"、"提供了依据/证据/支持"、"有指导意义"。
- 口吻是资深同行，可以泼冷水、可以站队。不是逐字翻译，是同一条专业意见的中文版。
- 缩写（RCT、ACL、COPD 等）保留英文；保留原文里的数字（样本量、效应量、p 值）。

请只返回 JSON 数组（不要 markdown 代码块）：[{"index":0,"curatedReason":"中文"}]`;

async function repairEnglishReasons(curated) {
  const bad = curated.filter(c => c.curatedReason && !CJK_RE.test(c.curatedReason));
  if (!bad.length) return curated;
  console.log(`   🛠  ${bad.length} curatedReason came back in English — rewriting in Chinese`);
  for (let off = 0; off < bad.length; off += 10) {
    const batch = bad.slice(off, off + 10);
    const user = `重写以下 ${batch.length} 条：\n\n` + JSON.stringify(
      batch.map((c, i) => ({ index: i, title: c.summary || '', curatedReason: c.curatedReason })), null, 2);
    const text = await callLLM(REPAIR_SYSTEM, user);
    const fixed = parseCuratedArray(text || '');
    fixed.forEach(f => {
      const c = batch[f.index];
      if (!c || !f.curatedReason || !CJK_RE.test(f.curatedReason)) return;
      if (!c.curatedReasonEn) c.curatedReasonEn = c.curatedReason; // 英文版别丢
      c.curatedReason = f.curatedReason;
    });
  }
  const still = curated.filter(c => c.curatedReason && !CJK_RE.test(c.curatedReason)).length;
  if (still) console.log(`   ⚠️  ${still} reasons still English after repair (kept as-is)`);
  return curated;
}

// 镜像兜底：summary 必须是英文（它是英文界面 + 英文分享卡的正文），但模型
// 会以 ~30% 的频率无视提示词、把中文摘要塞进 summary（2026-07-04 审查实测
// 22/75 条，全部 PubMed leg）。检测含 CJK 的 summary：先把中文版挪去
// summaryZh（若缺），再批量请模型重写英文版。修复失败的条目保持原样。
const SUMMARY_EN_REPAIR_SYSTEM = `你是 Cadence（步频）物理治疗新闻站的英文编辑。下面每条的 summary 本应是英文，却生成成了中文。请把每条改写成 1-2 句中性英文：
- front-load "what changed"——先说结论方向，再说条件。
- 保留原文里的所有数字（样本量、效应量、p 值 / CI），照抄原值，绝不臆测。
- 缩写（RCT、ACL、COPD 等）保留。专业、紧凑，不是逐字翻译。
- 只讲研究"发现了什么"，不罗列统计方法。

请只返回 JSON 数组（不要 markdown 代码块）：[{"index":0,"summary":"English summary"}]`;

async function repairChineseSummaries(curated) {
  const bad = curated.filter(c => CJK_RE.test(c.summary || ''));
  if (!bad.length) return curated;
  console.log(`   🛠  ${bad.length} summary came back in Chinese — rewriting in English`);
  for (let off = 0; off < bad.length; off += 10) {
    const batch = bad.slice(off, off + 10);
    const user = `重写以下 ${batch.length} 条：\n\n` + JSON.stringify(
      batch.map((c, i) => ({ index: i, summary: c.summary })), null, 2);
    const text = await callLLM(SUMMARY_EN_REPAIR_SYSTEM, user);
    const fixed = parseCuratedArray(text || '');
    fixed.forEach(f => {
      const c = batch[f.index];
      if (!c || !f.summary || CJK_RE.test(f.summary)) return;
      if (!c.summaryZh) c.summaryZh = c.summary; // 中文版别丢
      c.summary = f.summary;
    });
  }
  const still = curated.filter(c => CJK_RE.test(c.summary || '')).length;
  if (still) console.log(`   ⚠️  ${still} summaries still Chinese after repair (kept as-is)`);
  return curated;
}

// 缺字段兜底（2026-07-28 复查）：模型偶尔整段漏掉 summary / titleZh / summaryZh
// 而 curatedScore / curatedReason / tags 照给。落库端的双语字段是条件展开
// （缺就不写字段、不报错、不打日志），summary 又会回落到 o.highlights 的原始
// 抓取文本 —— 于是首页直接渲染出带 # / ## 的页面残渣、中文站显示英文。碰上
// news / policy 的 30-90 天 carry 窗口，增量门又不会重新策展，缺口一旦形成就是
// 终身的（07-24 CMS ASM FAQ、07-26 BJSM 博客、07-24 APTA 新闻三条挂了 4 天）。
// 这里在落库前补一次；补不回来的丢弃，而不是把抓取残渣当正文发出去。
// curatedReason/curatedReasonEn joined 2026-08-31: gemini omitted curatedReasonEn
// on one item (news-1788216947366-2) and it sailed through — lint-daily flags
// missing En but repairs nothing, and the EN face fell back to the 中文 take.
// The take is the product's signature device; an item that still lacks one after
// the refill pass is unshippable, same as a missing summary.
const MISSING_REQUIRED = ['summary', 'titleZh', 'summaryZh', 'curatedReason', 'curatedReasonEn'];
const _blank = (v) => !String(v || '').trim();

const MISSING_FIELDS_SYSTEM = `你是 Cadence（步频）物理治疗新闻站的编辑。下面每条缺了部分字段，请基于给出的 title 和 text 补齐 missing 里列出的字段：
- summary：1-2 句中性英文（English only，绝不能写中文），front-load 结论方向。只写 text 里明确出现的数字并照抄原值，text 里没有就省略数字，绝不臆测。
- titleZh：title 的中文翻译，专业紧凑、不逐字直译；缩写（ACL、COPD、RCT 等）保留英文。
- summaryZh：summary 的中文版，1-2 句，同样保留数字，像中文期刊导读，不要翻译腔。
- curatedReason：中文 why-it-matters，1-2 句，second-person 直接给临床 take（这条改变什么 / 别做什么），禁复述研究做了什么，禁"帮助你了解…"式空效用句。
- curatedReasonEn：curatedReason 的英文版——同一条意见、同样口吻规则（second-person、直接下判断），English only，不是逐字翻译。

注意 text 可能是网页抓取残渣（导航菜单、markdown 标题、栏目名、CTA）——忽略这些噪声，只根据真正的内容写。如果 text 里实在读不出任何实质内容，把该字段留成空字符串，不要编。

请只返回 JSON 数组（不要 markdown 代码块）：[{"index":0,"summary":"...","titleZh":"...","summaryZh":"...","curatedReason":"...","curatedReasonEn":"..."}]`;

async function repairMissingFields(curated, items, llm = callLLM) {
  const srcByIndex = new Map((items || []).map(i => [i.index, i]));
  const bad = curated.filter(c => MISSING_REQUIRED.some(f => _blank(c[f])));
  if (!bad.length) return curated;
  console.log(`   🛠  ${bad.length} item(s) missing ${MISSING_REQUIRED.join('/')} — refilling`);
  for (let off = 0; off < bad.length; off += 10) {
    const batch = bad.slice(off, off + 10);
    const user = `补齐以下 ${batch.length} 条：\n\n` + JSON.stringify(
      batch.map((c, i) => {
        const src = srcByIndex.get(c.index) || {};
        return {
          index: i,
          title: src.title || '',
          text: src.text || '',
          missing: MISSING_REQUIRED.filter(f => _blank(c[f])),
        };
      }), null, 2);
    const text = await llm(MISSING_FIELDS_SYSTEM, user);
    parseCuratedArray(text || '').forEach(f => {
      const c = batch[f.index];
      if (!c) return;
      for (const k of MISSING_REQUIRED) {
        if (_blank(c[k]) && !_blank(f[k])) c[k] = f[k];
      }
    });
  }
  const still = curated.filter(c => MISSING_REQUIRED.some(f => _blank(c[f])));
  if (still.length) {
    console.log(`   ⚠️  ${still.length} item(s) still incomplete — dropped (raw scrape is unshippable):`);
    still.forEach(c => console.log(
      `      · ${MISSING_REQUIRED.filter(f => _blank(c[f])).join('/')} — ${(srcByIndex.get(c.index)?.title || '').slice(0, 60)}`));
  }
  return curated.filter(c => !MISSING_REQUIRED.some(f => _blank(c[f])));
}

// limitation 语言兜底（2026-10-10）：curatedReason / summary 早有语言兜底，limitation
// 没有——模型偶尔把同一句英文同时填进 limitation 与 limitationEn。审计时 feed 里
// 59 条有局限的 15 条中文字段是英文（10-09 一轮就 10 条），网站中文模式显示
// 「局限：<英文>」。这里检测无 CJK 的 limitation，保住英文版，再批量译成中文。
// 译不出来的保持原样（与 repairEnglishReasons 一致：英文总比丢掉局限好）。
const LIMITATION_ZH_SYSTEM = `你是 Cadence（步频）物理治疗新闻站的中文编辑。下面每条的 limitation（研究局限）本应是中文，却写成了英文。请把每条译成一句中文：
- 意思与英文版一致，不增不减；不加原文没有的数字或缺陷。
- 专业、简洁，像中文期刊导读里的「局限」一句；缩写（RCT、ACL 等）保留英文，数字照抄。

请只返回 JSON 数组（不要 markdown 代码块）：[{"index":0,"limitation":"中文"}]`;

async function repairChineseLimitations(curated, llm = callLLM) {
  const bad = curated.filter(c => !_blank(c.limitation) && !CJK_RE.test(c.limitation));
  if (!bad.length) return curated;
  console.log(`   🛠  ${bad.length} limitation came back in English — rewriting in Chinese`);
  for (const c of bad) if (_blank(c.limitationEn)) c.limitationEn = c.limitation; // 英文版别丢
  for (let off = 0; off < bad.length; off += 10) {
    const batch = bad.slice(off, off + 10);
    const user = `翻译以下 ${batch.length} 条：\n\n` + JSON.stringify(
      batch.map((c, i) => ({ index: i, limitationEn: c.limitationEn })), null, 2);
    let fixed = [];
    try { fixed = parseCuratedArray((await llm(LIMITATION_ZH_SYSTEM, user)) || ''); }
    catch (e) { console.log(`   ⚠️  limitation repair call failed (${e.message})`); }
    for (const f of fixed) {
      const c = batch[f.index];
      if (c && f.limitation && CJK_RE.test(f.limitation)) c.limitation = f.limitation;
    }
  }
  const still = curated.filter(c => !_blank(c.limitation) && !CJK_RE.test(c.limitation)).length;
  if (still) console.log(`   ⚠️  ${still} limitation still English after repair (kept as-is)`);
  return curated;
}

// 原文一致性闸（2026-10-09，规则见 scripts/source-check.js）：prompt 只能「请」模型
// 别编数字，这里用代码核对。违规条目带着违规清单重写一次（错误即观察——
// 把具体哪个数字不在原文里告诉模型，而不是笼统地再提醒一遍）；仍违规则：
//   - 数字：丢弃该条。编造的样本量 / 百分比上线后会被公众号、LinkedIn 原样转述，
//     丢一条的代价远小于发一条假数字。重写调用失败也走这条（fail-closed）。
//   - 研究设计：降级而不丢——系统综述 → 综述（原文没说 systematic/meta 的综述，
//     按 prompt 自己的定义就是综述）；RCT → 去掉标签（不知道该是什么，就不声称）。
// 离线审计（9 月前存档 1258 条，用 title+英文 summary 近似原文，故为上限）：
// 数字约 3.8% 触发、设计 15 条触发；见 DECISIONS-pending.md 2026-10-09 条。
const FIDELITY_SYSTEM = `你是 Cadence（步频）物理治疗新闻站的事实核查编辑。下面每条策展文字里有原文不支持的内容，violations 逐条列出了问题。请只基于给出的 title 和 text 改写出问题的字段：
- 原文里没有的数字一律删掉，或换成原文里确实出现的数字；不要从背景知识补数字（指南推荐量、患病率、你给它的评分等都不行）。
- 不要在正文里提到评分 / 分数。
- studyDesign 只能取原文支持的值："RCT"（原文写明随机）/ "系统综述"（原文写明 systematic review 或 meta-analysis）/ "观察研究" / "综述"（含 scoping / integrative / narrative review）/ "述评"。
- 其余不出问题的意思、语气、语言保持不变：curatedReason/summaryZh/limitation 中文，curatedReasonEn/summary/limitationEn 英文。

请只返回 JSON 数组（不要 markdown 代码块），只含需要改的字段：[{"index":0,"summaryZh":"…","curatedReason":"…","studyDesign":"…"}]`;

const STUDY_DESIGNS = new Set(['RCT', '系统综述', '观察研究', '综述', '述评']);

async function enforceSourceFidelity(curated, items, llm = callLLM, events = []) {
  const srcByIndex = new Map((items || []).map(i => [i.index, i]));
  const check = c => checkCuratedItem(c, srcByIndex.get(c.index) || {});
  const bad = curated.filter(c => hasViolation(check(c)));
  if (!bad.length) return curated;
  console.log(`   🔎 ${bad.length} item(s) say things the source doesn't — rewriting once with the violations`);

  const REWRITABLE = [...CHECKED_FIELDS, 'studyDesign'];
  const snap = c => Object.fromEntries(REWRITABLE.filter(f => !_blank(c[f])).map(f => [f, c[f]]));
  const evByIndex = new Map();
  for (const c of bad) {
    const ev = { index: c.index, violations: describeViolations(check(c)), before: snap(c), after: null, outcome: null };
    evByIndex.set(c.index, ev);
    events.push(ev);
  }
  for (let off = 0; off < bad.length; off += 10) {
    const batch = bad.slice(off, off + 10);
    const user = `改写以下 ${batch.length} 条：\n\n` + JSON.stringify(batch.map((c, i) => {
      const src = srcByIndex.get(c.index) || {};
      const current = {};
      for (const f of REWRITABLE) if (!_blank(c[f])) current[f] = c[f];
      return { index: i, title: src.title || '', text: src.text || '', current, violations: describeViolations(check(c)) };
    }), null, 2);
    let fixes = [];
    try { fixes = parseCuratedArray((await llm(FIDELITY_SYSTEM, user)) || ''); }
    catch (e) { console.log(`   ⚠️  fidelity rewrite call failed (${e.message}) — flagged items fall through to the fallback`); }
    for (const f of fixes) {
      const c = batch[f.index];
      if (!c) continue;
      // 只收 REWRITABLE 里的字段。必填字段不许改成空（空字段没有数字，会被当成「通过」）；
      // limitation 允许清空（schema 本就允许 ""，删掉一句编出来的局限是正当修法）。
      // studyDesign 只收五个合法值。
      for (const k of REWRITABLE) {
        if (!(k in f)) continue;
        if (k === 'studyDesign') { if (STUDY_DESIGNS.has(f[k])) c[k] = f[k]; continue; }
        if (!_blank(f[k]) || k === 'limitation' || k === 'limitationEn') c[k] = f[k] || '';
      }
    }
  }

  const kept = [];
  for (const c of curated) {
    const v = check(c);
    const title = (srcByIndex.get(c.index)?.title || '').slice(0, 60);
    const ev = evByIndex.get(c.index);
    if (ev) { ev.after = snap(c); ev.outcome = v.numbers.length ? 'dropped' : v.design ? 'downgraded' : 'fixed'; }
    if (v.numbers.length) {
      console.log(`   ⏭️  unsupported numbers dropped: ${v.numbers.map(x => `${x.field}:${x.n}`).join(' ')} — ${title}`);
      continue;
    }
    if (v.design) {
      const to = v.design === '系统综述' ? '综述' : null;
      console.log(`   ⬇️  studyDesign ${v.design} → ${to || '(removed)'} (source never states it) — ${title}`);
      if (to) c.studyDesign = to; else delete c.studyDesign;
    }
    kept.push(c);
  }
  return kept;
}

// 模板腔兜底（2026-07-08 对抗性审查 #8）：why-it-matters 的价值在判断，但模型
// 高频回落到两种样板——(a) 第一句复述 summary（"这项研究评估了…"/"This study
// examined…"），(b) 空效用句式（"provides you with the latest evidence…,
// helping you…" / "帮助你了解…"）。提示词已禁；这里做确定性检测 + 批量重写。
// 检测刻意收窄避免误伤真判断（"该系统综述坐实了…"不命中——recap 判定要求
// 主语后面跟"评估/考察/examined/compared"类动词）；重写后仍命中的保留原文。
const REASON_SLOP_EN = new RegExp([
  '^this\\b[^.]{0,80}\\b(study|review|trial|meta-analysis|analysis|consensus|editorial|rct|cohort|protocol)\\b[^.]{0,40}\\b(examined|explored|investigated|evaluated|assessed|estimated|compared|analy[sz]ed|monitored|surveyed|reviewed|identified|determined|generated|provides recommendations|aims to|follows up on|provides an update)',
  'provides? you with', 'provides (valuable|the latest|specific|new|important|useful)',
  'provides the latest (perspectives?|views?|insights?|evidence)',
  'help(s|ing)? you (better )?(understand|screen|develop|make|select|identify)',
  '(enabling|allowing|empowering) you to', 'you (will|can|may) (gain|get|obtain)',
  'gain (a )?(deeper |better |valuable )?(insight|insights|understanding|perspective)',
  'guiding you to', 'represents the latest', 'warrants your (attention|consideration)',
  '(offers?|provides?) (valuable |important |useful )?(insight|insights|perspective|guidance)',
  // "…is fundamental for your understanding of the US Medicare payment system"
  // + "…which is crucial for your US clinic's reimbursement strategy" — the CMS
  // Fee Schedules take (2026-08-14). Pure utility assertion with no direction:
  // it says the topic matters, never what changed. See the ZH twins below.
  '(is|are) (fundamental|crucial|essential|key|critical|vital|important) (for|to) (your|understanding)',
].join('|'), 'i');
// NOTE 2026-08-15: every 你 pattern here silently missed its 您 twin, and the
// curator does use 您 — that is how the CMS Fee Schedules reason shipped. Match
// both forms; this widens the whole list, not just the two new entries.
const REASON_SLOP_ZH = new RegExp([
  '^(这项|这篇|该|本)[^，。]{0,20}(研究|综述|试验|荟萃分析|述评|共识|社论)[^，。]{0,15}(探讨|考察|评估|比较|分析|调查|检验|估计|纳入|旨在|研究了|跟进|概述)',
  '为[你您]提供', '帮助[你您](更好地)?(了解|理解|筛查|制定|做出|识别|选择|与|进行)', '能?帮助[你您]',
  '让[你您](能|可以)?(更好地)?(了解|理解|进行|获得|开展)', '[你您](将|能|可)(获得|得到|了解)',
  '提供了?(最新|具体|宝贵)?的?(证据|数据|信息|见解|视角|视野)', '值得[你您]?(关注|留意)',
  '是[你您][^，。]{0,20}的基础',            // "是您理解美国 Medicare 支付机制的基础"
  '对[你您][^，。]{0,25}(至关重要|极为重要|非常重要|很重要)', // "对您的报销策略至关重要"
].join('|'));

const REASON_SLOP_SYSTEM = `你是 Cadence（步频）物理治疗新闻站的资深编辑。下面每条的 why-it-matters（curatedReason 中文 / curatedReasonEn 英文）写成了模板腔：要么第一句在复述研究做了什么（summary 已经说过），要么是空效用句式（"provides you with the latest evidence…"、"帮助你了解…"）。请基于给出的 summary 重写这两个字段，各 1-2 句：
- 从判断开始，不从"这项研究 / This study"开始——直接说这条改变什么、不改变什么、该做什么、别做什么。
- 第二人称、资深同行口吻，可以泼冷水、可以站队；措辞强度匹配证据强度（小样本 / 观察研究用"提示 / 可能"，不下定论；studyDesign 为 RCT 或系统综述且分数高才可下动作指令）。
- 禁空效用措辞（中英）："有参考价值 / 值得关注 / 帮助你… / 为你提供…"，"provides you with / helping you / valuable insights / worth your attention"。
- 保留原文里的数字；缩写（RCT、ACL 等）保留英文。curatedReason 必须中文，curatedReasonEn 必须英文，是同一条意见的两个语言版本。

请只返回 JSON 数组（不要 markdown 代码块）：[{"index":0,"curatedReason":"中文","curatedReasonEn":"English"}]`;

// Active-Themes 主题短语（2026-07-08 对抗性审查）：theme 名过去直接用代表论文
// 的全题截断——读者读到的是半句论文题，不是"主题"。这里用一次小批量 LLM 调用
// 为每个簇生成中英双语主题短语；调用失败或产出不合格就静默回退（themeZh/En
// 缺省，前端 falls back to 代表论文题），刷新永远不因此中断。
const THEME_LABEL_SYSTEM = `你是 Cadence（步频）物理治疗文献站的编辑。下面每个 theme 是近几天多篇康复研究聚成的簇（给出成员论文标题与分类）。请为每个簇起主题短语：
- themeZh：6-18 字中文短语，概括这簇论文共同的研究主题——是"主题名"，不是任何一篇标题的复述，句末不加标点
- themeEn：3-9 个英文单词的同一主题短语，不加句号；缩写（ACL、RCT、COPD 等）保留
- 短语要具体（「卒中后步态的可穿戴量化」好过「神经康复进展」）

请只返回 JSON 数组（不要 markdown 代码块）：[{"index":0,"themeZh":"…","themeEn":"…"}]`;

async function labelHotTopics(topics) {
  if (!topics || !topics.length) return topics;
  try {
    const user = `为以下 ${topics.length} 个 theme 起短语：\n\n` + JSON.stringify(
      topics.map((t, i) => ({
        index: i, category: t.category,
        memberTitles: (t.members || []).slice(0, 6).map(m => m.title),
      })), null, 2);
    const text = await callLLM(THEME_LABEL_SYSTEM, user);
    const fixed = parseCuratedArray(text || '');
    fixed.forEach(f => {
      const t = topics[f.index];
      if (!t) return;
      const zh = (f.themeZh || '').trim();
      const en = (f.themeEn || '').trim();
      // Accept only well-formed phrases — a bad label is worse than the fallback.
      if (zh && CJK_RE.test(zh) && zh.length <= 24) t.themeZh = zh;
      if (en && !CJK_RE.test(en) && en.split(/\s+/).length <= 12) t.themeEn = en;
    });
    console.log(`   🏷  themed ${topics.filter(t => t.themeZh || t.themeEn).length}/${topics.length} hot topics`);
  } catch (e) {
    console.warn(`   ⚠️  theme labeling failed (${e.message}) — rep titles will show instead`);
  }
  return topics;
}

// 写库前的双语 take 闸（2026-10-14 事故）：repairBoilerplateReasons 修不好时
// 「kept as-is」，于是 EN take 混中文的条目（AHPRA，…professional资格.）被写进
// news.json 并提交；下一次 cron 的 npm test S5 在 news-refresh **之前**就红，
// 能治好它的那次 run 永远轮不到 —— 10-13 起 PT News Refresh 连挂 3 次。
// 同 K 段记录的 gate H 自锁：产物断言只能守「写入方保证的不变量」。所以写入方在这里
// 保证它：再修一次（新条目 + carry 条目都过），仍不完整就丢，宁缺不错（同 Z4 fail-closed）。
// 作用域 = S5 的作用域（S 段注释：断言作用域必须等于修复作用域），由 AB4 互锁。
const REASON_EN_REQUIRED_SINCE = '2026-09-01';
async function enforceBilingualTakes(items, llm = callLLM) {
  const inScope = (i) => (i.firstSeen || '').slice(0, 10) >= REASON_EN_REQUIRED_SINCE;
  const bad = items.filter((i) => inScope(i) && isReasonIncomplete(i));
  if (!bad.length) return items;
  console.log(`   🛠  ${bad.length} take(s) incomplete in EN before write — repairing`);
  try { await repairBoilerplateReasons(bad, llm); } // 原地改写 bad 里的同一批对象
  catch (e) { console.log(`   ⚠️  bilingual take repair failed (${e.message})`); }
  const drop = new Set(bad.filter(isReasonIncomplete));
  for (const i of drop) console.log(`   ⏭️  take still incomplete — dropped: ${(i.title || '').slice(0, 60)}`);
  return drop.size ? items.filter((i) => !drop.has(i)) : items;
}

async function repairBoilerplateReasons(curated, llm = callLLM) {
  // slop = 文案质量；incomplete = 双语覆盖（En 缺失/混中文）。两类都走同一次
  // 重写——REASON_SLOP_SYSTEM 本来就从 summary 重新产出中英两个字段。
  // llm 可注入（同 repairMissingFields）：term-fixes C 段的「无网络」保证曾靠
  // 夹具恰好不触发本函数，2026-08-31 加宽过滤后被戳穿——注入点补齐。
  const bad = curated.filter((c) => isReasonSlop(c) || isReasonIncomplete(c));
  if (!bad.length) return curated;
  console.log(`   🛠  ${bad.length} why-it-matters boilerplate/incomplete — rewriting as takes`);
  for (let off = 0; off < bad.length; off += 10) {
    const batch = bad.slice(off, off + 10);
    const user = `重写以下 ${batch.length} 条：\n\n` + JSON.stringify(
      batch.map((c, i) => ({
        index: i, summary: c.summary || '', studyDesign: c.studyDesign || '',
        curatedScore: c.curatedScore, curatedReason: c.curatedReason || '', curatedReasonEn: c.curatedReasonEn || '',
      })), null, 2);
    const text = await llm(REASON_SLOP_SYSTEM, user);
    const fixed = parseCuratedArray(text || '');
    fixed.forEach(f => {
      const c = batch[f.index];
      if (!c) return;
      // Accept each language independently, and only when the rewrite actually
      // cleared the pattern — a failed rewrite must not replace the original.
      if (f.curatedReason && CJK_RE.test(f.curatedReason) && !REASON_SLOP_ZH.test(f.curatedReason)) c.curatedReason = f.curatedReason;
      if (f.curatedReasonEn && !CJK_RE.test(f.curatedReasonEn) && !REASON_SLOP_EN.test(f.curatedReasonEn)) c.curatedReasonEn = f.curatedReasonEn;
    });
  }
  const still = curated.filter((c) => isReasonSlop(c) || isReasonIncomplete(c)).length;
  if (still) console.log(`   ⚠️  ${still} reasons still boilerplate/incomplete after rewrite (kept as-is)`);
  return curated;
}

// Parse the LLM's JSON array; if the response was truncated mid-item,
// salvage every complete object instead of dropping the whole batch.
function parseCuratedArray(raw) {
  let text = raw.replace(/```json\s*/g, '').replace(/```\s*/g, '').trim();
  const start = text.indexOf('[');
  if (start === -1) { console.error('  Parse error: no JSON array in response'); return []; }
  text = text.slice(start);
  try {
    return JSON.parse(text);
  } catch (e) {
    console.error(`  Parse error: ${e.message} — extracting complete objects`);
    // Scan for every balanced top-level {...} object (string-aware) and parse
    // each independently. Robust to a premature ], trailing prose, or split
    // arrays — the old tail-truncation salvage dropped any object that came
    // AFTER a stray ] (e.g. when Haiku closes the array early then continues).
    const items = [];
    let depth = 0, objStart = -1, inStr = false, esc = false;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') inStr = true;
      else if (ch === '{') { if (depth === 0) objStart = i; depth++; }
      else if (ch === '}') {
        if (depth > 0 && --depth === 0 && objStart !== -1) {
          try { items.push(JSON.parse(text.slice(objStart, i + 1))); } catch { /* skip malformed */ }
          objStart = -1;
        }
      }
    }
    console.error(`  Recovered ${items.length} complete items`);
    return items;
  }
}

async function callAnthropic(systemPrompt, userPrompt) {
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': ANTHROPIC_API_KEY,
      'anthropic-version': '2023-06-01'
    },
    body: JSON.stringify({
      model: ANTHROPIC_MODEL,
      max_tokens: 8000, // 40-item batches overflow 4000 (truncation salvage loses tail items)
      system: systemPrompt,
      messages: [{ role: 'user', content: userPrompt }]
    })
  });

  if (!res.ok) {
    console.error(`  Claude error: ${res.status} ${(await res.text()).slice(0, 200)}`);
    return '';
  }

  const data = await res.json();
  return data.content?.map(c => c.text || '').join('') || '';
}

async function callGemini(systemPrompt, userPrompt, json = true) {
  // Free tier hits 503 UNAVAILABLE during demand spikes — retry with backoff,
  // then fall back to flash-lite (separate capacity pool).
  const models = [GEMINI_MODEL, 'gemini-2.5-flash-lite'];
  const delays = [0, 15000, 45000];

  for (const model of models) {
    for (const delay of delays) {
      if (delay) {
        console.log(`  Gemini retry in ${delay / 1000}s...`);
        await new Promise(r => setTimeout(r, delay));
      }
      const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': GEMINI_API_KEY
        },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: systemPrompt }] },
          contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
          generationConfig: {
            maxOutputTokens: 16384,
            // JSON-response mode is for the curation step. Callers that want
            // Markdown prose (e.g. the 公众号 brief) pass json:false — forcing
            // application/json there makes the model emit a JSON object, not an article.
            ...(json ? { responseMimeType: 'application/json' } : {}),
            // Thinking tokens count toward maxOutputTokens — disable so the
            // budget goes entirely to the response payload.
            thinkingConfig: { thinkingBudget: 0 }
          }
        })
      });

      if (res.ok) {
        const data = await res.json();
        if (model !== GEMINI_MODEL) console.log(`  (served by fallback model ${model})`);
        return data.candidates?.[0]?.content?.parts?.map(p => p.text || '').join('') || '';
      }

      const errText = (await res.text()).slice(0, 200);
      console.error(`  Gemini ${model} error: ${res.status} ${errText}`);
      // Retry only transient errors; anything else (400/401/404) won't heal.
      if (![429, 500, 502, 503, 504].includes(res.status)) break;
    }
  }
  return '';
}

// DeepSeek — OpenAI-compatible endpoint. Thinking mode defaults to ENABLED on
// V4; we disable it so the batch JSON comes back fast/cheap without burning
// output budget on chain-of-thought (parity with the Gemini thinkingBudget:0
// above). Model is swappable via DEEPSEEK_MODEL (deepseek-v4-flash / -pro).
// jsonObject: opt-in DeepSeek JSON mode (response_format json_object). Forces a
// single top-level OBJECT, so only callers that expect {...} may set it (the
// default batch callers parse arrays). The prompt must contain the word "json".
async function callDeepSeek(systemPrompt, userPrompt, jsonObject = false) {
  const res = await fetch('https://api.deepseek.com/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${DEEPSEEK_API_KEY}`
    },
    body: JSON.stringify({
      model: DEEPSEEK_MODEL,
      max_tokens: 8000,
      thinking: { type: 'disabled' },
      ...(jsonObject ? { response_format: { type: 'json_object' } } : {}),
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt }
      ]
    })
  });

  if (!res.ok) {
    console.error(`  DeepSeek error: ${res.status} ${(await res.text()).slice(0, 200)}`);
    // JSON mode rejected (e.g. unsupported by this model) -> one plain retry
    if (jsonObject && res.status === 400) return callDeepSeek(systemPrompt, userPrompt, false);
    return '';
  }

  const data = await res.json();
  return data.choices?.[0]?.message?.content || '';
}

// One place to route a (system, user) prompt to the configured provider.
function callLLM(systemPrompt, userPrompt, { json = true, jsonObject = false } = {}) {
  if (LLM_PROVIDER === 'gemini') return callGemini(systemPrompt, userPrompt, json);
  if (LLM_PROVIDER === 'deepseek') return callDeepSeek(systemPrompt, userPrompt, jsonObject);
  return callAnthropic(systemPrompt, userPrompt);
}

// ── Dedup / clustering ──────────────────────────────────────────────────────
// AIHOT-style: same story reported by several outlets collapses into ONE main
// card; the other outlets are kept as `related` (关联讨论) instead of dropped.
// Cluster key = exact normalized title; fuzzy match = token-set Jaccard
// (word tokens for latin, char-bigrams for CJK so Chinese titles cluster too).

function titleKey(title) {
  return (title || '').toLowerCase().replace(/[^a-z0-9一-鿿]/g, '').substring(0, 60);
}

function canonicalUrl(url) {
  try {
    const u = new URL(url);
    return (u.hostname.replace('www.', '') + u.pathname).replace(/\/$/, '').toLowerCase();
  } catch { return url || ''; }
}

function titleTokens(title) {
  const t = (title || '').toLowerCase();
  if (/[一-鿿]/.test(t)) {
    const s = t.replace(/[^a-z0-9一-鿿]/g, '');
    const grams = new Set();
    for (let i = 0; i < s.length - 1; i++) grams.add(s.slice(i, i + 2));
    return grams;
  }
  return new Set(t.replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(w => w.length >= 3));
}

function jaccard(a, b) {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return inter / (a.size + b.size - inter);
}

function sameStory(a, b) {
  if (canonicalUrl(a.sourceUrl || a.url) === canonicalUrl(b.sourceUrl || b.url)) return true;
  if (titleKey(a.title) === titleKey(b.title)) return true;
  return jaccard(titleTokens(a.title), titleTokens(b.title)) >= 0.55;
}

// Collapse a list into clusters. keepBest picks the main card; the rest become
// related entries (one per distinct source domain). Works both on raw Exa
// results (pre-curation) and on final items (merge with yesterday's feed).
function clusterItems(items, keepBest) {
  const clusters = [];
  for (const item of items) {
    const hit = clusters.find(c => sameStory(c.main, item));
    if (hit) hit.members.push(item);
    else clusters.push({ main: item, members: [item] });
  }
  return clusters.map(c => {
    const sorted = [...c.members].sort(keepBest);
    const main = { ...sorted[0] };
    const seenSrc = new Set([main.source]);
    const related = [...(main.related || [])];
    related.forEach(r => seenSrc.add(r.source));
    for (const m of sorted.slice(1)) {
      for (const r of [{ source: m.source, sourceUrl: m.sourceUrl || m.url, title: m.title }, ...(m.related || [])]) {
        if (!r.source || seenSrc.has(r.source)) continue;
        seenSrc.add(r.source);
        related.push({ source: r.source, sourceUrl: r.sourceUrl, title: r.title });
      }
    }
    if (related.length) main.related = related;
    // Keep the EARLIEST firstSeen across cluster members, so a re-found story
    // re-curated today doesn't reset its ingestion time and re-enter the window.
    // ISO strings sort chronologically. (publishedAt is the legacy fallback.)
    const firstSeens = c.members.map(m => m.firstSeen || m.publishedAt).filter(Boolean).sort();
    if (firstSeens.length) main.firstSeen = firstSeens[0];
    return main;
  });
}

const byExaScore = (a, b) => (b.score || 0) - (a.score || 0);
const byCuratedScore = (a, b) => (b.curatedScore || 0) - (a.curatedScore || 0);

// ── Stale-content pre-filter ────────────────────────────────────────────────
// Blogs/content farms re-surface old studies and Exa's crawl date masks the
// original publication year. If the URL path embeds a year two or more years
// old (e.g. /2015/01/), drop it before curation.
function dropStaleByUrl(items) {
  const thisYear = new Date().getFullYear();
  return items.filter(it => {
    const m = (it.url || '').match(/\/((?:19|20)\d{2})(?:[\/\-]|$)/);
    if (m && parseInt(m[1], 10) <= thisYear - 2) {
      console.log(`   ⏳ stale URL dropped: ${(it.url || '').slice(0, 80)}`);
      return false;
    }
    return true;
  });
}

// ── Hot topics (当前热点) ────────────────────────────────────────────────────
// Theme-level only (Cindy 2026-06-17): in a research-paper vertical the old
// story-level leg — the same story covered by ≥2 independent outlets — almost
// never fires (papers aren't multi-outlet "covered" the way news is), so the
// strip is in practice an active-research-themes tracker; that leg was dropped.
// A theme = ≥2 distinct outlets publishing *different research papers* sharing a
// specific sub-tag within a 4-day window (e.g. two vestibular papers from PubMed
// + JOSPT days apart). Only research items (tags[0] === 'research') aggregate;
// tags[0] is the content-type tag, never a theme, and a denylist of too-generic
// tags is skipped. Heat = distinct-source count × exponential time decay
// (half-life 2 days). Each topic carries kind:'theme' + members[] (the distinct
// papers that fired it). Empty array on quiet days → strip hidden.

const GENERIC_TAGS = new Set(['research', 'news', 'guideline', 'policy', 'rehabilitation', 'physical-therapy', 'pt', 'rehab', 'therapy', 'clinical']);

function computeHotTopics(items) {
  const now = Date.now();
  const decay = (publishedAt) => Math.pow(0.5, Math.max(0, (now - new Date(publishedAt).getTime()) / 86400000) / 2);

  // Theme-level: shared sub-tag, distinct sources, 4-day window.
  // Only research items aggregate into a theme. "Theme heat" is meant to signal
  // an active *research* area; editorials, correspondence, news and policy
  // (tags[0] !== 'research') were inflating themes and surfacing off-topic
  // journal-feed leakage (e.g. a Lancet CKD editorial counted as a
  // cardiopulmonary outlet). tags[0] is the content-type tag.
  const byTag = new Map();
  for (const i of items) {
    if ((i.tags || [])[0] !== 'research') continue;
    const ageDays = (now - new Date(i.publishedAt).getTime()) / 86400000;
    if (!(ageDays <= 4)) continue;
    for (const t of (i.tags || []).slice(1)) {
      if (GENERIC_TAGS.has(t)) continue;
      if (!byTag.has(t)) byTag.set(t, []);
      byTag.get(t).push(i);
    }
  }
  const themeTopics = [];
  for (const [tag, members] of byTag) {
    const srcs = new Set(members.map(m => m.source));
    if (members.length < 2 || srcs.size < 2) continue;
    // Representative card = highest curated score; freshness = newest member
    // (so the client-side decay recompute keeps the theme alive while any
    // member is recent).
    const top = [...members].sort(byCuratedScore)[0];
    const newest = members.reduce((a, b) => (new Date(a.publishedAt) > new Date(b.publishedAt) ? a : b));
    themeTopics.push({
      id: top.id, title: top.title, sourceUrl: top.sourceUrl, category: top.category,
      publishedAt: newest.publishedAt, sourceCount: srcs.size, sources: [...srcs],
      tag, kind: 'theme',
      // Distinct papers under this theme — lets the UI show what actually
      // fired the topic instead of implying N outlets covered one story.
      members: members.map(m => ({ source: m.source, title: m.title, titleZh: m.titleZh })),
      heat: Math.round(srcs.size * decay(newest.publishedAt) * 100) / 100
    });
  }

  const seen = new Set();
  return themeTopics
    .filter(t => t.heat >= 1.2)
    .sort((a, b) => b.heat - a.heat)
    .filter(t => (seen.has(t.id) ? false : seen.add(t.id)))
    .slice(0, 5);
}

// ── Main ────────────────────────────────────────────────────────────────────

async function main() {
  console.log(`\n⚡ Cadence PT News Refresh — ${new Date().toISOString()}`);
  if (DRY_RUN) { console.log('  DRY_RUN mode\n'); return; }
  const llmKeyByProvider = { gemini: GEMINI_API_KEY, deepseek: DEEPSEEK_API_KEY, anthropic: ANTHROPIC_API_KEY };
  const llmKeyName = { gemini: 'GEMINI_API_KEY', deepseek: 'DEEPSEEK_API_KEY', anthropic: 'ANTHROPIC_API_KEY' }[LLM_PROVIDER] || 'ANTHROPIC_API_KEY';
  const llmKey = llmKeyByProvider[LLM_PROVIDER] || ANTHROPIC_API_KEY;
  const needExa = REFRESH_MODE === 'full';
  if ((needExa && !EXA_API_KEY) || !llmKey) { console.error(`❌ Missing API keys (${needExa ? 'EXA_API_KEY + ' : ''}${llmKeyName})`); process.exit(1); }
  console.log(`  LLM provider: ${LLM_PROVIDER} · mode: ${REFRESH_MODE}`);

  let raw = [];
  if (needExa) {
    for (const cat of CATEGORY_QUERIES) {
      console.log(`📡 ${cat.category}`);
      for (const q of cat.queries) {
        const r = await searchExa(q, 4);
        raw.push(...r.map(x => ({ ...x, category: cat.category })));
        console.log(`   "${q}" → ${r.length}`);
        await new Promise(r => setTimeout(r, 200));
      }
    }
  }

  if (REFRESH_MODE !== 'inject') {
    console.log(`\n📚 PubMed E-utilities`);
    raw.push(...await fetchPubMed());

    console.log(`\n📰 RSS feeds`);
    raw.push(...await fetchRssFeeds());

    console.log(`\n🕸️ Listing-page scrapes`);
    raw.push(...await fetchScrapes());
  }

  if (INJECT_ITEMS) {
    // Hand-fed items. Same invariants as every leg: publishedAt is read from the
    // article page itself (dateUnverified → verifyExaDates), never from the
    // clock or the JSON; source must be a roster name (else purged next run);
    // journal is filled from the roster like an RSS item.
    console.log(`\n💉 Injected items from ${INJECT_ITEMS}`);
    const list = JSON.parse(fs.readFileSync(INJECT_ITEMS, 'utf8'));
    for (const it of list) {
      if (!it.title || !it.url || !it.source) { console.log(`   ⏭️  skipped (needs title/url/source): ${JSON.stringify(it).slice(0, 80)}`); continue; }
      if (!ROSTER_JOURNAL_BY_NAME.has(it.source) && !SOURCES.some(s => s.name === it.source)) { console.log(`   ⏭️  skipped (source not in roster): ${it.source}`); continue; }
      // Page date wins (verifyExaDates). `publishedDate` in the file is the
      // publisher feed's own dc:date, used only if the page can't be read
      // (T&F sits behind a bot wall) — logged so a clock-stamp can't hide here.
      let pub = dateFromUrlPath(it.url) || await dateFromArticlePage(it.url);
      if (!pub && it.publishedDate && !isNaN(new Date(it.publishedDate))) {
        pub = new Date(it.publishedDate).toISOString();
        console.log(`   ⚠️  page date unreadable, using file publishedDate ${pub.slice(0, 10)} for ${it.url}`);
      }
      if (!pub) { console.log(`   ⏭️  skipped (undatable): ${it.url}`); continue; }
      raw.push({ title: it.title, url: it.url, text: (it.text || '').slice(0, RAW_TEXT_MAX), highlights: '',
        publishedDate: pub, score: 0.5, source: it.source,
        category: VALID_CATS.has(it.category) ? it.category : null });
      console.log(`   + ${it.title.slice(0, 70)} (${pub.slice(0, 10)})`);
    }
  }

  console.log(`\n📊 Raw: ${raw.length}`);
  // URL-shaped junk (job boards, login/cart pages) goes before curation — it can
  // never become a story, and dropping it here saves the LLM call.
  const _preJunk = raw.length;
  raw = raw.filter(i => {
    if (!isJunkUrl(i.url)) return true;
    console.log(`   ⏭️  junk URL dropped: ${i.url}`);
    return false;
  });
  if (raw.length !== _preJunk) console.log(`   Junk URLs dropped: ${_preJunk - raw.length}`);
  const fresh = dropStaleByUrl(raw);

  // Incremental gate: drop URLs the feed already carries (as main cards or
  // related coverage). High-frequency direct runs exit here on quiet hours —
  // no LLM call, no news.json write, no deploy churn.
  const seen = new Set();
  try {
    for (const i of JSON.parse(fs.readFileSync(NEWS_PATH, 'utf8')).items || []) {
      seen.add(canonicalUrl(i.sourceUrl));
      for (const r of i.related || []) seen.add(canonicalUrl(r.sourceUrl));
    }
  } catch {}
  const novel = fresh.filter(i => !seen.has(canonicalUrl(i.url)));
  console.log(`   New since last run: ${novel.length} (${fresh.length - novel.length} already in feed)`);
  if (!novel.length) { console.log('\n💤 Nothing new — skipping curation and write.'); return; }

  const dated = await verifyExaDates(novel);
  if (!dated.length) { console.log('\n💤 Nothing datable — skipping curation and write.'); return; }

  const unique = clusterItems(dated, byExaScore);
  await repairTruncatedTitles(unique);
  unique.sort(byExaScore);
  console.log(`   Unique: ${unique.length} (${unique.filter(u => u.related?.length).length} multi-source)`);

  console.log(`\n🤖 Curating with Claude...`);
  const curated = await curateWithClaude(unique);
  console.log(`   Curated: ${curated.length} items`);

  // 原文 + 闸判定 → 私有 KV（审计旁路：失败只打日志，不中断刷新）
  {
    const res = await sourceArchive.putRecord(
      sourceArchive.buildRecord(lastCuration(), { mode: process.env.REFRESH_MODE || null, provider: LLM_PROVIDER }));
    console.log(res.ok ? `   🗄  source archive: ${res.key}` : `   ⚠️  source archive NOT written — ${res.reason}`);
  }

  // Archive-aware identity. The append-only archive (archive/YYYY-MM.json) keeps
  // each URL's ORIGINAL firstSeen / curatedScore / id from when we first caught
  // it. A research paper that briefly left the feed and got re-found here must
  // reuse that identity — else it re-stamps firstSeen to today (false "新收录"),
  // re-rolls a non-deterministic LLM score (the 85↔90 churn), and gets a new id
  // (breaking weekly-brief's id-dedup against the archive). Keyed by canonical
  // URL; keep the earliest firstSeen if a URL somehow has multiple rows.
  const archByUrl = (() => {
    const m = new Map();
    try {
      const dir = path.join(__dirname, '..', 'archive');
      for (const f of fs.readdirSync(dir)) {
        if (!/^\d{4}-\d{2}\.json$/.test(f)) continue;
        for (const a of (JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')).items || [])) {
          if (!a.sourceUrl || !a.firstSeen) continue;
          const k = canonicalUrl(a.sourceUrl);
          const prev = m.get(k);
          if (!prev || a.firstSeen < prev.firstSeen) m.set(k, { firstSeen: a.firstSeen, curatedScore: a.curatedScore, id: a.id });
        }
      }
    } catch {}
    return m;
  })();

  const final = curated.map(c => {
    const o = unique[c.index];
    if (!o) return null;
    // Reuse the archived identity (firstSeen / score / id) if we've caught this URL before.
    const prior = archByUrl.get(canonicalUrl(o.url));
    // RSS whole-journal items arrive with category:null — critic assigns one.
    const category = o.category || (VALID_CATS.has(c.category) ? c.category : null);
    if (!category) return null;
    // Empty-title guard (one BJSM RSS item shipped a blank title, 2026-07-04):
    // fall back to the summary's first sentence rather than an untitled card.
    const _cleanTitle = normalizeTitle(o.title, o);
    // PubMed items arrive with o.journal set; RSS/Exa roster items only carry
    // the roster short name in o.source, so fill journal from the roster.
    const _journal = o.journal || ROSTER_JOURNAL_BY_NAME.get(o.source) || '';
    const _summary = c.summary || o.highlights || o.text?.substring(0, 200);
    const _fallbackTitle = () => {
      const s = (_summary || '').trim();
      if (!s) return '(Untitled)';
      const m = s.match(/^.{10,}?[.。！!?？]/);
      const first = (m ? m[0] : s).trim();
      return first.length > 110 ? first.slice(0, 110).trim() + '…' : first;
    };
    const item = {
      id: prior?.id || `news-${Date.now()}-${c.index}`,
      title: (_cleanTitle || '').trim() || _fallbackTitle(),
      summary: _summary,
      category,
      source: o.source,
      sourceUrl: o.url,
      publishedAt: o.publishedDate,
      // Ingestion time — when WE first caught this item. The daily edition
      // windows on firstSeen, not publishedAt, so a journal's lagged publish
      // date can't keep a freshly-ingested study out of "今日". Reuse the
      // archived firstSeen when we've seen this URL before, so a re-found paper
      // keeps its true catch date instead of resetting to today.
      firstSeen: prior?.firstSeen || new Date().toISOString(),
      // Pin the original score: re-curation is non-deterministic, so a re-found
      // paper keeps the score it first earned (avoids the 85↔90 churn).
      curatedScore: prior && typeof prior.curatedScore === 'number' ? prior.curatedScore : c.curatedScore,
      curatedReason: c.curatedReason,
      // Bilingual fields (中英切换) — optional in old data, required in new runs.
      ...(c.titleZh ? { titleZh: c.titleZh } : {}),
      // English title for non-English-source items (model omits it when title is already English).
      ...(c.titleEn ? { titleEn: c.titleEn } : {}),
      ...(c.summaryZh ? { summaryZh: c.summaryZh } : {}),
      ...(c.curatedReasonEn ? { curatedReasonEn: c.curatedReasonEn } : {}),
      // One-line study limitation — emitted only when the model could ground it
      // in the title/abstract; absent (not "") when there's nothing to say.
      ...(c.limitation ? { limitation: c.limitation } : {}),
      ...(c.limitationEn ? { limitationEn: c.limitationEn } : {}),
      tags: c.tags || [],
      // Study-design badge (XHS card): RCT / 系统综述 / 观察研究 / 综述 / 述评
      ...(c.studyDesign ? { studyDesign: c.studyDesign } : {}),
      // Journal identity for the IF / JCR-quartile badge (journals.json lookup)
      ...(_journal ? { journal: _journal } : {}),
      ...(o.related?.length ? { related: o.related } : {})
    };
    // 康复科技 cross-cutting overlay — items keep their clinical category and
    // additionally carry tech:true (filter pill / card chip / pulse row).
    if (isTech(item)) item.tech = true;
    // Intel lane score cap (2026-08-29, see scripts/lane.js): news/policy
    // scores are internal triage — deterministically capped below the 80+
    // tiers so a prompt regression can never put an intel item back on top.
    if (isIntel(item) && item.curatedScore > INTEL_SCORE_CAP) item.curatedScore = INTEL_SCORE_CAP;
    return item;
  }).filter(Boolean)
    .filter(i => {
      if (isRehabRelevant(i)) return true;
      console.log(`   ⏭️  off-topic dropped: ${(i.title || '').slice(0, 70)}`);
      return false;
    })
    .filter(i => {
      if (!isJunkItem(i)) return true;
      console.log(`   ⏭️  junk dropped: ${(i.title || '').slice(0, 70)}`);
      return false;
    })
    .filter(i => {
      if (!isBelowFloor(i)) return true;
      console.log(`   ⏭️  below floor (${i.curatedScore} < ${SCORE_FLOOR}): ${(i.title || '').slice(0, 70)}`);
      return false;
    })
    .sort((a, b) => b.curatedScore - a.curatedScore);

  // Merge with existing — EVERY item carries on firstSeen (when WE caught it).
  // News / guideline / policy are rare and near-static, so they get long windows.
  // Research previously used a 7-day publishedAt window, but the same paper keeps
  // surfacing from PubMed for up to PUBMED_LOOKBACK_DAYS (edat). A 7-day window
  // dropped it at day 7 while PubMed still returned it through day 14 — the gap
  // re-ingested it as "novel" every run, resetting firstSeen (false "新收录") and
  // re-rolling a non-deterministic LLM score. Carrying research on firstSeen for
  // the SAME span as the PubMed window keeps it continuously in the feed, so the
  // incremental gate suppresses the re-find (no re-curation, no churn) and it
  // retires cleanly only when PubMed stops returning it.
  const CARRY_DAYS = { news: 30, guideline: 90, policy: 90 }; // firstSeen-based
  const RESEARCH_CARRY_DAYS = PUBMED_LOOKBACK_DAYS;           // research / default: firstSeen-based, aligned to the PubMed edat window
  const _carryNow = Date.now();
  const inCarryWindow = (i) => {
    const ext = CARRY_DAYS[(i.tags || [])[0]] ?? RESEARCH_CARRY_DAYS;
    const seen = new Date(i.firstSeen || i.publishedAt).getTime();
    return seen > _carryNow - ext * 86400000;
  };
  let existing = [];
  try {
    const old = JSON.parse(fs.readFileSync(NEWS_PATH, 'utf8'));
    existing = (old.items || [])
      .filter(inCarryWindow)
      // Re-validate against the roster so items from since-removed sources
      // age out immediately, and relabel in case a source was renamed.
      // Backfill firstSeen for legacy items (pre-firstSeen) from publishedAt —
      // a past date, so the migration never dumps the whole feed into one edition.
      // Heal already-churned carried items too: if the archive holds an earlier
      // firstSeen / original score / original id for this URL, restore them so a
      // previously-churned entry converges back to its true identity in-place.
      .map(i => {
        const prior = archByUrl.get(canonicalUrl(i.sourceUrl));
        const baseSeen = i.firstSeen || i.publishedAt;
        const firstSeen = prior && prior.firstSeen < baseSeen ? prior.firstSeen : baseSeen;
        return {
          ...i,
          title: normalizeTitle(i.title, i),
          ...(i.titleEn ? { titleEn: normalizeTitle(i.titleEn, i) } : {}),
          source: matchSource(i.sourceUrl),
          firstSeen,
          ...(prior && prior.id ? { id: prior.id } : {}),
          ...(prior && typeof prior.curatedScore === 'number' ? { curatedScore: prior.curatedScore } : {}),
        };
      })
      // 2026-12-06: the restore above can bring back a score from when the row was
      // still tagged research (archive 2026-11: 80, research) onto a row now tagged
      // news — so the intel cap must run AFTER it, here too, not only at curation.
      // Missing it put an intel row at 80 and turned npm test (L5) red, which blocks
      // every cron run until the data is fixed.
      .map(i => (isIntel(i) && i.curatedScore > INTEL_SCORE_CAP ? { ...i, curatedScore: INTEL_SCORE_CAP } : i))
      .filter(i => i.source)
      // Apply the relevance gate to carried-over items too, so off-topic
      // content curated before this gate existed ages out on the next run.
      .filter(isRehabRelevant)
      // Same self-healing for correspondence shapes (letters/corrections):
      // rows curated before the 2026-08-29 gate drop out on the next cron.
      .filter((i) => !isCorrespondenceItem(i))
      // 2026-09-08: the whole junk gate + the score floor self-heal the carry
      // path too — three Archives of PM&R front-matter rows at 40 were being
      // carried as "news" for a 30-day window.
      .filter((i) => !isJunkItem(i))
      .filter((i) => !isBelowFloor(i));
  } catch {}

  // Cluster-aware merge: a re-found story unions its related-source list
  // instead of being silently dropped, so heat can build across days.
  let merged = clusterItems([...final, ...existing], byCuratedScore).slice(0, MAX_ITEMS);
  // 写库前的双语 take 闸（2026-10-14）：见 enforceBilingualTakes。必须在 hotTopics /
  // archive / 写 news.json 之前，丢掉的条目才不会出现在任何产物里。
  merged = await enforceBilingualTakes(merged);
  // Hot topics: prefer semantic clustering over Voyage embeddings; fall back to
  // the legacy tag+source heuristic if VOYAGE_API_KEY is missing or the API
  // errors, so a refresh never breaks on the embedding path.
  let hotTopics;
  try {
    if (!process.env.VOYAGE_API_KEY) throw new Error('VOYAGE_API_KEY not set');
    const embCache = await embedMissing(merged, { verbose: true });
    hotTopics = computeHotTopicsEmbed(merged, embCache);
    console.log(`   Hot topics (embedding): ${hotTopics.length}`);
  } catch (e) {
    console.warn(`   ⚠️  embedding hot-topics unavailable (${e.message}); using tag-based fallback`);
    hotTopics = computeHotTopics(merged);
    console.log(`   Hot topics (tag-based): ${hotTopics.length}`);
  }
  hotTopics = await labelHotTopics(hotTopics); // 双语主题短语（对抗性审查：theme 名不再是论文题截断）

  // Archive — every item that makes it into news.json is mirrored once into
  // archive/YYYY-MM.json so stories rotating out (7-day cutoff / MAX_ITEMS cap)
  // aren't lost. Dedup by canonical URL (re-found stories get fresh ids).
  // NB: we archive from `merged` (the full feed about to be written), not just
  // this run's freshly-curated `final`. Archiving only `final` silently drops
  // carried-over `existing` items — any story first curated before this archive
  // step existed, or surviving multiple runs without re-curation, never reached
  // the archive and vanished permanently when it rotated out. Sourcing from
  // `merged` makes the archive a strict superset of everything the feed ever held.
  {
    const ARCHIVE_DIR = path.join(__dirname, '..', 'archive');
    fs.mkdirSync(ARCHIVE_DIR, { recursive: true });
    const archPath = path.join(ARCHIVE_DIR, `${new Date().toISOString().slice(0, 7)}.json`);
    let arch = [];
    try { arch = JSON.parse(fs.readFileSync(archPath, 'utf8')).items || []; } catch {}
    // Dedupe against EVERY month file, not just the current one — a story that
    // entered June's archive and survives in the feed into July would otherwise
    // be appended again to July's file (2026-07-15 adversarial-review fix; the
    // frontend/sitemap dedupe by id was masking this at display time only).
    const known = new Set();
    try {
      for (const f of fs.readdirSync(ARCHIVE_DIR).filter(f => /^\d{4}-\d{2}\.json$/.test(f))) {
        const its = (JSON.parse(fs.readFileSync(path.join(ARCHIVE_DIR, f), 'utf8')).items) || [];
        for (const i of its) known.add(canonicalUrl(i.sourceUrl));
      }
    } catch { arch.forEach(i => known.add(canonicalUrl(i.sourceUrl))); }
    const additions = merged.filter(i => !known.has(canonicalUrl(i.sourceUrl)));
    if (additions.length) {
      arch.push(...additions);
      fs.writeFileSync(archPath, JSON.stringify({ items: arch }, null, 2));
      console.log(`   Archive: +${additions.length} → archive/${path.basename(archPath)} (${arch.length} total)`);
    }

    // Integrity check: the archive is meant to be a strict superset of the feed.
    // If anything in news.json isn't in ANY month's archive, a story will be
    // lost the moment it rotates out — exactly the bug that dropped the 5 early
    // articles. Surface it loudly rather than letting it pass silently.
    // (`known` covers all months; this run's additions land in `arch`.)
    const archUrls = new Set([...known, ...arch.map(i => canonicalUrl(i.sourceUrl))]);
    const orphans = merged.filter(i => !archUrls.has(canonicalUrl(i.sourceUrl)));
    if (orphans.length) {
      console.error(`   ⚠️  ARCHIVE GAP: ${orphans.length} feed item(s) not archived — will be lost on rotation:`);
      for (const o of orphans) console.error(`        [${o.curatedScore}] ${(o.title || '').slice(0, 70)}`);
    } else {
      console.log(`   ✓ Archive integrity: all ${merged.length} feed items present in archive`);
    }

    // Manifest — archive/index.json lists every monthly file with item count,
    // score range and date span, so the (future) archive page and the WeChat
    // monthly-leaderboard can discover months without guessing filenames or
    // loading every file. Rebuilt from disk each run; cheap and self-healing.
    try {
      const months = fs.readdirSync(ARCHIVE_DIR)
        .filter(f => /^\d{4}-\d{2}\.json$/.test(f))
        .sort().reverse();
      const manifest = months.map(f => {
        const items = (JSON.parse(fs.readFileSync(path.join(ARCHIVE_DIR, f), 'utf8')).items) || [];
        const scores = items.map(i => i.curatedScore || 0);
        const dates = items.map(i => i.publishedAt).filter(Boolean).sort();
        return {
          month: f.replace('.json', ''),
          file: f,
          count: items.length,
          maxScore: scores.length ? Math.max(...scores) : 0,
          minScore: scores.length ? Math.min(...scores) : 0,
          firstPublished: dates[0] || null,
          lastPublished: dates[dates.length - 1] || null
        };
      });
      fs.writeFileSync(path.join(ARCHIVE_DIR, 'index.json'), JSON.stringify({
        generatedAt: new Date().toISOString(),
        totalItems: manifest.reduce((s, m) => s + m.count, 0),
        months: manifest
      }, null, 2));
      console.log(`   Manifest: archive/index.json (${manifest.length} month(s), ${manifest.reduce((s, m) => s + m.count, 0)} items)`);
    } catch (e) {
      console.error('   ⚠️  manifest write failed:', e.message);
    }
  }

  fs.writeFileSync(NEWS_PATH, JSON.stringify({
    meta: {
      lastUpdated: new Date().toISOString(),
      totalItems: merged.length,
      categories: ['orthopedic', 'neurological', 'sports', 'pediatric', 'geriatric', 'cardiopulmonary', 'manual-modality', 'practice']
    },
    hotTopics,
    items: merged
  }, null, 2));

  console.log(`\n✅ ${merged.length} items → news.json`);

  // ── RSS 2.0 feed ────────────────────────────────────────────────────────────
  // SITE_URL is the source of truth (set per-env in the workflow), with the
  // production domain as a fallback so CI / local / manual runs all emit a valid
  // self+channel link instead of an empty one. Preview/branch deploys should set
  // SITE_URL explicitly so they don't write the production URL into their feed.
  const SITE_URL = (process.env.SITE_URL || 'https://incadencept.com').replace(/\/$/, '');
  try {
    const xmlEsc = (s) => (s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    const rssDate = (iso) => iso ? new Date(iso).toUTCString() : new Date().toUTCString();
    // Evidence lane only (lane split 2026-08-29). RSS is a scored top-position
    // surface the split originally missed: sorted by curatedScore, the feed's
    // first three items on 2026-08-30 were three pinned-90 Medicare policy
    // stories — under a channel literally titled "PT Research Signal", while
    // About promises "industry news and policy items are not scored".
    const top = merged.filter((i) => !isIntel(i)).sort((a, b) => b.curatedScore - a.curatedScore).slice(0, 20);
    const items = top.map(i => `  <item>
    <title>${xmlEsc(i.title)}</title>
    <link>${SITE_URL}/?item=${xmlEsc(encodeURIComponent(i.id))}</link>
    <guid isPermaLink="true">${xmlEsc(i.sourceUrl)}</guid>
    <pubDate>${rssDate(i.publishedAt)}</pubDate>
    <description><![CDATA[${(i.summary || i.curatedReason || '').replace(/]]>/g, ']]]]><![CDATA[>')}]]></description>
    <category>${xmlEsc(i.category)}</category>
    <author>${xmlEsc(i.source)}</author>
  </item>`).join('\n');
    const rss = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom" xmlns:dc="http://purl.org/dc/elements/1.1/">
<channel>
  <title>Cadence Evidence — PT Research Signal</title>
  <link>${SITE_URL}/</link>
  <description>Daily curated physical therapy &amp; rehab research for clinicians. AI-scored signal from 56 sources.</description>
  <language>en</language>
  <lastBuildDate>${new Date().toUTCString()}</lastBuildDate>
  <ttl>360</ttl>${SITE_URL ? `\n  <atom:link href="${SITE_URL}/rss.xml" rel="self" type="application/rss+xml"/>` : ''}
${items}
</channel>
</rss>`;
    fs.writeFileSync(path.join(__dirname, '..', 'rss.xml'), rss);
    console.log('   rss.xml 已更新');
  } catch (e) { console.error('   ⚠️  rss.xml 生成失败:', e.message); }

  // ── Sitemap ─────────────────────────────────────────────────────────────────
  // Root + one /?item=<id> permalink per story (live + archive) so every item
  // is an indexable URL. Same SITE_URL convention as the RSS block above.
  try {
    const { buildSitemap } = require('./build-sitemap');
    const { urls } = buildSitemap();
    console.log(`   sitemap.xml 已更新 (${urls} URLs)`);
  } catch (e) { console.error('   ⚠️  sitemap.xml 生成失败:', e.message); }

  // NOTE: the homepage <head> keeps brand-level static og:title/description on
  // purpose — the index.html canonical title should be stable (brand-level,
  // "Cadence Evidence — …"), not rewritten to the top article each run.
  // Per-article/daily permalink <head> is injected edge-side by worker.js
  // (title/description/og/canonical); the client adds JSON-LD on top.

  return { newItems: final.length, totalItems: merged.length,
    headlines: merged.slice(0, 5).map(i => `[${i.curatedScore}] ${i.title}`) };
}

// Run only when invoked directly — scripts/wechat-brief.js requires this
// module for the shared LLM callers without triggering a refresh.
if (require.main === module) {
  main().then(s => {
    if (s) { console.log('\n📰 Top:'); s.headlines.forEach(h => console.log(`   ${h}`)); }
    console.log('Done.\n');
  }).catch(e => { console.error('❌', e); process.exit(1); });
}

// isReasonSlop — the single source of truth for boilerplate/recap detection,
// exported so backfill-reasons.js reports the same hits it rewrites (no drifting
// duplicate regex; 2026-07-15 adversarial review).
function isReasonSlop(c) {
  return (c.curatedReasonEn && REASON_SLOP_EN.test(c.curatedReasonEn)) ||
    (c.curatedReason && REASON_SLOP_ZH.test(c.curatedReason));
}

// isReasonIncomplete — the take exists in Chinese but is unshippable on the EN
// face: curatedReasonEn blank, or contaminated with CJK (2026-08-31: gemini
// omitted one item's En and the 中文 take rendered on the EN card). Kept SEPARATE
// from isReasonSlop on purpose — slop judges writing quality, this judges
// bilingual coverage, and the slop gate's negative fixtures (zh-only good takes)
// must stay non-slop. Consumed by repairBoilerplateReasons (cron + backfill)
// and pipeline-gates S 段.
function isReasonIncomplete(c) {
  const zh = String((c && c.curatedReason) || '').trim();
  const en = String((c && c.curatedReasonEn) || '').trim();
  return !!zh && (!en || CJK_RE.test(en));
}

module.exports = { main, curateWithClaude, callAnthropic, callGemini, callDeepSeek, callLLM, LLM_PROVIDER, computeHotTopics, isTech, isRehabRelevant, repairBoilerplateReasons, enforceBilingualTakes, REASON_EN_REQUIRED_SINCE, repairMissingFields, repairChineseLimitations, enforceSourceFidelity, lastCuration, isReasonSlop, isReasonIncomplete, isJunkUrl, isJunkItem, isBelowFloor, SCORE_FLOOR, RAW_TEXT_MAX, isCorrespondenceItem, isTruncatedTitle, matchSource, normalizeTitle, ROSTER_JOURNAL_BY_NAME, dateFromUrlPath, dateFromArticlePage, dateFromPubmedId, pmidFromUrl, verifyExaDates, searchExa, SCRAPE_MAX_AGE_DAYS, SCRAPE_BURST_MAX };
