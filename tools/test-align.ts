#!/usr/bin/env node
// Synthetic-singer test for the Day-20 pipeline.
//
// There is no headless singer, so we synthesize one: the template melody rendered
// as a harmonic tone (fundamental + 2nd/3rd harmonics + vibrato) in a chosen key,
// tempo, with optional noise / pauses / octave drops. We run it through the real
// YIN -> OnlineAligner -> LineMachine chain and check the highlighted line follows
// the song.
//
// Usage: node tools/test-align.ts [verses] [keyOff] [tempo] [noise] [pause] [octave]
//   verses  number of verses to sing (default 1)
//   keyOff  semitones above the printed key, 0-11 (default 0)
//   tempo   beats per minute (default 100)
//   noise   0..0.5 additive noise amplitude (default 0)
//   pause   insert a 1.2s silence after every Nth line, 0=off (default 0)
//   octave  sing the fundamental an octave down (default 0)

import { readFileSync } from 'node:fs';
import { yin, freqToMidi, midiToPc } from '../src/audio/pitch.ts';
import { OnlineAligner } from '../src/align/aligner.ts';
import { LineMachine } from '../src/align/linemachine.ts';
import { flatten, type Song, type FlatSyllable } from '../src/song.ts';

const song: Song = JSON.parse(
  readFileSync(new URL('../src/data/joy-to-the-world.json', import.meta.url), 'utf8'),
);
const flat: FlatSyllable[] = flatten(song);

const argv = process.argv.slice(2).map(Number);
const nVerses = argv[0] || 1;
const keyOff = argv[1] ?? 0;
const tempo = argv[2] || 100;
const noise = argv[3] || 0;
const pauseEvery = argv[4] || 0;
const octave = argv[5] || 0;

const SR = 16000;
const FRAME = 1024;
const HOP = 512;

interface SylTime { start: number; end: number; verse: number; line: number; }

function synthesize(syllables: FlatSyllable[]): { audio: Float32Array; timeline: SylTime[] } {
  const secPerBeat = 60 / tempo;
  const baseHz = 130.81 * Math.pow(2, -octave); // C3, optionally an octave down
  const timeline: SylTime[] = [];
  // Build segments + a gap-aware timeline in one pass so audio times and
  // expected-line times agree exactly.
  const segments: { startSec: number; f: number; dur: number; verse: number; line: number }[] = [];
  let t = 0;
  for (let si = 0; si < syllables.length; si++) {
    const s = syllables[si]!;
    const f = baseHz * Math.pow(2, ((s.pc + keyOff) % 12) / 12);
    const dur = s.beats * secPerBeat;
    segments.push({ startSec: t, f, dur, verse: s.verse - 1, line: s.line });
    timeline.push({ start: t, end: t + dur, verse: s.verse - 1, line: s.line });
    t += dur;
    if (pauseEvery > 0 && (si + 1) % pauseEvery === 0) {
      // silence gap, attributed to the line just finished
      timeline.push({ start: t, end: t + 1.2, verse: s.verse - 1, line: s.line });
      t += 1.2;
    }
  }
  const totalSec = t + 1.5;
  const audio = new Float32Array(Math.ceil(totalSec * SR));
  for (const seg of segments) {
    const startSample = Math.floor(seg.startSec * SR);
    const nSamples = Math.floor(seg.dur * SR);
    for (let i = 0; i < nSamples; i++) {
      const idx = startSample + i;
      if (idx >= audio.length) break;
      const tt = i / SR;
      // Proper vibrato: a phase offset, NOT a multiplied frequency (multiplying
      // chirps — the deviation would grow with tt). beta gives ~±2% freq swing.
      const beta = (0.02 * seg.f) / 5.5;
      const phase = 2 * Math.PI * seg.f * tt + beta * Math.sin(2 * Math.PI * 5.5 * tt);
      let s = Math.sin(phase) + 0.4 * Math.sin(2 * phase) + 0.2 * Math.sin(3 * phase);
      const env = Math.min(1, tt / 0.015) * Math.min(1, (seg.dur - tt) / 0.015);
      audio[idx] += 0.3 * s * Math.max(0, env);
    }
  }
  if (noise > 0) {
    for (let i = 0; i < audio.length; i++) audio[i] += (Math.random() * 2 - 1) * noise;
  }
  return { audio, timeline };
}

