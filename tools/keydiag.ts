// Diagnostic: run YIN over a WAV, collect the first N voiced pitch classes, and
// print the DTW cost of every key offset against the opening template window.
// Tells us whether the bootstrap's key choice is the best available or a bug.
import { readFileSync } from 'node:fs';
import { yin, highpassFrame, freqToMidi, midiToPc } from '../src/audio/pitch.ts';
import { flatten, type Song, type FlatSyllable } from '../src/song.ts';

const song: Song = JSON.parse(readFileSync(new URL('../src/data/joy-to-the-world.json', import.meta.url), 'utf8'));
const flat: FlatSyllable[] = flatten(song);

const path = process.argv[2];
const NBOOT = Number(process.argv[3] || 20);
const buf = readFileSync(path);
const sr = buf.readUInt32LE(24);
const dataOff = buf.indexOf(Buffer.from('data'));
const dataLen = buf.readUInt32LE(dataOff + 4);
const samples = new Float32Array(Math.floor(dataLen / 2));
for (let i = 0; i < samples.length; i++) samples[i] = buf.readInt16LE(dataOff + 8 + i * 2) / 32768;

const FRAME = 1024, HOP = 512;
const boot: number[] = [];
const allPcs: (number | null)[] = [];
for (let s = 0; s + FRAME < samples.length; s += HOP) {
  const pf = yin(highpassFrame(samples.subarray(s, s + FRAME), sr), sr);
  const midi = freqToMidi(pf.f0);
  const pc = midi === null ? null : midiToPc(midi);
  allPcs.push(pc);
  if (pf.voiced && pc !== null && pf.clarity >= 0.25 && boot.length < NBOOT) boot.push(pc);
}
console.log(`first ${boot.length} voiced pcs:`, boot.map((p) => ['C','C#','D','D#','E','F','F#','G','G#','A','A#','B'][p]).join(' '));

// DTW cost of each offset against template[0..w)
const pcDist = (a: number, b: number): number => { const d = Math.abs(a - b) % 12; return Math.min(d, 12 - d); };
function dtwCost(pcs: number[], off: number, w: number): number {
  const k = pcs.length;
  let prev = new Float64Array(w), cur = new Float64Array(w);
  const cost = (i: number, j: number): number => pcDist((flat[i]!.pc + off) % 12, pcs[j]!);
  for (let i = 0; i < w; i++) prev[i] = i === 0 ? 0 : Infinity;
  for (let j = 0; j < k; j++) {
    cur[0] = cost(0, j) + prev[0]!;
    for (let i = 1; i < w; i++) cur[i] = cost(i, j) + Math.min(prev[i - 1]!, prev[i]!, cur[i - 1]! + 2);
    const sw = prev; prev = cur; cur = sw;
  }
  let m = Infinity;
  for (let i = 0; i < w; i++) m = Math.min(m, prev[i]!);
  return m / k;
}
const w = Math.min(flat.length, boot.length + 8);
const scores: [number, number][] = [];
for (let off = 0; off < 12; off++) scores.push([off, dtwCost(boot, off, w)]);
scores.sort((a, b) => a[1] - b[1]);
const N = ['C','C#','D','D#','E','F','F#','G','G#','A','A#','B'];
console.log('offset costs (sorted):');
for (const [off, c] of scores) console.log(`  +${off} (${N[off]}): ${c.toFixed(2)}`);