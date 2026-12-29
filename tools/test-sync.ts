#!/usr/bin/env node
// Score the tempo-locked SyncTracker against human-marked ground truth.
// Usage: node tools/test-sync.ts <rec.wav> <gt.json>
import { readFileSync } from 'node:fs';
import { yin, highpassFrame, freqToMidi, midiToPc } from '../src/audio/pitch.ts';
import { LineMachine } from '../src/align/linemachine.ts';
import { SyncTracker } from '../src/align/sync.ts';
import { flatten, type Song, type FlatSyllable } from '../src/song.ts';

const LPP = 6;
const song: Song = JSON.parse(readFileSync(new URL('../src/data/joy-to-the-world.json', import.meta.url), 'utf8'));
const flat: FlatSyllable[] = flatten(song);
const gt = JSON.parse(readFileSync(process.argv[3], 'utf8'));
const marks = (gt.marks as { g: number; start: number }[]).filter((m) => m.start < gt.duration - 0.3);

const buf = readFileSync(process.argv[2]);
const sr = buf.readUInt32LE(24);
const dataOff = buf.indexOf(Buffer.from('data'));
const dataLen = buf.readUInt32LE(dataOff + 4);
const samples = new Float32Array(Math.floor(dataLen / 2));
for (let i = 0; i < samples.length; i++) samples[i] = buf.readInt16LE(dataOff + 8 + i * 2) / 32768;
const FRAME = 1024, HOP = 512;

const sync = new SyncTracker(flat);
const lm = new LineMachine(song, flat);
let t0 = -1;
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
  const st = sync.push({ rms: pf.rms, voiced: pf.voiced, clarity: pf.clarity, pc }, rel);
  const ls = lm.update({ position: st.pos, keyOffset: 0, keyLocked: true, started: true, confidence: st.confidence, done: false });
  const g = ls.verse * LPP + ls.line;
  if (g !== lastG) { if (!starts.has(g)) starts.set(g, rel); lastG = g; }
}
const errs: number[] = [];
for (const m of marks) { const d = starts.get(m.g); if (d !== undefined) errs.push(Math.abs(d - m.start)); }
const mean = errs.length ? errs.reduce((a, b) => a + b, 0) / errs.length : NaN;
console.log(`${process.argv[2].split('/').pop()}: mean|err|=${Number.isFinite(mean) ? mean.toFixed(2) : 'n/a'}s over ${errs.length} lines; secPerBeat=${sync.push ? '' : ''}`);
for (const m of marks) { const d = starts.get(m.g); console.log(`  g${m.g}: true ${m.start.toFixed(2)} tracker ${d !== undefined ? d.toFixed(2) : '—'} ${d !== undefined ? (d - m.start >= 0 ? '+' : '') + (d - m.start).toFixed(2) : ''}`); }