function expectedLineAt(timeline: SylTime[], sec: number): { verse: number; line: number } | null {
  for (const s of timeline) {
    if (sec >= s.start && sec < s.end) return { verse: s.verse, line: s.line };
  }
  return null;
}

// ---- run ----
const singSyllables = flat.filter((s) => s.verse <= nVerses);
const { audio, timeline } = synthesize(singSyllables);

const aligner = new OnlineAligner(singSyllables);
const lm = new LineMachine(song, singSyllables);

interface FrameResult { sec: number; verse: number; line: number; raw: number; conf: number; voiced: boolean; }
const results: FrameResult[] = [];
let lastState = null;
let voicedCount = 0;

for (let start = 0; start + FRAME < audio.length; start += HOP) {
  const frame = audio.subarray(start, start + FRAME);
  const pf = yin(frame, SR);
  const midi = freqToMidi(pf.f0);
  const pc = midi === null ? null : midiToPc(midi);
  const st = aligner.push(pc, pf.voiced, pf.clarity);
  lastState = st;
  if (pf.voiced) voicedCount++;
  const ls = lm.update(st);
  results.push({ sec: (start + FRAME / 2) / SR, verse: ls.verse, line: ls.line, raw: ls.rawPosition, conf: st.confidence, voiced: pf.voiced });
}

// ---- analysis ----
// Observed sequence of (verse,line) whenever the highlight changes.
const observed: { verse: number; line: number }[] = [];
let lastKey = '';
for (const r of results) {
  const k = `${r.verse}:${r.line}`;
  if (k !== lastKey) { observed.push({ verse: r.verse, line: r.line }); lastKey = k; }
}

// Expected sequence of (verse,line) in order.
const expected: { verse: number; line: number }[] = [];
{
  let lastKey = '';
  for (const s of timeline) {
    const k = `${s.verse}:${s.line}`;
    if (k !== lastKey) { expected.push({ verse: s.verse, line: s.line }); lastKey = k; }
  }
}

// Accuracy: fraction of singing frames where the highlight matches the expected line.
let matchFrames = 0, singFrames = 0;
for (const r of results) {
  const exp = expectedLineAt(timeline, r.sec);
  if (!exp) continue; // pause / tail
  singFrames++;
  if (exp.verse === r.verse && exp.line === r.line) matchFrames++;
}

// Did we visit every expected line in order?
const observedIdx = new Set(observed.map((o) => `${o.verse}:${o.line}`));
const missing = expected.filter((e) => !observedIdx.has(`${e.verse}:${e.line}`));

console.log(`config: verses=${nVerses} keyOff=${keyOff} tempo=${tempo} noise=${noise} pauseEvery=${pauseEvery} octave=${octave}`);
console.log(`audio: ${audio.length} samples (${(audio.length / SR).toFixed(1)}s), frames=${results.length}`);
console.log(`voiced: ${((voicedCount / results.length) * 100).toFixed(0)}%  keyOffset estimated: ${lastState?.keyOffset} (true ${keyOff})  started: ${lastState?.started}`);
console.log(`raw position trajectory (every 25th frame): ${results.filter((_, i) => i % 25 === 0).map((r) => r.raw).join(',')}`);
console.log(`line accuracy: ${singFrames ? ((matchFrames / singFrames) * 100).toFixed(1) : '0'}% (${matchFrames}/${singFrames})`);
console.log(`expected lines visited: ${expected.length}, missing: ${missing.length ? missing.map((m) => `v${m.verse}L${m.line + 1}`).join(',') : 'none'}`);
console.log('observed highlight sequence:');
console.log('  ' + observed.map((o) => `v${o.verse}L${o.line + 1}`).join(' -> '));
if (missing.length) console.log('  MISSING: ' + missing.map((m) => `v${m.verse}L${m.line + 1}`).join(', '));

const pass = singFrames > 0 && (matchFrames / singFrames) > 0.8 && missing.length === 0;
console.log(pass ? 'PASS' : 'FAIL');
process.exit(pass ? 0 : 1);