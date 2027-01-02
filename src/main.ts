// Day 20 — "Vibe karaoking". Sing "Joy to the World" a cappella from memory and
// the words follow you: the current line lights white, the next two show gray.
//
// Pipeline: mic -> YIN pitch + energy onsets -> SongTracker (one globally-fitted
// tempo/position model) -> teleprompter + confidence meter. See src/align/tracker.ts.

import './style.css';
import songJson from './data/joy-to-the-world.json';
import { flatten, type Song } from './song.ts';
import { MicCapture, type AudioFrame } from './audio/capture.ts';
import { MicRecorder, downloadBlob } from './audio/recorder.ts';
import { SongTracker, confidenceColor } from './align/tracker.ts';
import { Teleprompter, type PromptLine } from './ui/teleprompter.ts';
import { DebugOverlay } from './ui/debug.ts';

const app = document.querySelector<HTMLElement>('#app');
if (app === null) throw new Error('Missing #app in index.html');

const song = songJson as Song;
const flat = flatten(song);

// ---- DOM ----
const stage = el('div', 'stage');
const titleBlock = el('div', 'title-block');
const h1 = el('h1', 'title');
h1.textContent = song.title;
const subtitle = el('div', 'subtitle');
subtitle.textContent = `${song.tune ?? ''} · sing along — the words follow you`.trim();
titleBlock.append(h1, subtitle);

const prompterRoot = el('div', 'prompter-root');

const confMeter = el('div', 'conf-meter');
const confFill = el('div', 'conf-fill');
confMeter.appendChild(confFill);
confMeter.hidden = true;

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
stage.append(titleBlock, prompterRoot, confMeter, controls, status);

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

let tracker = new SongTracker(song, flat);
let lastIdx = 0;
let started = false;
let doneShown = false;
let capture: MicCapture | null = null;
let clarityEma = 0;
let t0 = -1;

function globalIdx(verse0: number, line0: number): number {
  return (verseStarts[verse0] ?? 0) + line0;
}

function onFrame(frame: AudioFrame): void {
  const now = performance.now() / 1000;
  if (t0 < 0) t0 = now;
  const rel = now - t0;

  const st = tracker.push(
    { rms: frame.rms, voiced: frame.voiced, pc: frame.pc, clarity: frame.clarity, f0: frame.f0 },
    rel,
  );

  const gIdx = globalIdx(st.verse, st.line);
  if (gIdx !== lastIdx) {
    lastIdx = gIdx;
    prompter.show(gIdx);
    prompter.setDimmed(false);
  }

  // confidence meter: green -> yellow -> red, display-only
  if (st.started) {
    confMeter.hidden = false;
    confFill.style.width = `${Math.round(st.confidence * 100)}%`;
    confFill.style.background = confidenceColor(st.confidence);
  }

  if (frame.voiced) clarityEma = clarityEma * 0.92 + frame.clarity * 0.08;
  debug.update(frame, st, clarityEma);
  recorder.log(performance.now() / 1000, frame.pc, frame.voiced, frame.clarity, st.position, st.verse, st.line, st.confidence);

  // Un-dim the moment singing starts.
  if (st.started && !started) {
    started = true;
    prompter.setDimmed(false);
  }
  if (st.started) {
    status.textContent =
      clarityEma < 0.35
        ? 'mic audio looks noisy — try disabling Bluetooth or using the built-in mic'
        : '';
  } else {
    status.textContent = frame.voiced ? 'finding the key…' : 'listening for your voice…';
  }

  if (st.done && !doneShown) {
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
  tracker = new SongTracker(song, flat);
  t0 = -1;
  lastIdx = 0;
  started = false;
  doneShown = false;
  confMeter.hidden = true;
  doneCard.classList.remove('show');
  doneCard.hidden = true;
  prompter.show(0);
  prompter.setDimmed(true);
  status.textContent = capture === null ? '' : 'listening for your voice…';
}

startBtn.addEventListener('click', () => void start());
doneBtn.addEventListener('click', () => {
  reset();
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

function keyToPc(key: string | null): number {
  if (key === null) return 0;
  const LETTER_PC: Record<string, number> = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
  const s = key.trim();
  const letter = (s[0] ?? 'C').toUpperCase();
  let pc = LETTER_PC[letter] ?? 0;
  if (s.includes('#')) pc += 1;
  if (s.includes('b')) pc -= 1;
  return ((pc % 12) + 12) % 12;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = cls;
  return node;
}
