#!/usr/bin/env node
/**
 * strip-c2pa.js — one-off repair (2026-12-06).
 *
 * Image files that reached Cindy's Mac through Claude's file hand-off came back
 * with a C2PA provenance manifest embedded ("Claude provided this file at the
 * request of a user…", signed by Anthropic): a `caBX` chunk in PNGs, a
 * <metadata><c2pa:manifest> block in SVGs. The repo is public, so anyone reading
 * the source files can see it. It never reached LinkedIn (the carousel PDF is
 * rebuilt from the .pdf.png's PIXELS, which the manifest doesn't touch).
 * Cause fixed at the source: poster re-renders now run on the Mac itself.
 *
 * What it does — metadata only, never pixels or drawing paths:
 *   *.png  drop every `caBX` chunk (IDAT untouched → same image, same .pdf.png payload)
 *   *.svg  drop the <metadata> block that holds a c2pa:manifest and the xmlns:c2pa attribute
 * Scope: image files (png/svg/jpg/jpeg/pdf/webp) under linkedin/ and vendor/ — the
 * published content where it turned up. An image of another type still carrying "c2pa"
 * is reported, not touched (so nothing is silent). Idempotent — a second pass finds nothing.
 * Git history keeps the old blobs; this only cleans the current tree.
 *
 *   DRY_RUN=true node scripts/strip-c2pa.js   # report only
 *   node scripts/strip-c2pa.js                # apply
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const DRY = process.env.DRY_RUN === 'true';
const ROOTS = ['linkedin', 'vendor'];
const IMAGE = /\.(png|svg|jpe?g|pdf|webp)$/i;

function* walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) yield* walk(p);
    else if (e.isFile()) yield p;
  }
}

function stripPng(buf) {
  if (buf.readUInt32BE(0) !== 0x89504e47) return null;
  const out = [buf.subarray(0, 8)];
  let i = 8, dropped = 0;
  while (i < buf.length) {
    const len = buf.readUInt32BE(i), type = buf.toString('latin1', i + 4, i + 8), end = i + 12 + len;
    if (type === 'caBX') dropped++; else out.push(buf.subarray(i, end));
    i = end;
  }
  return dropped ? Buffer.concat(out) : null;
}

function stripSvg(text) {
  const next = text
    .replace(/<metadata>\s*<c2pa:manifest>[\s\S]*?<\/c2pa:manifest>\s*<\/metadata>/g, '')
    .replace(/\s+xmlns:c2pa="[^"]*"/g, '');
  return next !== text ? next : null;
}

let fixed = 0, saved = 0;
const unhandled = [];
const files = ROOTS.filter((r) => fs.existsSync(path.join(ROOT, r))).flatMap((r) => [...walk(path.join(ROOT, r))]).filter((f) => IMAGE.test(f));
for (const f of files) {
  const buf = fs.readFileSync(f);
  if (!buf.includes('c2pa')) continue;
  const rel = path.relative(ROOT, f);
  let next = null;
  if (f.endsWith('.png')) next = stripPng(buf);
  else if (f.endsWith('.svg')) { const t = stripSvg(buf.toString('utf8')); next = t == null ? null : Buffer.from(t, 'utf8'); }
  if (!next || next.includes('c2pa')) { unhandled.push(rel); continue; }
  fixed++; saved += buf.length - next.length;
  console.log(`  ${DRY ? 'would strip' : 'stripped'}  ${rel}  (-${buf.length - next.length} bytes)`);
  if (!DRY) fs.writeFileSync(f, next);
}
console.log(`strip-c2pa: ${fixed} file(s) ${DRY ? 'would be ' : ''}cleaned, ${(saved / 1024).toFixed(0)} KB of metadata${unhandled.length ? `\n  NOT handled (still contain "c2pa"):\n    ${unhandled.join('\n    ')}` : ''}`);
if (unhandled.length) process.exitCode = 1;
