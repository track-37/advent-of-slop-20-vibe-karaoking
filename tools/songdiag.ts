// Diagnostic: dump the singer's voiced pitch-class sequence over time, and for
// each of the 12 key offsets run the full online-DTW tracking, reporting the
// final position, mean confidence, and how many distinct template lines the
// position visited. Tells us (a) what was sung and (b) which key tracks best.
import { readFileSync } from 'node:fs';
import { yin, highpassFrame, freqToMidi, midiToPc } from '../src/audio/pitch.ts';
import { flatten, type Song, type FlatSyllable } from '../src/song.ts';

const song: Song = JSON.parse(readFileSync(new URL('../src/data/joy-to-the-world.json', import.meta.url), 'utf8'));
const flat: FlatSyllable[] = flatten(song);
const N = ['C','C#','D','D#','E','F','F#','G','G#','A','A#','B'];

const path = process.argv[2];
const buf = readFileSync(path);
const sr = buf.readUInt32LE(24);
const dataOff = buf.indexOf(Buffer.from('data'));
const dataLen = buf.readUInt32LE(dataOff + 4);
const samples = new Float32Array(Math.floor(dataLen / 2));
for (let i = 0; i < samples.length; i++) samples[i] = buf.readInt16LE(dataOff + 8 + i * 2) / 32768;

const FRAME = 1024, HOP = 512;
// collect voiced (pc, t, clarity)
const voiced: { t: number; pc: number; c: number }[] = [];
for (let s = 0; s + FRAME < samples.length; s += HOP) {
  const pf = yin(highpassFrame(samples.subarray(s, s + FRAME), sr), sr);
  const midi = freqToMidi(pf.f0);
  if (pf.voiced && midi !== null && pf.clarity >= 0.25) {
    voiced.push({ t: (s + FRAME / 2) / sr, pc: midiToPc(midi), c: pf.clarity });
  }
}
console.log('voiced frames:', voiced.length, 'over', (voiced[voiced.length-1]?.t ?? 0).toFixed(1), 's');
// note sequence, compressed (drop immediate repeats)
const seq: string[] = [];
let last = -1;
for (const v of voiced) { if (v.pc !== last) { seq.push(N[v.pc]); last = v.pc; } }
console.log('note sequence (repeats collapsed):', seq.join(' '));

// distinct pitch classes used
const used = new Set(voiced.map((v) => v.pc));
console.log('distinct pcs used:', [...used].sort((a,b)=>a-b).map((p)=>N[p]).join(' '), `(${used.size}/12)`);

// full-recording DTW tracking for each forced key offset
const pcDist = (a: number, b: number): number => { const d = Math.abs(a - b) % 12; return Math.min(d, 12 - d); };
function trackKey(off: number): { finalPos: number; meanConf: number; maxPos: number } {
  const n = flat.length;
  let prev = new Float64Array(n), col = new Float64Array(n);
  prev.fill(Infinity); prev[0] = 0;
  let maxPos = 0, confSum = 0, confN = 0;
  for (const v of voiced) {
    col[0] = pcDist((flat[0]!.pc + off) % 12, v.pc) + prev[0]!;
    for (let i = 1; i < n; i++) {
      const c = pcDist((flat[i]!.pc + off) % 12, v.pc);
      col[i] = c + Math.min(prev[i-1]!, prev[i]!, col[i-1]! + 2);
    }
    let best = 0, bestVal = col[0]!, second = Infinity;
    for (let i = 1; i < n; i++) {
      if (col[i]! < bestVal) { second = bestVal; bestVal = col[i]!; best = i; }
      else if (col[i]! < second) second = col[i]!;
    }
    if (best > maxPos) maxPos = best;
    const margin = second === Infinity ? 1 : Math.min(1, (second - bestVal) / 4);
    confSum += 0.5 * margin + 0.5 * v.c; confN++;
    const sw = prev; prev = col; col = sw;
  }
  return { finalPos: maxPos, meanConf: confN ? confSum / confN : 0, maxPos };
}
console.log('\nforced-key tracking (global argmin, no banding — shows which key fits):');
const results: [number, number, number][] = [];
for (let off = 0; off < 12; off++) {
  const r = trackKey(off);
  results.push([off, r.meanConf, r.maxPos]);
}
results.sort((a, b) => b[1] - a[1]);
for (const [off, conf, maxPos] of results) {
  console.log(`  +${off} (${N[off]}): meanConf=${conf.toFixed(2)} maxPos=${maxPos}/${flat.length}`);
}