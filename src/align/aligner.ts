// Online alignment of a live singer's pitch-class stream against one known
// melody template. This is the "score following" problem in its easiest
// corner: the database is a single song and we know its melody, so there is no
// retrieval and no candidate ranking — only tracking.
//
// Design (see research/day20-feasibility.md):
//   - Key-invariant by representation: matching happens on pitch classes with a
//     single global key offset, estimated once from the opening phrase by trying
//     all 12 transpositions (SingStar-style octave-ignoring falls out of this).
//   - Tempo-free: a banded online DTW warps to the singer's pace; no beat grid
//     is assumed.
//   - Pauses/mistakes: unvoiced frames never advance the path; the DTW is
//     past-only (online), so a stumble cannot drag the position backwards.
//   - Monotonic, evidence-gated pick: the reported position only moves forward,
//     scanning a bounded lookahead and requiring the target to beat holding by a
//     cost margin. The raw column argmin is free to leap (a spurious match a
//     dozen syllables ahead, or a near-flat landscape under a wrong key lock),
//     which is what made the highlight skip verses.
//   - The DTW column is the single source of truth for position. Runs of the
//     same pitch (the five F#'s in "And heav'n and nature sing") tie in cost and
//     the path lags within the line; that lag is sub-line and invisible at line
//     granularity. An earlier duration "nudge" that tried to march through such
//     runs double-counted beats whenever the argmin dipped back, deflating the
//     frames-per-beat estimate and running away several verses ahead — removed.

import type { FlatSyllable } from '../song.ts';

export interface AlignerOptions {
  /** voiced frames collected before the key is locked at the earliest */
  keyBootstrapFrames?: number;
  /** hard cap: lock the key even if the winner is not clear by then */
  keyBootstrapMax?: number;
  /** best key must beat the runner-up by this DTW cost before locking early */
  keyMargin?: number;
  /** cost of skipping one template syllable the singer omitted */
  skipCost?: number;
  /** frames below this clarity are treated as unvoiced (hold), so a noisy mic
   *  cannot drag the position around on garbage pitch */
  minClarity?: number;
  /** how far ahead of the current position the search may look, in syllables */
  lookahead?: number;
  /** cost margin the next position must beat the current by before advancing */
  advanceMargin?: number;
  /** a candidate syllable is only eligible to advance onto if the currently
   *  sung pitch class is within this many semitones of it, so transition /
   *  consonant garbage cannot drag the position onto an unmatched note */
  advanceTolerance?: number;
}

export interface AlignState {
  /** current template syllable index */
  position: number;
  keyOffset: number;
  keyLocked: boolean;
  /** true once the key is locked and tracking is live */
  started: boolean;
  /** 0..1 alignment confidence */
  confidence: number;
  /** true when the final syllable has been reached and held */
  done: boolean;
}

const INF = Infinity;

export class OnlineAligner {
  private t: FlatSyllable[];
  private n: number;
  private opt: Required<AlignerOptions>;

  private col: Float64Array;
  private prev: Float64Array;
  private best = 0;
  private keyOffset = 0;
  private keyLocked = false;
  private boot: number[] = [];

  private voicedFrames = 0;
  private beatsCovered = 0;
  private framesPerBeat = 12;
  private maxPos = 0;
  private doneRun = 0;
  private confidence = 0;

  constructor(template: FlatSyllable[], opts: AlignerOptions = {}) {
    this.t = template;
    this.n = template.length;
    this.opt = {
      keyBootstrapFrames: opts.keyBootstrapFrames ?? 20,
      keyBootstrapMax: opts.keyBootstrapMax ?? 48,
      keyMargin: opts.keyMargin ?? 0.25,
      skipCost: opts.skipCost ?? 2,
      minClarity: opts.minClarity ?? 0.25,
      lookahead: opts.lookahead ?? 6,
      advanceMargin: opts.advanceMargin ?? 1.5,
      advanceTolerance: opts.advanceTolerance ?? 2,
    };
    this.col = new Float64Array(this.n);
    this.prev = new Float64Array(this.n);
    this.resetDp();
  }

