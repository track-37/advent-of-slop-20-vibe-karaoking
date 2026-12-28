// Debug overlay: the live pitch contour, the aligner's raw position in the
// song, confidence, the estimated key offset and the running tempo. Toggled by
// a button or the "d" key. This is what makes the "model" visible — you can see
// why a line advanced.

import type { AudioFrame } from '../audio/capture.ts';
import type { AlignState } from '../align/aligner.ts';

const CONTOUR_LEN = 320;
const F_MIN = 80;
const F_MAX = 1000;
const KEY_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

export class DebugOverlay {
  private root: HTMLElement;
  private canvas: HTMLCanvasElement;
  private ctx2d: CanvasRenderingContext2D;
  private statsEl: HTMLElement;
  private markerEl: HTMLElement;
  private contour: (number | null)[] = [];
  private totalSyllables: number;
  private songKeyPc: number;
  private visible = false;

  constructor(root: HTMLElement, totalSyllables: number, songKeyPc = 0) {
    this.totalSyllables = totalSyllables;
    this.songKeyPc = songKeyPc;
    this.root = root;
    root.classList.add('debug');
    root.hidden = true;

    const head = document.createElement('div');
    head.className = 'debug-head';
    head.textContent = 'debug — pitch contour · aligner position';

    this.canvas = document.createElement('canvas');
    this.canvas.width = 320;
    this.canvas.height = 90;
    this.canvas.className = 'debug-canvas';
    const c = this.canvas.getContext('2d');
    if (c === null) throw new Error('no 2d context');
    this.ctx2d = c;

    const track = document.createElement('div');
    track.className = 'debug-track';
    this.markerEl = document.createElement('div');
    this.markerEl.className = 'debug-marker';
    track.appendChild(this.markerEl);

    this.statsEl = document.createElement('div');
    this.statsEl.className = 'debug-stats';

    root.append(head, this.canvas, track, this.statsEl);
  }

  toggle(): void {
    this.setVisible(!this.visible);
  }

  setVisible(v: boolean): void {
    this.visible = v;
    this.root.hidden = !v;
  }

  get isVisible(): boolean {
    return this.visible;
  }

  update(frame: AudioFrame, state: AlignState, tempoFramesPerBeat: number, micClarity = 0): void {
    if (!this.visible) return;

    this.contour.push(frame.voiced && frame.f0 !== null ? frame.f0 : null);
    if (this.contour.length > CONTOUR_LEN) this.contour.shift();
    this.drawContour();

    const frac = this.totalSyllables > 1 ? state.position / (this.totalSyllables - 1) : 0;
    this.markerEl.style.left = `${(frac * 100).toFixed(2)}%`;

    const resultKey = (this.songKeyPc + state.keyOffset) % 12;
    const sign = state.keyOffset >= 0 ? '+' : '';
    this.statsEl.textContent =
      `pos ${state.position}/${this.totalSyllables - 1} · ` +
      `conf ${state.confidence.toFixed(2)} · ` +
      `key ${sign}${state.keyOffset} → ${KEY_NAMES[resultKey] ?? '?'} · ` +
      `${state.started ? 'tracking' : 'listening…'} · ` +
      `voiced ${frame.voiced ? 'Y' : 'n'} · clarity ${frame.clarity.toFixed(2)} · ` +
      `mic ${micClarity.toFixed(2)} · frames/beat ${tempoFramesPerBeat.toFixed(1)}`;
  }

  private drawContour(): void {
    const ctx = this.ctx2d;
    const w = this.canvas.width;
    const h = this.canvas.height;
    const yOf = (f: number): number => {
      const t = (Math.log2(f) - Math.log2(F_MIN)) / (Math.log2(F_MAX) - Math.log2(F_MIN));
      return h - t * h;
    };

    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = 'rgba(255,255,255,0.04)';
    ctx.fillRect(0, 0, w, h);

    ctx.strokeStyle = 'rgba(255,255,255,0.08)';
    ctx.lineWidth = 1;
    for (let f = 100; f < F_MAX; f *= 2) {
      const y = yOf(f);
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(w, y);
      ctx.stroke();
    }

    const n = this.contour.length;
    const step = w / CONTOUR_LEN;
    ctx.strokeStyle = 'rgba(255,209,102,0.95)';
    ctx.lineWidth = 2;
    ctx.beginPath();
    let pen = false;
    for (let i = 0; i < n; i++) {
      const f = this.contour[i];
      if (f == null) {
        pen = false;
        continue;
      }
      const x = i * step;
      const y = yOf(f);
      if (!pen) {
        ctx.moveTo(x, y);
        pen = true;
      } else {
        ctx.lineTo(x, y);
      }
    }
    ctx.stroke();
  }
}