#!/usr/bin/env node
// Diagnostic: run the tracker over a recording and log pointer/tempo/position,
// then dump every accepted attack and the template's expected times.
import { readFileSync } from 'node:fs';
import { yin, highpassFrame, freqToMidi, midiToPc } from '../src/audio/pitch.ts';
import { SongTracker } from '../src/align/tracker.ts';
import { flatten, type Song } from '../src/song.ts';

const song: Song = JSON.parse(readFileSync(new URL('../src/data/joy-to-the-world.json', import.meta.url), 'utf8'));
const flat = flatten(song);
const buf = readFileSync(process.argv[2]);
const sr = buf.readUInt32LE(24);
const dataOff = buf.indexOf(Buffer.from('data'));
const dataLen = buf.readUInt32LE(dataOff + 4);
const samples = new Float32Array(Math.floor(dataLen / 2));
for (let i = 0; i < samples.length; i++) samples[i] = buf.readInt16LE(dataOff + 8 + i * 2) / 32768;

const FRAME = 1024, HOP = 512;
const tracker = new SongTracker(song, flat);
let lastLog = -1;
const dumpSignals = process.argv.includes('--signals');
for (let s = 0; s + FRAME < samples.length; s += HOP) {
  const frame = samples.subarray(s, s + FRAME);
  const pf = yin(highpassFrame(frame, sr), sr);
  const midi = freqToMidi(pf.f0);
  const pc = midi === null ? null : midiToPc(midi);
  const t = (s + FRAME / 2) / sr;
  const st = tracker.push({ rms: pf.rms, voiced: pf.voiced, pc, clarity: pf.clarity, f0: pf.f0 }, t);
  if (dumpSignals && t < 6) {
    console.log(`t=${t.toFixed(2)} rms=${pf.rms.toFixed(3)} voiced=${pf.voiced ? 'Y' : 'n'} pc=${pc ?? '-'} strength=${tracker.signalStrength.toFixed(4)} thr=${tracker.signalThr.toFixed(4)} onset=${tracker.signalOnset ? 'Y' : 'n'}`);
  }
  if (t - lastLog >= 5) {
    lastLog = t;
    console.log(`t=${t.toFixed(1)} pos=${st.position} line=v${st.verse}l${st.line} tempo=${st.tempo.toFixed(2)} singFrac=${tracker.debugSingFrac.toFixed(2)} conf=${st.confidence.toFixed(2)} key=${st.keyOffset} ev=${tracker.eventCount}`);
  }
}
const final = tracker.push({ rms: 0, voiced: false, pc: null, clarity: 0, f0: null }, samples.length / sr);
console.log(`final pos=${final.position} line=v${final.verse}l${final.line} tempo=${final.tempo.toFixed(2)} done=${final.done}`);

// Dump every accepted attack next to the template's expected time for that syllable.
console.log(`\n--- ${tracker.events.length} accepted attacks ---`);
for (const e of tracker.events) {
  const exp = e.syl >= 0 ? `${e.syl}` : '??';
  console.log(`t=${e.t.toFixed(2)} dip=${e.dip.toFixed(2)} pc=${e.pc ?? '-'} syl=${exp} breath=${e.breath ? 1 : 0} sil=${e.sil.toFixed(2)}`);
}
