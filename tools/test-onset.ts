#!/usr/bin/env node
// Offline check of the onset detector on real recordings: prints onset times and
// count, and the implied syllable pace, so we can see whether onsets segment
// syllables sensibly before wiring them into the tracker.
import { readFileSync } from 'node:fs';
import { yin, highpassFrame } from '../src/audio/pitch.ts';
import { OnsetDetector } from '../src/audio/onset.ts';

const path = process.argv[2];
const buf = readFileSync(path);
const sr = buf.readUInt32LE(24);
const dataOff = buf.indexOf(Buffer.from('data'));
const dataLen = buf.readUInt32LE(dataOff + 4);
const samples = new Float32Array(Math.floor(dataLen / 2));
for (let i = 0; i < samples.length; i++) samples[i] = buf.readInt16LE(dataOff + 8 + i * 2) / 32768;

const FRAME = 1024, HOP = 512;
const det = new OnsetDetector({});
const onsets: number[] = [];
for (let s = 0; s + FRAME < samples.length; s += HOP) {
  const frame = samples.subarray(s, s + FRAME);
  const pf = yin(highpassFrame(frame, sr), sr);
  const t = (s + FRAME / 2) / sr;
  if (det.push({ rms: pf.rms, voiced: pf.voiced }, t)) onsets.push(t);
}
console.log(`${path}: ${onsets.length} onsets over ${(samples.length / sr).toFixed(1)}s`);
console.log('onset times:', onsets.map((t) => t.toFixed(2)).join(' '));
if (onsets.length > 1) {
  const gaps = onsets.slice(1).map((t, i) => t - onsets[i]);
  const mean = gaps.reduce((a, b) => a + b, 0) / gaps.length;
  console.log(`mean onset gap: ${mean.toFixed(2)}s (=> ~${(1 / mean).toFixed(1)} syllables/s)`);
}