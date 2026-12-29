#!/usr/bin/env node
// Score the PRODUCTION pipeline (real OnsetDetector defaults + real fusePosition +
// LineMachine) against a human-marked GT file, filtering phantom end-pad marks
// beyond the recording duration.
// Usage: node tools/score-gt.ts <rec.wav> <gt.json> [dipFactor] [minInterval]
import { readFileSync } from 'node:fs';
import { yin, highpassFrame, freqToMidi, midiToPc } from '../src/audio/pitch.ts';
import { OnlineAligner } from '../src/align/aligner.ts';
import { LineMachine } from '../src/align/linemachine.ts';
import { OnsetDetector } from '../src/audio/onset.ts';
import { RhythmTracker, fusePosition } from '../src/align/rhythm.ts';
import { flatten, type Song } from '../src/song.ts';

const LPP = 6;
const song: Song = JSON.parse(readFileSync(new URL('../src/data/joy-to-the-world.json', import.meta.url), 'utf8'));
const flat = flatten(song);
const gt = JSON.parse(readFileSync(process.argv[3], 'utf8'));
const dipOverride = process.argv[4] ? Number(process.argv[4]) : undefined;
const miOverride = process.argv[5] ? Number(process.argv[5]) : undefined;
const FRAME = process.argv[6] ? Number(process.argv[6]) : 1024;
const HOP = process.argv[7] ? Number(process.argv[7]) : 512;

const buf = readFileSync(process.argv[2]);
const sr = buf.readUInt32LE(24);
const dataOff = buf.indexOf(Buffer.from('data'));
const dataLen = buf.readUInt32LE(dataOff + 4);
const samples = new Float32Array(Math.floor(dataLen / 2));
for (let i = 0; i < samples.length; i++) samples[i] = buf.readInt16LE(dataOff + 8 + i * 2) / 32768;
const dur = samples.length / sr;
const marks = new Map<number, number>();
for (const m of gt.marks as { g: number; start: number }[]) if (m.start < dur - 0.3) marks.set(m.g, m.start);

const voicedOverride = process.env.VOICED === '0' ? false : process.env.VOICED === '1' ? true : undefined;
const det = new OnsetDetector({
  ...(dipOverride !== undefined ? { dipFactor: dipOverride } : {}),
  ...(miOverride !== undefined ? { minInterval: miOverride } : {}),
  ...(voicedOverride !== undefined ? { requireVoiced: voicedOverride } : {}),
});
const aligner = new OnlineAligner(flat);
const lm = new LineMachine(song, flat);
const rhythm = new RhythmTracker(flat.length);
let t0 = -1, fusedPos = 0;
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
  fusedPos = fusePosition({ rhythm, pitchPos: st.position, pitchConf: st.confidence, pitchStarted: st.started, t: rel, voiced: pf.voiced, prev: fusedPos });
  const ls = lm.update({ ...st, position: fusedPos, voiced: pf.voiced, t: rel });
  const g = ls.verse * LPP + ls.line;
  if (g !== lastG) { if (!starts.has(g)) starts.set(g, rel); lastG = g; }
}
const errs: number[] = [];
const sortedMarks = [...marks].sort((a, b) => a[1] - b[1]);
console.log(`${process.argv[2].split('/').pop()} (dur ${dur.toFixed(1)}s, ${marks.size} valid marks):`);
for (const [g, ts] of sortedMarks) {
  const d = starts.get(g);
  if (d === undefined) { console.log(`  g${g} true ${ts.toFixed(2)} — UNREACHED`); continue; }
  const e = d - ts; errs.push(Math.abs(e));
  console.log(`  g${g} true ${ts.toFixed(2)} tracker ${d.toFixed(2)} ${e >= 0 ? '+' : ''}${e.toFixed(2)}`);
}
const mean = errs.length ? errs.reduce((a, b) => a + b, 0) / errs.length : NaN;
// coverage-guarded mean: an unreached line counts as an error of at least the
// time from its true start to the end of the recording (the tracker was stuck
// behind for that long), so a config that freezes cannot score a flattery 0.
let penalized = errs.length ? errs.reduce((a, b) => a + b, 0) : 0;
for (const [g, ts] of sortedMarks) if (!starts.has(g)) penalized += Math.max(1, dur - ts);
penalized /= sortedMarks.length;
console.log(`  coverage=${errs.length}/${sortedMarks.length}  mean|err|(matched)=${Number.isFinite(mean) ? mean.toFixed(2) : 'n/a'}s  penalized=${penalized.toFixed(2)}s`);