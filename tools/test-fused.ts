#!/usr/bin/env node
// Offline run of the FUSED tracker (onset rhythm + pitch DTW) on a WAV, printing
// the highlighted-line trajectory, to compare against the pitch-only behaviour.
import { readFileSync } from 'node:fs';
import { yin, highpassFrame, freqToMidi, midiToPc } from '../src/audio/pitch.ts';
import { OnlineAligner } from '../src/align/aligner.ts';
import { LineMachine } from '../src/align/linemachine.ts';
import { OnsetDetector } from '../src/audio/onset.ts';
import { RhythmTracker, fusePosition } from '../src/align/rhythm.ts';
import { flatten, type Song, type FlatSyllable } from '../src/song.ts';

const song: Song = JSON.parse(readFileSync(new URL('../src/data/joy-to-the-world.json', import.meta.url), 'utf8'));
const flat: FlatSyllable[] = flatten(song);

const path = process.argv[2];
const buf = readFileSync(path);
const sr = buf.readUInt32LE(24);
const dataOff = buf.indexOf(Buffer.from('data'));
const dataLen = buf.readUInt32LE(dataOff + 4);
const samples = new Float32Array(Math.floor(dataLen / 2));
for (let i = 0; i < samples.length; i++) samples[i] = buf.readInt16LE(dataOff + 8 + i * 2) / 32768;

const FRAME = 1024, HOP = 512;
const aligner = new OnlineAligner(flat);
const lm = new LineMachine(song, flat);
const det = new OnsetDetector({});
const rhythm = new RhythmTracker(flat.length);

let t0 = -1;
let fusedPos = 0;
const traj: string[] = [];
let lastKey = '';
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
  const ls = lm.update({ ...st, position: fusedPos });
  const k = `v${ls.verse + 1}L${ls.line + 1}`;
  if (k !== lastKey) { traj.push(`${rel.toFixed(1)}:${k}`); lastKey = k; }
}
console.log(`${path}`);
console.log('  onsets:', rhythm.position + 1, ' fused line trajectory:');
console.log('  ' + traj.join(' -> '));