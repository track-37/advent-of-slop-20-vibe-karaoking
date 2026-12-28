#!/usr/bin/env node
// Run the real pipeline offline against a recorded WAV (the user's actual singing)
// and log the aligner trajectory so we can see where it diverges from the song.
//
// Usage: node tools/analyze-real.ts <wav> [hopMs]

import { readFileSync } from 'node:fs';
import { yin, highpassFrame, freqToMidi, midiToPc } from '../src/audio/pitch.ts';
import { OnlineAligner } from '../src/align/aligner.ts';
import { LineMachine } from '../src/align/linemachine.ts';
import { flatten, type Song, type FlatSyllable } from '../src/song.ts';

const song: Song = JSON.parse(readFileSync(new URL('../src/data/joy-to-the-world.json', import.meta.url), 'utf8'));
const flat: FlatSyllable[] = flatten(song);

const wavPath = process.argv[2] ?? '/tmp/opencode/day20/real/sing.wav';
const hopMs = Number(process.argv[3] ?? 20);

const buf = readFileSync(wavPath);
// parse WAV header (assume PCM 16-bit mono)
const numCh = buf.readUInt16LE(22);
const sampleRate = buf.readUInt32LE(24);
const bitsPerSample = buf.readUInt16LE(34);
if (bitsPerSample !== 16) throw new Error('expected 16-bit WAV');
// find data chunk
let off = 12;
let dataOff = -1;
let dataLen = 0;
while (off + 8 <= buf.length) {
  const id = buf.toString('ascii', off, off + 4);
  const sz = buf.readUInt32LE(off + 4);
  if (id === 'data') { dataOff = off + 8; dataLen = sz; break; }
  off += 8 + sz;
}
if (dataOff < 0) throw new Error('no data chunk');
const samples = new Int16Array(buf.buffer, buf.byteOffset + dataOff, Math.floor(dataLen / 2));
const audio = new Float32Array(samples.length);
for (let i = 0; i < samples.length; i++) audio[i] = (samples[i] as number) / 32768;

console.log(`wav: ${audio.length} samples @ ${sampleRate}Hz (${(audio.length / sampleRate).toFixed(1)}s), ch=${numCh}`);

const FRAME = 2048;
const HOP = Math.round((hopMs / 1000) * sampleRate);
const aligner = new OnlineAligner(flat);
const lm = new LineMachine(song, flat);

const NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
let lastLog = -1;
const rows: string[] = [];
for (let start = 0; start + FRAME < audio.length; start += HOP) {
  const frame = audio.subarray(start, start + FRAME);
  const pf = yin(highpassFrame(frame, sampleRate), sampleRate);
  const midi = freqToMidi(pf.f0);
  const pc = midi === null ? null : midiToPc(midi);
  const st = aligner.push(pc, pf.voiced, pf.clarity);
  const ls = lm.update(st);
  const t = (start + FRAME / 2) / sampleRate;
  if (t - lastLog >= 0.5) {
    lastLog = t;
    rows.push(
      `t=${t.toFixed(1).padStart(5)}s ${pf.voiced ? NAMES[pc ?? 0] ?? '?' : '--'} ` +
      `pos=${String(st.position).padStart(3)} v${ls.verse + 1}L${ls.line + 1} ` +
      `conf=${st.confidence.toFixed(2)} key+${st.keyOffset}`,
    );
  }
}
console.log(rows.join('\n'));