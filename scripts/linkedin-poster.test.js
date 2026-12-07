/*
 * Daily poster carousel — invariants that are silent if broken (runs in npm test).
 *
 * P1  every specialty has a pigment + on-pigment tint in colors.css, and both the
 *     tint and white clear 4.5:1 on the LIVE pigment (the handoff verified its tints
 *     on a different palette — 2026-09-17 decision kept ours).
 * P2  the day.json validator rejects the overflow/format failures the fixed canvas
 *     can't show (length, middot, glyphs the latin-subset fonts lack, schema extras).
 * P3  the source check rejects invented numbers, unstated study designs and
 *     title-as-claim — handoff content rule 1/2 ("never fabricate study data").
 * P4  the PDF writer produces a structurally valid N-page PDF (LinkedIn document
 *     post = the only swipeable carousel).
 * P5  both scripts are actually run by the daily cron (written ≠ wired — 5 times).
 * P6  illustration library (2026-12-04): every motif's file exists and is a single-
 *     colour #FFFFFF vector (the renderer recolours by replacing that one value —
 *     a second colour would stay white on every pigment); every specialty has a
 *     default; an unknown motif is rejected by the validator and replaced by the
 *     default in the draft; markdown markers are stripped / rejected.
 *     2026-12-06: every picture except the neutral one has a `topic` rule and is
 *     checked against the slide's own words (pictureError); the fallback is checked too.
 * P7  the draft loop itself, with a scripted model (retry, keep-the-copy, fallback), the
 *     picture log it writes, and the reader that counts it (poster-picture-stats.js).
 *
 * Pure node: no satori/resvg, no network — safe in every workflow.
 */
const fs = require('fs');
const path = require('path');
const { loadTaxonomy, validateDay, contrast, buildPdf, loadMotifs, motifIdFor, fadeSvg } = require('./linkedin-poster');
const { checkAgainstSource, alignCopies, duplicateErrors, buildDay, cleanCopy, populationError, pictureError, pictureProblem, namedIn, fallbackMotif, draft } = require('./linkedin-poster-claims');
const stats = require('./poster-picture-stats');

let fail = 0;
const ok = (cond, msg) => { console.log(`${cond ? '  ✓' : '  ✗'} ${msg}`); if (!cond) fail++; };

console.log('\nP1. taxonomy × colors.css × contrast');
const TAX = loadTaxonomy();
ok(Object.keys(TAX).length === 8, `8 specialties loaded (got ${Object.keys(TAX).length})`);
for (const c of Object.values(TAX)) {
  const t = contrast(c.tint, c.pigment), w = contrast('#FFFFFF', c.pigment);
  ok(t >= 4.5 && w >= 4.5, `${c.idx} ${c.id}: tint ${t.toFixed(2)}:1, white ${w.toFixed(2)}:1 on ${c.pigment}`);
}

