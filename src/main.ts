// Day 20 — "Vibe karaoking". Sing "Joy to the World" a cappella from memory and
// the words follow you: the current line lights white, the next two show gray.
//
// Pipeline: mic -> YIN pitch -> online DTW against the Antioch template ->
// line state machine (hysteresis) -> teleprompter. See research/day20-*.md.

import './style.css';
import songJson from './data/joy-to-the-world.json';
import { flatten, keyToPc, type Song, type FlatSyllable } from './song.ts';
import { MicCapture, type AudioFrame } from './audio/capture.ts';
import { MicRecorder, downloadBlob } from './audio/recorder.ts';
import { OnsetDetector } from './audio/onset.ts';
import { OnlineAligner } from './align/aligner.ts';
import { RhythmTracker, fusePosition } from './align/rhythm.ts';
import { LineMachine } from './align/linemachine.ts';
import { Teleprompter, type PromptLine } from './ui/teleprompter.ts';
import { DebugOverlay } from './ui/debug.ts';

const app = document.querySelector<HTMLElement>('#app');
if (app === null) throw new Error('Missing #app in index.html');

const song = songJson as Song;
const flat: FlatSyllable[] = flatten(song);

// ---- DOM ----
const stage = el('div', 'stage');
const titleBlock = el('div', 'title-block');
const h1 = el('h1', 'title');
h1.textContent = song.title;
const subtitle = el('div', 'subtitle');
subtitle.textContent = `${song.tune ?? ''} · sing along — the words follow you`.trim();
titleBlock.append(h1, subtitle);

const prompterRoot = el('div', 'prompter-root');
const controls = el('div', 'controls');
const startBtn = el('button', 'btn start');
startBtn.textContent = 'Start singing';
const debugBtn = el('button', 'btn ghost debug-toggle');
debugBtn.textContent = 'debug';
const againBtn = el('button', 'btn ghost');
againBtn.textContent = 'sing again';
againBtn.hidden = true;
const exportBtn = el('button', 'btn ghost');
exportBtn.textContent = 'export mic log';
controls.append(startBtn, againBtn, debugBtn, exportBtn);

const status = el('div', 'status');
status.textContent = '';
stage.append(titleBlock, prompterRoot, controls, status);

const doneCard = el('div', 'done-card');
doneCard.hidden = true;
const doneInner = el('div', 'done-inner');
const doneTitle = el('div', 'done-title');
doneTitle.textContent = 'Amen.';
const doneSub = el('div', 'done-sub');
doneSub.textContent = `You sang all ${song.verses.length} verses of ${song.title}.`;
const doneBtn = el('button', 'btn');
doneBtn.textContent = 'Sing it again';
doneInner.append(doneTitle, doneSub, doneBtn);
doneCard.appendChild(doneInner);

const debugRoot = el('div', 'debug-root');
app.append(stage, doneCard, debugRoot);

// ---- components ----
const allLines: PromptLine[] = [];
const verseStarts: number[] = [];
song.verses.forEach((v, vi) => {
  verseStarts[vi] = allLines.length;
  v.lines.forEach((l, li) => {
    allLines.push({ verse: v.number, line: li, text: l.text });
  });
});

const prompter = new Teleprompter(prompterRoot, allLines);
prompter.setVerseStarts(verseStarts);
prompter.show(0);
prompter.setDimmed(true);

const debug = new DebugOverlay(debugRoot, flat.length, keyToPc(song.key));
const recorder = new MicRecorder();

let aligner = new OnlineAligner(flat);
let lm = new LineMachine(song, flat);
let onsetDet = new OnsetDetector({});
let rhythm = new RhythmTracker(flat.length);
let lastIdx = 0;
let started = false;
let doneShown = false;
let capture: MicCapture | null = null;
let clarityEma = 0;
let t0 = -1;
let fusedPos = 0;

function globalIdx(verse0: number, line0: number): number {
  return (verseStarts[verse0] ?? 0) + line0;
}