  private resetDp(): void {
    // Before any audio: the path sits at template[0] with cost 0; every other
    // start is unreachable until frames arrive.
    this.prev.fill(INF);
    this.prev[0] = 0;
    this.col.fill(INF);
    this.best = 0;
    this.maxPos = 0;
  }

  /** circular pitch-class distance, 0..6 */
  private pcDist(a: number, b: number): number {
    const d = Math.abs(a - b) % 12;
    return Math.min(d, 12 - d);
  }

  private cost(i: number, p: number): number {
    const expected = (this.t[i]!.pc + this.keyOffset) % 12;
    return this.pcDist(expected, p);
  }

  /**
   * Feed one analysis frame. `pc` is the sung pitch class (0-11) or null when
   * unvoiced. Returns the updated alignment state.
   */
  push(pc: number | null, voiced: boolean, clarity: number): AlignState {
    if (!voiced || pc === null || clarity < this.opt.minClarity) {
      // Pause / breath / unreliable frame: hold position, let confidence decay.
      this.confidence *= 0.85;
      return this.state(clarity);
    }

    this.voicedFrames++;

    if (!this.keyLocked) {
      this.boot.push(pc);
      const nBoot = this.boot.length;
      if (nBoot >= this.opt.keyBootstrapFrames) {
        // Lock once the best key clearly beats the runner-up, or once more
        // frames will not help. An ambiguous opening (a narrow range of notes,
        // a hummed pickup) can make several offsets tie; locking on the first
        // thin margin is what made a wrong key stick for the whole song.
        const est = this.estimateKey(this.boot);
        if (est.margin >= this.opt.keyMargin || nBoot >= this.opt.keyBootstrapMax) {
          this.keyOffset = est.offset;
          this.keyLocked = true;
          this.resetDp();
        }
      }
      if (!this.keyLocked) return this.state(clarity);
      // fall through: track this frame with the locked key
    }

    // --- online DTW step (full column; the template is ~170 syllables) ---
    this.col[0] = this.cost(0, pc) + this.prev[0]!;
    for (let i = 1; i < this.n; i++) {
      const c = this.cost(i, pc);
      const fromDiag = this.prev[i - 1]!;
      const fromHold = this.prev[i]!;
      const fromSkip = this.col[i - 1]! + this.opt.skipCost;
      this.col[i] = c + Math.min(fromDiag, fromHold, fromSkip);
    }

    // --- pick the position: monotonic, banded, evidence-gated ---
    // The raw column argmin is free to leap anywhere — a spurious strong match a
    // dozen syllables ahead, or (under a wrong key lock) a near-flat cost
    // landscape where every position ties and the argmin random-walks. Instead
    // the reported position only moves FORWARD, scanning at most `lookahead`
    // syllables past the high-water mark, stepping at most `maxStep` per frame,
    // and only when the target beats holding at the current position by
    // `advanceMargin`. Ambiguous or wrong frames hold the line instead of
    // dragging it.
    const hi = Math.min(this.n - 1, this.maxPos + this.opt.lookahead);
    let cand = this.maxPos;
    let candVal = this.col[this.maxPos]!;
    let secondVal = INF;
    for (let i = this.maxPos + 1; i <= hi; i++) {
      // Only advance onto a syllable the singer is actually singing right now;
      // transition/consonant garbage cannot pull the position onto an
      // unmatched note (this is what stopped the fast-forward runs).
      if (this.cost(i, pc) > this.opt.advanceTolerance) continue;
      const v = this.col[i]!;
      if (v < candVal) {
        secondVal = candVal;
        candVal = v;
        cand = i;
      } else if (v < secondVal) {
        secondVal = v;
      }
    }
    let best = this.maxPos;
    if (cand > this.maxPos) {
      // Gate on the cumulative-cost margin at the candidate itself. Do NOT clamp
      // the move to a nearer position and re-check there: when the singer is a
      // few syllables ahead, a clamped target's note does not match what is being
      // sung, the margin never passes, and the position deadlocks. The band
      // (lookahead) already bounds how far one frame may jump; the margin is the
      // evidence gate. On a flat cost landscape (wrong key lock) the candidate can
      // never beat the hold by the margin, so the position holds instead of
      // random-walking away.
      if (candVal <= this.col[this.maxPos]! - this.opt.advanceMargin) {
        best = cand;
      }
    }

    // --- tempo estimate for the debug readout, on a monotonic high-water mark
    // so a syllable's beats are added exactly once even if the argmin dips back
    // on a later frame (a reverted position must never re-add its beats) ---
    if (best > this.maxPos) {
      for (let i = this.maxPos; i < best; i++) {
        this.beatsCovered += this.t[i]!.beats;
      }
      this.maxPos = best;
      if (this.beatsCovered > 2) {
        this.framesPerBeat = this.voicedFrames / this.beatsCovered;
      }
    }
    this.best = best;

    // --- confidence: how clearly the band separates the best from the
    // runner-up, blended with frame clarity ---
    const sep = secondVal === INF ? 4 : secondVal - candVal;
    const margin = Math.min(1, sep / 4);
    const confTarget = 0.5 * margin + 0.5 * clarity;
    this.confidence = this.confidence * 0.8 + confTarget * 0.2;

    // --- done detection ---
    if (best >= this.n - 1) {
      this.doneRun++;
    } else {
      this.doneRun = 0;
    }

    // the column we just built becomes "previous" for the next frame
    const swapTmp = this.prev;
    this.prev = this.col;
    this.col = swapTmp;

    return this.state(clarity);
  }

