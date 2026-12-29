#!/usr/bin/env node
// Compare a ground-truth line-mark file (from tools/align-tool.html) against a
// day20-debug.json export: per lyric line, report the tracker's detected start
// vs the human-marked true start, so lead/lag errors become hard numbers.
//
// Usage: node tools/analyze-gt.ts <ground-truth.json> <day20-debug.json>
import { readFileSync } from 'node:fs';

const LPP = 6;
const gt = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const dbg = JSON.parse(readFileSync(process.argv[3], 'utf8'));

// tracker detected start per global line index
const det = new Map<number, number>();
for (const e of dbg.timeline as { t: number; ve: number; li: number }[]) {
  const g = e.ve * LPP + e.li;
  if (!det.has(g)) det.set(g, e.t);
}

const marks = (gt.marks ?? []) as { g: number; start: number }[];
const rows: { g: number; true: number; det: number; err: number }[] = [];
for (const m of marks) {
  const d = det.get(m.g);
  if (d === undefined) continue;
  rows.push({ g: m.g, true: m.start, det: d, err: d - m.start });
}
rows.sort((a, b) => a.true - b.true);

console.log(`gt marks: ${marks.length}, matched to tracker: ${rows.length}`);
console.log('  line        true    tracker   err(tracker-true)');
for (const r of rows) {
  const v = Math.floor(r.g / LPP) + 1, l = (r.g % LPP) + 1;
  console.log(`  v${v}L${l}   ${r.true.toFixed(2).padStart(6)}  ${r.det.toFixed(2).padStart(6)}   ${(r.err >= 0 ? '+' : '') + r.err.toFixed(2)}s`);
}
if (rows.length) {
  const errs = rows.map((r) => r.err);
  const mean = errs.reduce((a, b) => a + b, 0) / errs.length;
  const early = errs.filter((e) => e < -0.25).length;
  const late = errs.filter((e) => e > 0.25).length;
  console.log(`\nmean err ${mean >= 0 ? '+' : ''}${mean.toFixed(2)}s | early(${'>0.25s ahead'}) ${early} | late(behind) ${late} | max |err| ${Math.max(...errs.map(Math.abs)).toFixed(2)}s`);
}