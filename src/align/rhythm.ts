// Rhythm-driven syllable pacing + fusion with the pitch tracker.
//
// The pitch/DTW track is the fine-grained signal but is fragile on a real single
// mic (soft onsets, vibrato, room noise make the fundamental wobble). Onsets are
// the robust pacing signal: each syllable attack advances the cursor by one
// syllable, independent of pitch quality. This module keeps the onset-driven
// cursor (RhythmTracker) and fuses it with the pitch position so neither can run
// away alone:
//   - rhythm is PRIMARY (it follows the singer's syllable rate);
//   - a confident pitch track caps gross rhythm runaway;
//   - when onsets go silent but the voice continues (a soft-onset passage), a
//     confident pitch nudges the cursor forward so the highlight doesn't stall.

export class RhythmTracker {
  private pos = 0;
  private started = false;
  private lastOnset = -1e9;
  private flatLen: number;

  constructor(flatLen: number) {
    this.flatLen = flatLen;
  }

  /** Record a detected syllable onset at time `t` (seconds). */
  noteOnset(t: number): void {
    this.lastOnset = t;
    if (!this.started) {
      this.started = true;
      this.pos = 0;
    } else {
      this.pos = Math.min(this.pos + 1, this.flatLen - 1);
    }
  }

  get position(): number {
    return this.pos;
  }

  get hasStarted(): boolean {
    return this.started;
  }

  /** Seconds since the last onset (Infinity before the first). */
  silentFor(t: number): number {
    return this.started ? t - this.lastOnset : Infinity;
  }

  reset(): void {
    this.pos = 0;
    this.started = false;
    this.lastOnset = -1e9;
  }
}

export interface FuseArgs {
  rhythm: RhythmTracker;
  pitchPos: number;
  pitchConf: number;
  pitchStarted: boolean;
  /** seconds since start, for onset-silence timing */
  t: number;
  voiced: boolean;
  /** previously emitted fused position; the result never goes below it (a
   *  teleprompter must not move backwards) */
  prev?: number;
}

/** Combine the onset-driven cursor with the pitch position into one syllable index. */
export function fusePosition(a: FuseArgs): number {
  let fused = a.rhythm.position;
  if (a.pitchStarted && a.pitchConf >= 0.4) {
    // A confident pitch track bounds how far rhythm may run ahead of it.
    fused = Math.min(fused, a.pitchPos + 8);
  }
  if (a.voiced && a.pitchStarted && a.rhythm.silentFor(a.t) > 1.0) {
    // Onsets silent but still singing: let pitch nudge forward (bounded).
    fused = Math.max(fused, Math.min(a.pitchPos, a.rhythm.position + 3));
  }
  // Bound the instantaneous jump so a post-stall burst of onsets or a pitch
  // correction walks the highlight up instead of skipping lines in one frame.
  fused = Math.min(fused, (a.prev ?? 0) + 3);
  return Math.max(a.prev ?? 0, fused);
}