console.log('\nP2. day.json validator');
const paper = (o = {}) => ({ categoryId: 'neurological', claim: 'A plain clinical claim.', context: 'What the study looked at.', journal: 'Clinical Rehabilitation', signal: 75, ...o });
const day = (lead, sup = [paper(), paper(), paper(), paper()]) => ({ date: '2026-09-22', lead, supporting: sup });
ok(validateDay(day(paper()), TAX).length === 0, 'a clean day passes');
ok(validateDay(day(paper({ claim: 'x'.repeat(96) })), TAX).some((e) => /claim is 96 chars/.test(e)), 'claim > 95 chars is rejected');
ok(validateDay(day(paper({ journal: 'Neurorehabilitation & Neural Repair' })), TAX).some((e) => /journal is 35 chars/.test(e)), 'journal > 34 chars is rejected (the handoff\'s own example is 35)');
ok(validateDay(day(paper({ claim: 'Neuro · Rehab' })), TAX).some((e) => /middot/.test(e)), 'middot is rejected');
ok(validateDay(day(paper({ claim: 'Scores ≥ 85 → better' })), TAX).some((e) => /can't draw/.test(e)), 'characters missing from the font subset are rejected');
ok(validateDay(day(paper({ categoryId: 'rehab-tech' })), TAX).some((e) => /categoryId/.test(e)), 'rehab-tech is an overlay, not a ground');
ok(validateDay(day(paper({ title: 'raw' })), TAX).some((e) => /not in the schema/.test(e)), 'fields outside the schema are rejected');
ok(validateDay(day(paper(), [paper(), paper(), paper(), paper(), paper()]), TAX).some((e) => /max 4/.test(e)), 'more than 4 supporting papers is rejected');
ok(validateDay(day(paper(), [paper()]), TAX).length === 0, 'a short day (1 supporting) is allowed — renders 2 slides');

console.log('\nP3. copy vs source');
const src = {
  title: 'Implementation of group-based health education and exercise for individuals with knee osteoarthritis in brazilian primary health care: a mixed-methods study.',
  summary: 'A mixed-methods implementation study found high recruitment (87.3%), retention (83%), and adherence.',
};
ok(checkAgainstSource({ claim: 'Group classes for knee arthritis can run inside public primary care.', context: 'A mixed-methods study found retention of 83%.' }, src).length === 0, 'faithful copy passes (numbers and design present in source)');
ok(checkAgainstSource({ claim: 'Group classes help 120 patients.', context: 'x' }, src).some((e) => /"120"/.test(e)), 'invented number is rejected');
ok(checkAgainstSource({ claim: 'Group classes help knees.', context: 'An RCT in Brazil.' }, src).some((e) => /RCT/.test(e)), 'unstated study design is rejected');
ok(checkAgainstSource({ claim: 'Implementation of group-based health education and exercise for knee osteoarthritis', context: 'x' }, src).some((e) => /raw title/.test(e)), 'title-as-claim is rejected');

console.log('\nP3b. copy belongs to its own paper (2026-11-18: lead shipped with paper 2\'s claim)');
const stroke = { title: 'Network-Based Brain Stimulation: Targeting the Frontoparietal Network for Cognitive Rehabilitation After Stroke Systematic Review and Meta-Analysis.', summary: 'A systematic review and meta-analysis of 21 RCTs found that non-invasive brain stimulation (NIBS) targeting the frontoparietal network improved executive function, working memory, and attention in stroke survivors, with superior outcomes when combined with cognitive training.' };
const spect = { claim: 'SPECT-CT may complement other imaging in chronic low back pain.', context: 'This study explored how SPECT-CT findings relate to MRI and CT results in patients with chronic low back pain.' };
const nibs = { claim: 'Brain stimulation plus cognitive training may aid cognition after stroke.', context: 'This review looked at non-invasive brain stimulation of the frontoparietal network in stroke survivors.' };
ok(checkAgainstSource(spect, stroke).some((e) => /do not match this paper/.test(e)), 'another paper\'s copy on this paper is rejected');
ok(checkAgainstSource(nibs, stroke).length === 0, 'the paper\'s own copy passes');
const reply = [2, 3, 4, 5].map((i) => ({ i, claim: `claim ${i}`, context: `context ${i}` }));
const al = alignCopies(reply, 5);
ok(al.errs.some((e) => /^paper 1 is missing/.test(e)) && !al.fresh[0].claim, 'a reply that omits paper 1 is an error, never filled from array position');
ok(al.fresh[1].claim === 'claim 2' && al.fresh[4].claim === 'claim 5', 'the other papers map by their "i" number');
ok(alignCopies([{ i: '1', claim: 'a' }], 1).errs.length === 0, 'a string "i" is accepted');
ok(alignCopies([{ i: 1, claim: 'a' }, { i: 1, claim: 'b' }], 1).errs.some((e) => /2 times/.test(e)), 'a duplicated "i" is an error');
ok(duplicateErrors([spect, spect, nibs]).some((e) => /^paper 1 claim is identical to paper 2/.test(e)), 'two papers with the same claim are rejected');
ok(duplicateErrors([spect, nibs]).length === 0, 'distinct copy passes the duplicate check');

console.log('\nP4. PDF writer');
const px = (w, h) => ({ width: w, height: h, rgba: Buffer.alloc(w * h * 4, 255) });
const pdf = buildPdf([px(4, 5), px(4, 5), px(4, 5)]).toString('latin1');
ok(pdf.startsWith('%PDF-1.4') && pdf.trimEnd().endsWith('%%EOF'), 'header and EOF present');
ok(/\/Type \/Pages \/Kids \[[^\]]+\] \/Count 3/.test(pdf), '3 pages declared');
const sx = +pdf.match(/startxref\n(\d+)/)[1];
ok(pdf.slice(sx, sx + 4) === 'xref', 'startxref points at the xref table');

// 2026-12-05: a hand-edited day re-rendered with linkedin-poster.js alone kept the OLD
// .pdf.png (it carries its own checksum, so the morning task attached the stale carousel).
const posterSrc = fs.readFileSync(path.join(__dirname, 'linkedin-poster.js'), 'utf8');
ok(/require\('\.\/pdf-to-png'\)\.bytesToPng\(pdfBytes\)/.test(posterSrc), 'the renderer writes the .pdf.png from the same bytes as the PDF (cannot drift)');

console.log('\nP5. wired into the daily cron');
const wf = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'refresh.yml'), 'utf8');
ok(/node scripts\/linkedin-poster-claims\.js/.test(wf), 'refresh.yml runs linkedin-poster-claims.js');
ok(/node scripts\/linkedin-poster\.js/.test(wf), 'refresh.yml runs linkedin-poster.js');

