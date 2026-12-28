#!/usr/bin/env node
// Isolate YIN accuracy and the key-bootstrap estimate on a synthetic singer.

import { readFileSync } from 'node:fs';
import { yin, freqToMidi, midiToPc } from '../src/audio/pitch.ts';
import { flatten, type Song, type FlatSyllable } from '../src/song.ts';

const song: Song = JSON.parse(readFileSync(new URL('../src/data/joy-to-the-world.json', import.meta.url), 'utf8'));
const flat: FlatSyllable[] = flatten(song);
const SR = 16000;

const NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

// 1. YIN on pure-ish tones
console.log('=== YIN sanity (sine + harmonics, 100bpm-ish tones) ===');
for (const [hz, expectPc] of [[146.83, 2], [220, 9], [130.81, 0], [246.94, 11], [329.63, 4]] as [number, number][]) {
  const buf = new Float32Array(1024);
  for (let i = 0; i < 1024; i++) {
    const t = i / SR;
    const ph = 2 * Math.PI * hz * t;
    buf[i] = 0.3 * (Math.sin(ph) + 0.4 * Math.sin(2 * ph) + 0.2 * Math.sin(3 * ph));
  }
  const pf = yin(buf, SR);
  const midi = freqToMidi(pf.f0);
  const pc = midi === null ? -1 : midiToPc(midi);
  console.log(`  f=${hz}Hz expect pc=${expectPc} -> f0=${pf.f0?.toFixed(1)} pc=${pc} voiced=${pf.voiced} clarity=${pf.clarity.toFixed(2)}`);
}

// 2. Synthesize first ~3s of verse 1 in key 0, print detected vs expected pc
console.log('=== frame-by-frame (verse 1, keyOff=0, 100bpm) ===');
const tempo = 100;
const secPerBeat = 60 / tempo;
const keyOff = 0;
const baseHz = 130.81;
const syls = flat.filter((s) => s.verse === 1);
// build a pitch timeline
interface Ev { start: number; end: number; pc: number; text: string; }
const evs: Ev[] = [];
let t = 0;
for (const s of syls) {
  const f = baseHz * Math.pow(2, ((s.pc + keyOff) % 12) / 12);
  const dur = s.beats * secPerBeat;
  evs.push({ start: t, end: t + dur, pc: (s.pc + keyOff) % 12, text: s.text });
  t += dur;
}
const totalSec = Math.min(t, 4);
const audio = new Float32Array(Math.ceil(totalSec * SR));
{
  let ei = 0;
  for (let i = 0; i < audio.length; i++) {
    const sec = i / SR;
    while (ei + 1 < evs.length && sec >= evs[ei + 1]!.start) ei++;
    const ev = evs[ei]!;
    if (sec >= ev.end) { audio[i] = 0; continue; }
    const f = baseHz * Math.pow(2, (ev.pc % 12) / 12);
    const tt = sec - ev.start;
    const beta = (0.02 * f) / 5.5;
    const ph = 2 * Math.PI * f * tt + beta * Math.sin(2 * Math.PI * 5.5 * tt);
    const env = Math.min(1, tt / 0.015) * Math.min(1, (ev.end - sec) / 0.015);
    audio[i] = 0.3 * (Math.sin(ph) + 0.4 * Math.sin(2 * ph) + 0.2 * Math.sin(3 * ph)) * Math.max(0, env);
  }
}

const FRAME = 1024, HOP = 512;
let printed = 0;
const bootPcs: number[] = [];
for (let start = 0; start + FRAME < audio.length && printed < 40; start += HOP) {
  const frame = audio.subarray(start, start + FRAME);
  const pf = yin(frame, SR);
  const midi = freqToMidi(pf.f0);
  const pc = midi === null ? -1 : midiToPc(midi);
  const sec = (start + FRAME / 2) / SR;
  let ei = 0;
  while (ei + 1 < evs.length && sec >= evs[ei + 1]!.start) ei++;
  const ev = evs[ei]!;
  if (pf.voiced && bootPcs.length < 20) bootPcs.push(pc);
  if (printed < 40) {
    console.log(`  t=${sec.toFixed(2)}s f0=${pf.f0?.toFixed(0)} det=${NAMES[pc] ?? '?'}(${pc}) exp=${NAMES[ev.pc]}(${ev.pc}) "${ev.text}" voiced=${pf.voiced}`);
    printed++;
  }
}

// 3. Key bootstrap costs over the collected boot frames
console.log('=== key bootstrap (first 20 voiced pcs) ===');
console.log('  boot pcs:', bootPcs.map((p) => NAMES[p]).join(' '));
// replicate estimateKey cost
function pcDist(a: number, b: number): number { const d = Math.abs(a - b) % 12; return Math.min(d, 12 - d); }
function dtwCost(pcs: number[], off: number, w: number): number {
  const k = pcs.length;
  let prevRow = new Float64Array(w), curRow = new Float64Array(w);
  const cost = (i: number, j: number) => pcDist((syls[i]!.pc + off) % 12, pcs[j]!);
  for (let i = 0; i < w; i++) prevRow[i] = i === 0 ? 0 : Infinity;
  for (let j = 0; j < k; j++) {
    curRow[0] = cost(0, j) + prevRow[0]!;
    for (let i = 1; i < w; i++) curRow[i] = cost(i, j) + Math.min(prevRow[i - 1]!, prevRow[i]!, curRow[i - 1]! + 2);
    const sw = prevRow; prevRow = curRow; curRow = sw;
  }
  let m = Infinity; for (let i = 0; i < w; i++) m = Math.min(m, prevRow[i]!);
  return m / k;
}
const w = Math.min(syls.length, bootPcs.length + 8);
for (let off = 0; off < 12; off++) {
  console.log(`  off=${off} (${NAMES[(0 + off) % 12]}-shifted) cost=${dtwCost(bootPcs, off, w).toFixed(3)}`);
}