#!/usr/bin/env node
// Joint optimization: sweep onset dipFactor x minInterval for the TIME-BASED
// detector at the faithful 64 ms window (FRAME=1024 @16k, matching live's
// decoupled onset rms), scoring the PENALIZED mean |err| across all marked
// recordings (unreached lines counted as errors, so a frozen config can't win).
// Usage: node tools/optimize.ts
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

const RECS: [string, string, string][] = [
  ['rec15', '/tmp/opencode/day20/real15/user.wav', 'tools/day20-ground-truth-15.json'],
  ['rec8', '/tmp/opencode/day20/tune/rec8.wav', 'tools/day20-ground-truth-8.json'],
  ['rec9', '/tmp/opencode/day20/real9/user7.wav', 'tools/day20-ground-truth-9.json'],
  ['rec10', '/tmp/opencode/day20/tune/rec10.wav', 'tools/day20-ground-truth-10.json'],
  ['rec0', '/tmp/opencode/day20/tune/rec0.wav', 'tools/day20-ground-truth-0.json'],
  ['rec2', '/tmp/opencode/day20/tune/rec2.wav', 'tools/day20-ground-truth-2.json'],
  ['rec6', '/tmp/opencode/day20/tune/rec6.wav', 'tools/day20-ground-truth-6.json'],
  ['rec19', '/tmp/opencode/day20/real19/user.wav', 'tools/day20-ground-truth-19.json'],
];
const FRAME = '1024', HOP = '512';
const DIPS = [1.1, 1.15, 1.2];
const MIS = [0.1, 0.2, 0.25, 0.3, 0.35];

function score(wav: string, gt: string, dip: number, mi: number): { pen: number; cov: string } {
  const out = execFileSync('node', ['tools/score-gt.ts', wav, gt, String(dip), String(mi), FRAME, HOP], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  const line = out.trim().split('\n').pop() as string;
  const pen = Number(line.match(/penalized=([\d.]+)/)?.[1] ?? NaN);
  const cov = line.match(/coverage=(\d+\/\d+)/)?.[1] ?? '?';
  return { pen, cov };
}

console.log(`dip\\mi ${MIS.map((m) => `mi${m}`.padStart(14)).join('')}   (penalized sum / coverage)`);
let best = { sum: Infinity, dip: 0, mi: 0 };
for (const dip of DIPS) {
  const cells: string[] = [];
  let rowSum = 0;
  for (const mi of MIS) {
    let sum = 0; const covs: string[] = [];
    for (const [, wav, gt] of RECS) { const { pen, cov } = score(wav, gt, dip, mi); sum += pen; covs.push(cov); }
    rowSum += sum;
    cells.push(`${sum.toFixed(1)} ${covs.join(',')}`.padStart(14));
    if (sum < best.sum) best = { sum, dip, mi };
  }
  console.log(`dip${String(dip).padEnd(4)} ${cells.join('')}`);
}
console.log(`\nBEST: dip=${best.dip} mi=${best.mi}  penalized sum=${best.sum.toFixed(2)}`);
console.log('(round23 frame-based reference sum was 10.92)');