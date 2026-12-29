#!/usr/bin/env node
// Tuning loop: run the fused tracker over a recording with several onset/fusion
// configurations and score each against a ground-truth mark file (mean |error| in
// seconds between the highlighted line's start and the human-marked true start).
// Usage: node tools/tune.ts <rec.wav> <gt.json>
import { readFileSync } from 'node:fs';
import { yin, highpassFrame, freqToMidi, midiToPc } from '../src/audio/pitch.ts';
import { OnlineAligner } from '../src/align/aligner.ts';
import { LineMachine } from '../src/align/linemachine.ts';
import { OnsetDetector } from '../src/audio/onset.ts';
import { RhythmTracker } from '../src/align/rhythm.ts';
import { flatten, type Song, type FlatSyllable } from '../src/song.ts';

const LPP = 6;
const song: Song = JSON.parse(readFileSync(new URL('../src/data/joy-to-the-world.json', import.meta.url), 'utf8'));
const flat: FlatSyllable[] = flatten(song);
const gt = JSON.parse(readFileSync(process.argv[3], 'utf8'));
const trueStart = new Map<number, number>();
for (const m of gt.marks as { g: number; start: number }[]) trueStart.set(m.g, m.start);

const buf = readFileSync(process.argv[2]);
const sr = buf.readUInt32LE(24);
const dataOff = buf.indexOf(Buffer.from('data'));
const dataLen = buf.readUInt32LE(dataOff + 4);
const samples = new Float32Array(Math.floor(dataLen / 2));
for (let i = 0; i < samples.length; i++) samples[i] = buf.readInt16LE(dataOff + 8 + i * 2) / 32768;
const FRAME = 1024, HOP = 512;

interface Opts { cap: boolean; capTol: number; catchUp: boolean; minInterval: number; riseK: number; minAbs: number; }
const CONFIGS: [string, Opts][] = [
  ['A mi.09 k1.5', { cap: false, capTol: 8, catchUp: true, minInterval: 0.09, riseK: 1.5, minAbs: 0.003 }],
  ['B mi.09 k2.0', { cap: false, capTol: 8, catchUp: true, minInterval: 0.09, riseK: 2.0, minAbs: 0.003 }],
  ['C mi.11 k1.5', { cap: false, capTol: 8, catchUp: true, minInterval: 0.11, riseK: 1.5, minAbs: 0.003 }],
  ['D mi.09 k1.0', { cap: false, capTol: 8, catchUp: true, minInterval: 0.09, riseK: 1.0, minAbs: 0.003 }],
];

function fuseLocal(rhythm: RhythmTracker, pitchPos: number, pitchConf: number, pitchStarted: boolean, t: number, voiced: boolean, o: Opts, prev: number): number {
  let fused = rhythm.position;
  if (o.cap && pitchStarted && pitchConf >= 0.4) fused = Math.min(fused, pitchPos + o.capTol);
  if (o.catchUp && voiced && pitchStarted && rhythm.silentFor(t) > 1.0) fused = Math.max(fused, Math.min(pitchPos, rhythm.position + 3));
  return Math.max(prev, fused);
}

function run(o: Opts): { starts: Map<number, number>; meanAbs: number } {
  const aligner = new OnlineAligner(flat);
  const lm = new LineMachine(song, flat);
  const det = new OnsetDetector({ minInterval: o.minInterval, riseK: o.riseK, minAbs: o.minAbs });
  const rhythm = new RhythmTracker(flat.length);
  let t0 = -1, prev = 0;
  const starts = new Map<number, number>();
  let lastG = -1;
  for (let s = 0; s + FRAME < samples.length; s += HOP) {
    const frame = samples.subarray(s, s + FRAME);
    const pf = yin(highpassFrame(frame, sr), sr);
    const midi = freqToMidi(pf.f0);
    const pc = midi === null ? null : midiToPc(midi);
    const t = (s + FRAME / 2) / sr;
    if (t0 < 0) t0 = t;
    const rel = t - t0;
    if (det.push({ rms: pf.rms, voiced: pf.voiced }, rel)) rhythm.noteOnset(rel);
    const st = aligner.push(pc, pf.voiced, pf.clarity);
    prev = fuseLocal(rhythm, st.position, st.confidence, st.started, rel, pf.voiced, o, prev);
    const ls = lm.update({ ...st, position: prev });
    const g = ls.verse * LPP + ls.line;
    if (g !== lastG) { if (!starts.has(g)) starts.set(g, rel); lastG = g; }
  }
  const errs: number[] = [];
  for (const [g, ts] of trueStart) { const d = starts.get(g); if (d !== undefined) errs.push(Math.abs(d - ts)); }
  const meanAbs = errs.length ? errs.reduce((a, b) => a + b, 0) / errs.length : NaN;
  return { starts, meanAbs };
}

console.log(`${process.argv[2]} vs ${process.argv[3]} (mean |err| in s; lower is better)`);
for (const [name, o] of CONFIGS) {
  const { meanAbs } = run(o);
  console.log(`  ${name.padEnd(26)} mean|err|=${Number.isFinite(meanAbs) ? meanAbs.toFixed(2) : 'n/a'}`);
}