  /** Offline DTW cost of `pcs` against template[0..w-1] under key offset `off`. */
  private dtwCost(pcs: number[], off: number, w: number): number {
    const k = pcs.length;
    // dp[j][i], i over template[0..w-1]
    let prevRow = new Float64Array(w);
    let curRow = new Float64Array(w);
    const cost = (i: number, j: number): number => {
      const expected = (this.t[i]!.pc + off) % 12;
      return this.pcDist(expected, pcs[j]!);
    };
    for (let i = 0; i < w; i++) prevRow[i] = i === 0 ? 0 : INF;
    for (let j = 0; j < k; j++) {
      curRow[0] = cost(0, j) + prevRow[0]!;
      for (let i = 1; i < w; i++) {
        curRow[i] =
          cost(i, j) +
          Math.min(prevRow[i - 1]!, prevRow[i]!, curRow[i - 1]! + this.opt.skipCost);
      }
      const swap = prevRow;
      prevRow = curRow;
      curRow = swap;
    }
    // normalize by number of frames
    let minEnd = INF;
    for (let i = 0; i < w; i++) minEnd = Math.min(minEnd, prevRow[i]!);
    return minEnd / k;
  }

  /** Try all 12 transpositions against the opening phrase. Returns the best
   *  offset and how much it beats the runner-up by (the lock confidence). */
  private estimateKey(bootPcs: number[]): { offset: number; margin: number } {
    const w = Math.min(this.n, bootPcs.length + 8);
    let bestOff = 0;
    let bestCost = INF;
    let secondCost = INF;
    for (let off = 0; off < 12; off++) {
      const c = this.dtwCost(bootPcs, off, w);
      if (c < bestCost) {
        secondCost = bestCost;
        bestCost = c;
        bestOff = off;
      } else if (c < secondCost) {
        secondCost = c;
      }
    }
    return { offset: bestOff, margin: secondCost === INF ? INF : secondCost - bestCost };
  }

  private state(clarity: number): AlignState {
    return {
      position: this.best,
      keyOffset: this.keyOffset,
      keyLocked: this.keyLocked,
      started: this.keyLocked,
      confidence: this.confidence,
      done: this.doneRun >= 8,
    };
  }

  /** Current estimated voiced-frames-per-beat (for the debug overlay). */
  get tempoFramesPerBeat(): number {
    return this.framesPerBeat;
  }
}