#!/usr/bin/env node
// Render the synthetic singer to a WAV so a headless browser can be fed it as a
// fake microphone (--use-file-for-fake-audio-capture). Same synthesis as
// test-align.ts: the template melody as a harmonic tone with vibrato.
//
// Usage: node tools/make-test-wav.ts <out.wav> [verses] [keyOff] [tempo]

import { readFileSync, writeFileSync } from 'node:fs';
import { flatten, type Song, type FlatSyllable } from '../src/song.ts';

const song: Song = JSON.parse(readFileSync(new URL('../src/data/joy-to-the-world.json', import.meta.url), 'utf8'));
const flat: FlatSyllable[] = flatten(song);

const out = process.argv[2] ?? '/tmp/opencode/day20/sing.wav';
const nVerses = Number(process.argv[3] ?? 1);
const keyOff = Number(process.argv[4] ?? 0);
const tempo = Number(process.argv[5] ?? 110);

const SR = 48000;
const secPerBeat = 60 / tempo;
const baseHz = 130.81; // C3

const syllables = flat.filter((s) => s.verse <= nVerses);
const totalBeats = syllables.reduce((a, s) => a + s.beats, 0);
const totalSec = totalBeats * secPerBeat + 1.5;
const samples = new Float32Array(Math.ceil(totalSec * SR));

let t = 0;
for (const s of syllables) {
  const f = baseHz * Math.pow(2, ((s.pc + keyOff) % 12) / 12);
  const dur = s.beats * secPerBeat;
  const start = Math.floor(t * SR);
  const n = Math.floor(dur * SR);
  const beta = (0.02 * f) / 5.5;
  for (let i = 0; i < n; i++) {
    const idx = start + i;
    if (idx >= samples.length) break;
    const tt = i / SR;
    const phase = 2 * Math.PI * f * tt + beta * Math.sin(2 * Math.PI * 5.5 * tt);
    let v = Math.sin(phase) + 0.4 * Math.sin(2 * phase) + 0.2 * Math.sin(3 * phase);
    const env = Math.min(1, tt / 0.015) * Math.min(1, (dur - tt) / 0.015);
    samples[idx] += 0.32 * v * Math.max(0, env);
  }
  t += dur;
}

// 16-bit PCM mono WAV
const bytes = Buffer.alloc(44 + samples.length * 2);
bytes.write('RIFF', 0);
bytes.writeUInt32LE(36 + samples.length * 2, 4);
bytes.write('WAVE', 8);
bytes.write('fmt ', 12);
bytes.writeUInt32LE(16, 16);
bytes.writeUInt16LE(1, 20); // PCM
bytes.writeUInt16LE(1, 22); // mono
bytes.writeUInt32LE(SR, 24);
bytes.writeUInt32LE(SR * 2, 28);
bytes.writeUInt16LE(2, 32);
bytes.writeUInt16LE(16, 34);
bytes.write('data', 36);
bytes.writeUInt32LE(samples.length * 2, 40);
for (let i = 0; i < samples.length; i++) {
  const v = Math.max(-1, Math.min(1, samples[i] as number));
  bytes.writeInt16LE(Math.round(v * 32767), 44 + i * 2);
}
writeFileSync(out, bytes);
console.log(`wrote ${out}: ${totalSec.toFixed(1)}s, ${nVerses} verse(s), key+${keyOff}, ${tempo}bpm`);