function onFrame(frame: AudioFrame): void {
  const now = performance.now() / 1000;
  if (t0 < 0) t0 = now;
  const rel = now - t0;

  // Rhythm: each syllable onset advances the onset-driven cursor.
  if (onsetDet.push({ rms: frame.rms, voiced: frame.voiced }, rel)) rhythm.noteOnset(rel);

  const st = aligner.push(frame.pc, frame.voiced, frame.clarity);
  // Fuse onset pacing with the pitch track; monotonic so the highlight never
  // moves backwards.
  const fused = (fusedPos = fusePosition({
    rhythm,
    pitchPos: st.position,
    pitchConf: st.confidence,
    pitchStarted: st.started,
    t: rel,
    voiced: frame.voiced,
    prev: fusedPos,
  }));
  // "Amen" must be tied to the DISPLAYED highlight reaching the end, NOT the
  // aligner's internal best. All four verses share one melody, so the DTW's pitch
  // classes repeat every verse and the monotonic tracker can run ahead to the
  // final syllable while the singer is still on verse 2 -- the reported false
  // "Amen" one line into verse 2. The fused position is what the user sees (and
  // is bounded by the onset cursor), so require IT to reach the last syllable.
  const done = fused >= flat.length - 1;
  const ls = lm.update({ ...st, position: fused, done });
  const gIdx = globalIdx(ls.verse, ls.line);
  if (gIdx !== lastIdx) {
    lastIdx = gIdx;
    prompter.show(gIdx);
    prompter.setDimmed(false);
  }
  if (frame.voiced) clarityEma = clarityEma * 0.92 + frame.clarity * 0.08;
  debug.update(frame, st, aligner.tempoFramesPerBeat, clarityEma);
  recorder.log(performance.now() / 1000, frame.pc, frame.voiced, frame.clarity, fused, ls.verse, ls.line, st.confidence);

  // Un-dim the moment singing starts -- the first syllable onset -- NOT only once
  // the key bootstrap locks. The bootstrap needs 20-32 voiced frames, which on a
  // phone with a sagging frame rate is several seconds; by the time it locks the
  // singer is already on line 2, so line 1 never showed bright (the reported
  // "first line doesn't highlight until I'm at the second"). The onset cursor
  // (rhythm) starts on the first attack, well before the key is known.
  if ((rhythm.hasStarted || st.started) && !started) {
    started = true;
    prompter.setDimmed(false);
  }
  if (st.started) {
    // A persistently low mic clarity means the input itself is degraded (a
    // Bluetooth hands-free profile, a noisy room, heavy OS processing) — surface
    // it instead of silently tracking garbage.
    status.textContent =
      clarityEma < 0.35
        ? 'mic audio looks noisy — try disabling Bluetooth or using the built-in mic'
        : '';
  } else {
    status.textContent = frame.voiced ? 'finding the key…' : 'listening for your voice…';
  }

  if (ls.done && !doneShown) {
    doneShown = true;
    doneCard.hidden = false;
    doneCard.classList.add('show');
  }
}

async function start(): Promise<void> {
  startBtn.disabled = true;
  startBtn.textContent = 'asking for the mic…';
  status.textContent = '';
  capture = new MicCapture({ onFrame, onSamples: (s, sr) => recorder.record(s, sr) });
  try {
    await capture.start();
    startBtn.hidden = true;
    againBtn.hidden = false;
    status.textContent = 'listening for your voice…';
  } catch {
    startBtn.disabled = false;
    startBtn.textContent = 'Start singing';
    status.textContent = 'Microphone unavailable — check the browser permission and reload.';
  }
}

function reset(): void {
  aligner = new OnlineAligner(flat);
  lm = new LineMachine(song, flat);
  onsetDet = new OnsetDetector({});
  rhythm = new RhythmTracker(flat.length);
  t0 = -1;
  fusedPos = 0;
  lastIdx = 0;
  started = false;
  doneShown = false;
  doneCard.classList.remove('show');
  doneCard.hidden = true;
  prompter.show(0);
  prompter.setDimmed(true);
  status.textContent = capture === null ? '' : 'listening for your voice…';
}

startBtn.addEventListener('click', () => void start());
doneBtn.addEventListener('click', () => {
  reset();
  // keep the mic live; if it was stopped, restart it
  if (capture === null) void start();
});
againBtn.addEventListener('click', () => reset());
debugBtn.addEventListener('click', () => debug.toggle());
exportBtn.addEventListener('click', () => {
  if (!recorder.hasAudio) {
    status.textContent = 'nothing recorded yet — start singing first';
    return;
  }
  downloadBlob('day20-debug.json', recorder.exportBlob(song.id));
  status.textContent = 'saved day20-debug.json — send it over';
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'd' || e.key === 'D') debug.toggle();
});

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = cls;
  return node;
}