console.log('\nP6. illustration library');
const MOT = loadMotifs();
const ILLUS = path.join(__dirname, '..', 'vendor', 'illustrations', 'poster');
const ids = Object.keys(MOT.motifs);
ok(ids.length >= 20, `${ids.length} motifs in motifs.json`);
let badFiles = [];
for (const id of ids) {
  const m = MOT.motifs[id], f = path.join(ILLUS, m.file);
  if (!fs.existsSync(f)) { badFiles.push(`${id}: ${m.file} missing`); continue; }
  const svg = fs.readFileSync(f, 'utf8');
  const colours = new Set((svg.match(/#[0-9A-Fa-f]{6}\b/g) || []).map((c) => c.toUpperCase()));
  if (colours.size !== 1 || !colours.has('#FFFFFF')) badFiles.push(`${id}: colours ${[...colours].join(',') || 'none'} (must be #FFFFFF only)`);
  if (/<(image|text|script)\b|rgb\(|currentColor/i.test(svg)) badFiles.push(`${id}: contains raster/text/script or a non-hex colour`);
  if (!/viewBox="/.test(svg)) badFiles.push(`${id}: no viewBox to replace`);
  // 2026-12-06: files handed over through Claude's file transfer came back with a C2PA provenance block —
  // the repo is public. Strip with `node scripts/strip-c2pa.js`; add new art straight from the artist's files.
  // A WARNING, not a failure: npm test gates every cron run, and metadata must never stop the daily edition.
  if (/c2pa/i.test(svg)) console.warn(`  ⚠ ${id}: contains a C2PA provenance block — run node scripts/strip-c2pa.js`);
  if (!(Array.isArray(m.ink) && m.ink.length === 4 && m.ink.every(Number.isFinite) && m.ink[2] > 0 && m.ink[3] > 0)) badFiles.push(`${id}: bad ink box in motifs.json`);
  if (!m.use || !m.use.trim()) badFiles.push(`${id}: empty "use" (the LLM picks from it)`);
  if (m.focusY != null && !(m.focusY >= 0 && m.focusY <= 1)) badFiles.push(`${id}: focusY ${m.focusY} outside 0..1`);
  if (m.wide != null && (m.wide !== true || !m.fullFrame)) badFiles.push(`${id}: wide must be true and only on fullFrame motifs`);
  // 2026-12-05: tall thin drawings (full-length standing figures, a lone spine) never sat well in
  // any layout. New art is either a full-frame close-up (fullFrame: ink = whole canvas) or roughly square.
  const vb = ((svg.match(/viewBox="([^"]*)"/) || [])[1] || '').split(/[\s,]+/).map(Number);
  if (m.fullFrame && !(m.ink.join(' ') === vb.join(' ') && m.ink[2] === m.ink[3])) badFiles.push(`${id}: fullFrame but ink [${m.ink}] is not the file's square viewBox [${vb}]`);
  if (!m.fullFrame && m.ink[2] / m.ink[3] < 0.65) badFiles.push(`${id}: ink aspect ${(m.ink[2] / m.ink[3]).toFixed(2)} < 0.65 — redraw as a full-frame close-up`);
}
ok(badFiles.length === 0, `every motif file exists, is single-colour #FFFFFF, and has a usable viewBox${badFiles.length ? ':\n      ' + badFiles.join('\n      ') : ''}`);
// 2026-12-05: the left fade was a nested CSS mask that satori silently dropped (hard cut on
// every top-right bleed). The fades now live inside the SVG; the bleed must not go back to CSS masks.
const faded = fadeSvg('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><path d="M0 0h10v10z"/></svg>', [0, 0, 10, 10], { left: 0.3, bottom: 0.32 });
ok(/<mask id="cadFadeL"/.test(faded) && /<mask id="cadFadeB"/.test(faded) && /<g mask="url\(#cadFadeL\)"><g mask="url\(#cadFadeB\)"><path/.test(faded) && /<\/g><\/g><\/svg>$/.test(faded), 'fadeSvg wraps the drawing in a left and a bottom fade mask');
ok(!/function artBleed[\s\S]*?\n}/.exec(posterSrc)[0].includes('maskImage'), 'the top-right bleed fades inside the SVG, not with CSS mask-image');
// 2026-12-05/06: people pictures vs the paper's population (motifs.json `population`)
const badPop = Object.entries(MOT.motifs).filter(([, m]) => m.population).filter(([, m]) => { try { ['needs', 'clashes', 'unless'].forEach((k) => m.population[k] && new RegExp(m.population[k], 'i')); return !m.population.who || !(m.population.needs || m.population.clashes || m.population.adult === true); } catch (_) { return true; } }).map(([id]) => id);
ok(badPop.length === 0, `population rules compile and say who the picture shows${badPop.length ? ' (bad: ' + badPop.join(', ') + ')' : ''}`);
const burns = { title: 'Enzymatic versus Surgical Debridement in Burns: Impact on Post-Discharge Rehabilitation Needs. A Retrospective Cohort Study', summary: 'A retrospective cohort study of 74 burn patients found enzymatic debridement was associated with lower need for rehabilitation.' };
ok(/^motif "child"/.test(populationError('child', burns) || ''), 'child picture on a paper that never mentions children is rejected (12-07 burns)');
ok(populationError('child', { title: 'Progressive resistance exercise for ambulant adolescents with spastic cerebral palsy' }) === null, 'child picture on an adolescent CP paper passes');
ok(/^motif "runner"/.test(populationError('runner', { title: 'Return to duty after meniscal repair in 48 male tactical athletes' }) || ''), 'female runner on a male cohort is rejected (12-05)');
ok(populationError('runner', { title: 'Hamstring injury in male and female sprinters' }) === null, 'female runner on a mixed cohort passes');
ok(/^motif "strength"/.test(populationError('strength', { title: 'Blood flow-restricted resistance training for older adults' }) || ''), 'young man lifting on an older-adults paper is rejected (12-05)');
ok(populationError('knee', burns) === null, 'pictures without people are never population-checked');
ok(/^motif "olderex"/.test(populationError('olderex', { title: 'Whole-body electromyostimulation in older women with sarcopenia' }) || ''), 'older man exercising on an older-women paper is rejected');
ok(populationError('cane', { title: 'Whole-body electromyostimulation in older women with sarcopenia' }) === null, 'older woman with a cane on an older-women paper passes');
ok(populationError('olderex', { title: 'Training and cuff parameters in low-load blood flow-restricted resistance training for older adults' }) === null, 'older man exercising on an older-adults training paper passes');
// 2026-12-06: picture vs text. Until now only people pictures were checked; a phone, a massage or the
// specialty default (a knee on every orthopaedic paper) went out unchecked. See pictureError().
const rx = (x) => { try { return new RegExp(x, 'i'); } catch (_) { return null; } };
const neutral = ids.filter((id) => MOT.motifs[id].neutral);
ok(neutral.length >= 1 && neutral.includes(MOT.fallback), `motifs.json names a neutral fallback picture (${MOT.fallback})`);
const badTopic = ids.filter((id) => !MOT.motifs[id].neutral).filter((id) => {
  const m = MOT.motifs[id], ts = [].concat(m.topic || []);
  if (!ts.length || ts.some((t) => typeof t !== 'string' || !rx(t)) || (m.not && !rx(m.not))) return true;
  return !ts.every((t) => rx(t).test(`${m.label} . ${m.use}`));     // a topic its own description doesn't match is a typo
});
ok(badTopic.length === 0, `every non-neutral motif has a topic rule that compiles and matches its own description${badTopic.length ? ' (bad: ' + badTopic.join(', ') + ')' : ''}`);
const P = (title, claim, context, o) => [{ category: 'orthopedic', title, ...o }, { claim, context: context || '' }];
const rej = (id, a) => new RegExp(`^motif "${id}"`).test(pictureError(id, ...a) || '');
const cpStrength = P('A tailored strengthening programme with progressive resistance exercise for ambulant adolescents with spastic cerebral palsy', 'Tailored resistance programs support strength training in cerebral palsy.', '', { category: 'pediatric' });
ok(rej('app', cpStrength) && pictureError('child', ...cpStrength) === null, 'a phone on a slide that names nothing digital is rejected; the child picture passes');
const tavns = P('Transcutaneous Auricular Vagus Nerve Stimulation Improves Motor Function of Upper Extremity in Adults with Chronic Ischemic Stroke', 'taVNS with exercise may improve upper limb function after stroke.', '', { category: 'neurological' });
ok(rej('estim', tavns) && pictureError('ear', ...tavns) === null, 'forearm electrodes on an ear-stimulation paper are rejected; the ear picture passes (10-13)');
const hipFx = P('Early postoperative functional exercise adherence and 3-month hip functional recovery after femoral neck fracture surgery', 'Early exercise adherence after hip fracture surgery links to better function.');
ok(rej('knee', hipFx) && rej('spine', hipFx) && rej('neck', hipFx) && pictureError('pelvis', ...hipFx) === null, 'a knee, spine or neck on a hip-fracture slide is rejected ("femoral neck" is not a neck); the pelvis passes');
ok(fallbackMotif(...hipFx) === 'pelvis', 'the fallback for an orthopaedic hip paper is the pelvis, not the old specialty default (knee)');
const burnsCopy = { claim: 'Enzymatic burn debridement linked to fewer rehab needs.' };
ok(rej('manual', [burns, burnsCopy]) && rej('knee', [burns, burnsCopy]) && !pictureError(fallbackMotif(burns, burnsCopy), burns, burnsCopy), 'a massage or the old orthopaedic default (knee) on the burns cohort is rejected; its fallback passes the check (12-07)');
ok(fallbackMotif({ category: 'orthopedic', title: 'Implementation science in musculoskeletal care and rehabilitation.' }, { claim: 'Use implementation science to integrate evidence into musculoskeletal care.' }) === MOT.fallback, 'a slide that names nothing drawable gets the neutral picture');
// 2026-12-06: 12 more pictures (38-49)
ok(pictureError('legstim', ...P('Efficacy of Neuromuscular Electrical Stimulation (NMES) on Lower Limb Mobility after stroke', 'Consider NMES to improve lower limb function after stroke.')) === null && rej('legstim', tavns) && rej('estim', P('Efficacy of Neuromuscular Electrical Stimulation (NMES) on Lower Limb Mobility after stroke', 'Consider NMES to improve lower limb function after stroke.')), 'leg stimulation uses the thigh picture, never the forearm one; ear stimulation uses neither');
ok(rej('scale', P('Digital handgrip assessment in musculoskeletal health: reliability and measurement precision', 'Use the same digital handgrip dynamometer to track progress.')) && pictureError('scale', ...P('Development and psychometric evaluation of the Post Activity Symptom Scale', 'A new scale can track post-exertional malaise.')) === null, 'the rating-scale picture is for questionnaires, not instrument tests');
const olderWomen = P('Low balance confidence in relation to strength training, walking and physical function among older women', 'Strength training in older women goes with better balance confidence.', '', { category: 'geriatric' });
ok(pictureError('chairrise', ...olderWomen) === null && rej('olderex', olderWomen) && rej('chairrise', P('Validation of the five-repetition sit-to-stand test in patients with severe COPD exacerbation', 'Use the 5STS test to assess readmission risk.')), 'older women exercising get the chair-rise picture, not the older man; a sit-to-stand paper that never mentions older adults does not');
ok(rej('teen', cpStrength) && rej('hamstring', P('Midlife mobility assessment from the pocket: smartphone placement at the thigh', 'A smartphone in a pocket works for mobility screening.')) && rej('matex', P('Patient experiences with a digital health application for knee disorders', 'Digital health apps are good for bridging rehab gaps.')), 'teen athlete, hamstring and mat-exercise pictures are not unlocked by "training", a thigh pocket or "bridging gaps"');
ok(rej('cane', P('Scapular stabilisation for shoulder pain: stakeholder views on imaging and managing care', 'Stakeholders want less imaging for shoulder pain.')), '"older" / "aging" inside shoulder, stakeholder, imaging, managing do not unlock the older-adult pictures');
ok(rej('hand', P('First-hand experience of a two-arm trial of a hands-free wheelchair interface', 'A hands-free interface works.')), 'first-hand, hands-free and "two-arm trial" are not a hand');
ok(rej('aquatic', P('Aquatic plyometrics in adolescent patellofemoral pain syndrome', 'Aquatic plyometrics beat land exercise for adolescent knee pain.')), 'an adult in the picture is rejected when the title is about adolescents');
ok(pictureError('armtherapy', ...P('Task-specific reaching practice for the arm in routine therapy after stroke', 'More therapist-led arm practice improves reaching after stroke.', '', { category: 'neurological' })) === null && rej('armtherapy', P('Robot-assisted arm training after stroke', 'Robots help arm recovery after stroke.')), 'therapist-led arm practice after stroke can use armtherapy; a robot paper cannot');
ok(pictureError('clinician', burns, {}) === null && pictureError('unicorn', burns, {}) === null, 'the neutral picture always passes; an unknown id is left to the fallback');
const stray = Object.keys(TAX).flatMap((c) => [P('t', 'c', '', { category: c }), cpStrength, tavns, hipFx].map((a) => [fallbackMotif(a[0], a[1]), a])).filter(([id, a]) => pictureError(id, ...a));
ok(stray.length === 0, 'whatever the fallback picks passes the same check (nothing reaches a slide unchecked)');
// 2026-12-06 (later): "mentioned somewhere" is not "what the slide is about". Headline first, and no
// treatment picture for the side that lost or did not help.
const kindOf = (id, a) => (pictureProblem(id, ...a) || {}).kind || null;
const tactical = P('Return to high-demand occupations after meniscal repair in tactical athletes', 'Tactical athletes face a long gap between daily function and high-intensity training.', '', { category: 'sports' });
ok(kindOf('knee', tactical) === 'off-headline' && kindOf('landing', tactical) === null && namedIn('knee', ...tactical) === 'title' && namedIn('landing', ...tactical) === 'claim', 'headline first: the knee (only in the paper\'s title) loses to the picture the claim names (12-05 slide 5)');
const homeArm = P('Self-guided home-based rehabilitation for upper limb motor recovery in people with stroke.', 'Self-guided home rehabilitation requires ongoing clinical oversight.', '', { category: 'neurological' });
ok(kindOf('hand', homeArm) === null && namedIn('hand', ...homeArm) === 'title', 'headline first adds no neutral slides: when the claim names nothing drawable, a title-level picture stays allowed');
const cervical = P('Conservative interventions for degenerative cervical spine disease', 'For degenerative cervical spine disease, consider acupuncture and exercise over manual therapy.');
ok(kindOf('manual', cervical) === 'comparator' && kindOf('needling', cervical) === null && kindOf('neck', cervical) === null, '"consider acupuncture … over manual therapy": no massage picture for the comparator; needling and the neck pass');
const mce = P('Motor control exercises versus general strength training for non-specific chronic low back pain', 'Motor control exercises may not be superior to general strength training for LBP.');
ok(kindOf('matex', mce) === 'no-benefit' && kindOf('spine', mce) === null, 'a treatment the claim says did not help is not pictured; the body region is');
ok(kindOf('aquatic', P('Aquatic plyometrics in patellofemoral pain syndrome', 'Aquatic plyometrics better than land exercises for knee pain.')) === null
  && kindOf('talk', P('CO-OP versus Motivational Interviewing after stroke', 'CO-OP and motivational interviewing yield similar gains in stroke recovery.', '', { category: 'neurological' })) === null
  && kindOf('vr', P('VR versus conventional therapy after stroke', 'Virtual reality is not inferior to conventional therapy after stroke.', '', { category: 'neurological' })) === null
  && kindOf('app', P('Tele-exercise engagement in older adults', 'Do not fear tech for older adults; tele-exercise is feasible for fall risk patients.', '', { category: 'geriatric' })) === null,
  'the winner of a comparison, "similar gains", "not inferior" and an unrelated "do not" keep their treatment picture');
ok(fallbackMotif(...cpStrength) === 'cpwalker' && fallbackMotif(...P('Transcutaneous Vagus Nerve Stimulation Improves Motor Function of Upper Extremity in Adults with Chronic Ischemic Stroke', 'TA VNS with exercise may improve upper limb function in chronic ischemic stroke patients.', '', { category: 'neurological' })) === 'ear', 'fallback ties go to the longer, more specific match (cerebral palsy → cpwalker, not brain); "TA VNS" in a headline is the ear');
const badTreat = ids.filter((id) => MOT.motifs[id].treatment && (MOT.motifs[id].neutral || MOT.motifs[id].population && MOT.motifs[id].population.needs));
ok(ids.some((id) => MOT.motifs[id].treatment) && badTreat.length === 0, 'treatment pictures are flagged in motifs.json and are never the neutral or a population picture');
const noDefault = Object.keys(TAX).filter((c) => !MOT.motifs[MOT.categoryDefault[c]]);
ok(noDefault.length === 0, `every specialty has a default motif${noDefault.length ? ' (missing: ' + noDefault.join(', ') + ')' : ''}`);
ok(validateDay(day(paper({ motif: 'knee' })), TAX).length === 0, 'a known motif passes the validator');
ok(validateDay(day(paper({ motif: 'unicorn' })), TAX).some((e) => /motif "unicorn"/.test(e)), 'an unknown motif is rejected by the validator');
ok(motifIdFor({ categoryId: 'geriatric' }) === MOT.categoryDefault.geriatric, 'a day without motif renders its specialty default (old / hand-edited days)');
const item = (o) => ({ category: 'orthopedic', journal: 'Clinical Rehabilitation', title: 't', ...o });
const built = buildDay('2026-12-04', [item(), item({ category: 'geriatric' })], [
  { claim: 'a', context: '_Why this matters: b._', motif: 'spine' },
  { claim: '*c*', context: 'd', motif: 'unicorn' },
]);
ok(built.lead.motif === 'spine', 'the model\'s valid pick is kept');
ok(built.supporting[0].motif === MOT.fallback, 'an unknown pick on a slide that names nothing drawable falls back to the neutral picture, not the specialty default (no retry, no failure)');
ok(built.lead.context === 'Why this matters: b.' && built.supporting[0].claim === 'c', 'markdown markers are stripped from drafted copy (12-03 "_…_", 10-22 "*…*")');
ok(cleanCopy('don\u2019t stop') === 'don\u2019t stop', 'apostrophes survive the markdown strip');
ok(validateDay(day(paper({ context: '*Why this matters*: x' })), TAX).some((e) => /markdown/.test(e)), 'markdown in a hand-edited day is rejected by the validator');

// ── P7: the draft loop with a scripted model, and the picture log (2026-12-06) ─────────────
// The retry / keep-the-copy / fallback path had only been simulated by hand, once. It now runs
// here on every cron. The same loop writes the picture log that poster-picture-stats.js counts.
(async () => {
  console.log('\nP7. draft loop + picture log');
  const dItems = [
    { category: 'orthopedic', journal: 'Clinical Rehabilitation', title: 'Optimal exercise dose in adults with chronic low back pain disorders: a systematic review', summary: 'A systematic review of exercise dose for adults with chronic low back pain found that the best dose is still unclear and that trials rarely report it.' },
    { category: 'geriatric', journal: 'Clinical Rehabilitation', title: 'Training and cuff parameters in low-load blood flow-restricted resistance training for older adults: a systematic review', summary: 'A systematic review in older adults compared low-load blood flow-restricted resistance training with high-load resistance training; high-load training gave larger strength gains.' },
  ];
  const good = [
    { i: 1, claim: 'Exercise dose for chronic low back pain still needs study.', context: 'A systematic review looked at exercise dose in adults with chronic low back pain.', motif: 'spine' },
    { i: 2, claim: 'High-load resistance training beats blood flow restriction for strength.', context: 'A systematic review compared resistance training approaches in older adults.', motif: 'strength' },
  ];
  const run = async (replies) => {
    let n = 0; const warn = console.warn; console.warn = () => {};
    try { return await draft('2026-12-06', dItems, TAX, async () => JSON.stringify({ papers: replies[Math.min(n++, replies.length - 1)] }), 'stub'); } finally { console.warn = warn; }
  };
  try {
    let r = await run([good.map((x) => (x.i === 2 ? { ...x, motif: 'olderex' } : x))]);
    ok(r.attempts === 1 && r.day.supporting[0].motif === 'olderex' && r.tries[1].length === 1 && !r.tries[1][0].rejected, 'a draft whose pictures fit is accepted on the first attempt and logged as such');
    // attempt 1: young man on an older-adults paper. attempt 2: right picture, but the claim is now broken.
    r = await run([good, [good[0], { ...good[1], claim: 'x '.repeat(80), motif: 'olderex' }]]);
    ok(r.attempts === 2 && r.day.supporting[0].motif === 'olderex' && r.day.supporting[0].claim === good[1].claim, 'a retry asked for a better picture changes the picture only — the accepted copy is kept even if the retry breaks it');
    ok(r.tries[1][0].named === 'claim' && r.tries[0][0].named === 'claim', 'the picture log records where the slide names each offered picture');
    ok(r.tries[1][0].motif === 'strength' && r.tries[1][0].rejected === 'population-clash' && r.tries[1][1].motif === 'olderex' && !r.tries[1][1].rejected && r.tries[0].length === 1, 'the picture log records each offer and why it was refused; an accepted paper is not logged again');
    r = await run([good, good, good, good]);
    const fb = r.day.supporting[0].motif;
    ok(r.attempts === 2 && r.copies[1].motif === undefined && fb !== 'strength' && !pictureError(fb, dItems[1], good[1]), 'a picture still wrong after one retry stops the retries and falls back to a picture that passes (no failed carousel, no third LLM call)');
    r = await run([[good[0], { ...good[1], motif: 'unicorn' }]]);
    ok(r.tries[1][0].rejected === 'unknown-id' && !pictureError(r.day.supporting[0].motif, dItems[1], good[1]), 'an invented picture id is logged as unknown-id and replaced by the fallback');
    ok(pictureProblem('estim', ...P('Transcutaneous auricular electrical stimulation for arm recovery after stroke', 'Ear stimulation may help the arm after stroke.')).kind === 'ruled-out' && pictureProblem('app', ...cpStrength).kind === 'not-named' && pictureProblem('aquatic', ...P('Aquatic plyometrics in adolescent patellofemoral pain syndrome', 'Aquatic plyometrics beat land exercise for adolescent knee pain.')).kind === 'adult-on-children', 'every refusal carries a kind the stats can count');
    // the stats reader — fed objects, not files: this test also runs where nothing is writable
    const neutralIds = new Set(ids.filter((id) => MOT.motifs[id].neutral));
    const slides = [
      ...stats.slidesOf('2026-11-30', { lead: { claim: 'text-only day' }, supporting: [] }, { sources: [{ slide: 1, title: 'no picture' }] }, neutralIds),
      ...stats.slidesOf('2026-12-05', { lead: { motif: 'cane' }, supporting: [] }, { sources: [{ slide: 1, title: 'old', motif: 'cane' }] }, neutralIds),
      ...stats.slidesOf('2026-12-08', { lead: { motif: 'spine' }, supporting: [{ motif: 'clinician' }, { motif: 'clinician' }] }, { sources: [
        { slide: 1, title: 'a', motif: 'spine', motifDrafted: 'spine', motifNamedIn: 'claim', motifTries: [{ attempt: 1, motif: 'spine', named: 'claim' }] },
        { slide: 2, title: 'b', motif: 'clinician', motifDrafted: 'manual', motifNamedIn: 'claim', motifNote: 'burns, not massage', motifTries: [{ attempt: 1, motif: 'manual', named: 'claim' }] },
        { slide: 3, title: 'c', motif: 'clinician', motifDrafted: 'clinician', motifFallback: true, motifTries: [{ attempt: 1, motif: 'runner', rejected: 'not-named' }, { attempt: 2, motif: 'runner', rejected: 'not-named' }] },
      ] }, neutralIds),
    ];
    const sum = stats.summarise(slides);
    ok(sum.slides === 4 && sum.trackedSlides === 3 && sum.firstPickAccepted === 2 && sum.retried === 1 && sum.fallback === 1, 'stats: counts first-pick acceptance, retries and fallbacks on logged slides; older and text-only days are not miscounted');
    ok(sum.changedByHand.length === 1 && sum.changedByHand[0].drafted === 'manual' && sum.changedByHand[0].published === 'clinician' && sum.changedByHand[0].note === 'burns, not massage', 'stats: a picture changed by a person shows up even when review.json\'s own `motif` was synced to the new one');
    ok(sum.neutral === 2 && sum.repeats.length === 1 && sum.refusedByKind['not-named'] === 2 && /burns, not massage/.test(stats.report(slides)), 'stats: neutral pictures, same-day repeats and refusal reasons are reported');
    ok(sum.namedIn.claim === 2 && sum.namedIn.neutral === 1 && sum.changedByHand[0].namedIn === 'claim' && /draft picture was named in: claim/.test(stats.report(slides)), 'stats: says where each shipped picture was named — a hand-changed picture that WAS in the headline is the case keyword rules cannot catch');
  } catch (e) { ok(false, `P7 threw: ${e.stack || e.message}`); }

  if (fail) { console.error(`\n✗ linkedin-poster.test: ${fail} failure(s)`); process.exit(1); }
  console.log('\n✓ linkedin-poster.test: all passed');
})();
