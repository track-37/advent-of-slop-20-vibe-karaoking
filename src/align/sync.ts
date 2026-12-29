// Tempo-locked multi-cue sync tracker.
//
// Design (per user direction): the singer keeps a CONSTANT tempo throughout, so
// the template's beat grid + an online-estimated seconds-per-beat lets us PREDICT
// the syllable position from elapsed singing time. Detected cues (syllable
// onsets/plosives, note changes, pauses) are then used only to CORRECT the
// prediction, not to drive it outright. This bounds drift in both directions:
// false/extra onsets can't run the highlight ahead, missed onsets can't let it
// lag, because the tempo prediction keeps a rubber band around the cursor.
//
// Cues combined:
//   - onsets (energy attack rising from a trough)  -> syllable advances
//   - tempo regression (onset time vs template cumulative beat) -> prediction
//   - pauses (sustained energy dip)               -> hold; >5s => not finished
// Pitch/note cues are layered on top by the caller for key + fine snapping.

import { OnsetDetector } from '../audio/onset.ts';
import type { FlatSyllable } from '../song.ts';

export interface SyncFrame {
  rms: number;
  voiced: boolean;
  clarity: number;
  /** sung pitch class 0-11 or null; used for note-change cues */
  pc: number | null;
}

export interface SyncState {
  /** syllable cursor (integer index into the template) */
  pos: number;
  /** seconds-per-beat estimate (0 until locked) */
  secPerBeat: number;
  /** true once >= SILENCE_LIMIT of continuous silence has elapsed */
  stalled: boolean;
  /** confidence 0..1 of the current position */
  confidence: number;
}

const SILENCE_LIMIT = 5.0;
const TEMPO_TOL = 3; // syllables the onset cursor may deviate from the prediction

export class SyncTracker {
  private t: FlatSyllable[];
  private n: number;
  private cum: Float64Array; // cum[i] = beats before syllable i
  private det = new OnsetDetector({});
  private pos = 0;
  private onsetCount = 0;
  private startT = -1;
  private lastVoicedT = -1;
  private secPerBeat = 0;
  private a = 0; // time intercept of the tempo regression
  private pairs: [number, number][] = []; // [onsetTime, cumBeat]

  constructor(template: FlatSyllable[]) {
    this.t = template;
    this.n = template.length;
    this.cum = new Float64Array(this.n + 1);
    for (let i = 0; i < this.n; i++) this.cum[i + 1] = (this.cum[i] ?? 0) + (this.t[i]?.beats ?? 1);
  }

  push(f: SyncFrame, tSec: number): SyncState {
    if (this.startT < 0 && (f.voiced || f.rms > 0.01)) this.startT = tSec;
    const singing = f.voiced && f.clarity >= 0.25;
    if (singing) this.lastVoicedT = tSec;

    const onset = this.det.push({ rms: f.rms, voiced: f.voiced }, tSec);
    if (onset && this.startT >= 0) {
      this.onsetCount++;
      if (this.pairs.length < 400) this.pairs.push([tSec, this.cum[Math.min(this.pos, this.n - 1)]!]);
      this.pos = Math.min(this.pos + 1, this.n - 1);
      this.fitTempo();
    }

    const stalled = this.startT >= 0 && tSec - this.lastVoicedT > SILENCE_LIMIT;
    const pred = this.predict(tSec);
    // Rubber band: keep the onset cursor within TEMPO_TOL of the tempo prediction.
    let fused = this.pos;
    if (this.secPerBeat > 0 && pred >= 0) {
      fused = Math.max(pred - TEMPO_TOL, Math.min(this.pos, pred + TEMPO_TOL));
      if (fused < this.pos && this.onsetCount > 0) fused = this.pos; // never move backwards
    }
    this.pos = fused;

    const conf = this.secPerBeat > 0 ? 0.8 : 0.4;
    return { pos: Math.round(fused), secPerBeat: this.secPerBeat, stalled, confidence: conf };
  }

  /** Least-squares seconds-per-beat from (onsetTime, cumBeat) pairs; t ~ a + b*cum. */
  private fitTempo(): void {
    if (this.pairs.length < 6) return;
    let sx = 0, sy = 0, sxx = 0, sxy = 0;
    const m = this.pairs.length;
    for (const [x, y] of this.pairs) { sx += x; sy += y; sxx += x * x; sxy += x * y; }
    const den = m * sxx - sx * sx;
    if (Math.abs(den) < 1e-9) return;
    const b = (m * sxy - sx * sy) / den; // seconds per beat
    if (b > 0.2 && b < 2.0) {
      this.secPerBeat = b;
      this.a = (sy - b * sx) / m;
    }
  }

  /** Predicted syllable index at time t from the tempo model, or -1. */
  private predict(tSec: number): number {
    if (this.secPerBeat <= 0 || this.startT < 0) return -1;
    const beat = (tSec - this.a) / this.secPerBeat;
    // find i with cum[i] <= beat < cum[i+1]
    let lo = 0, hi = this.n - 1, ans = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (this.cum[mid]! <= beat) { ans = mid; lo = mid + 1; } else hi = mid - 1;
    }
    return ans;
  }

  reset(): void {
    this.pos = 0;
    this.onsetCount = 0;
    this.startT = -1;
    this.lastVoicedT = -1;
    this.secPerBeat = 0;
    this.a = 0;
    this.pairs = [];
    this.det.reset();
  }
}
