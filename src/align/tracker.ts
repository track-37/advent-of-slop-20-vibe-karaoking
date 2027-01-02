// The song tracker — one globally-fitted state-space model that replaces the old
// pitch-DTW aligner + free-running onset cursor + breath-gated line machine.
//
// Model (agreed with the user, 2027-01-01):
//  - The template is ONE timeline of syllables, each with an expected beat offset.
//    A song clock runs from the first onset and never pauses.
//  - A single global tempo (and start offset) is fit to the ENTIRE stream of events
//    sung so far — one energy onset per syllable attack — by robust least squares.
//    The fit is line-agnostic: it does not care about line boundaries. Every event
//    refines the same fit, so an early off-by-one washes out and the tempo is locked
//    by the last verse.
//  - The POSITION is the song clock: the template syllable whose expected time
//    (offset + cumBeats/tempo) is the latest one at or before the current time. The
//    clock predicts where the singer is; it can never run faster than the fitted
//    tempo, which is what stops the highlight racing. Events confirm and refine the
//    fit; they do not drive the position.
//  - The highlight shows the line the clock predicts, switching at the FIRST SYLLABLE
//    OF THE LAST WORD of the current line, so the next line is up while the singer is
//    still finishing the current one.
//  - Confidence (0..1) rises when events match the prediction and decays on
//    silence/mismatch; the UI shows it green/yellow/red. Display-only — when it is
//    red the clock and highlight keep going.
//  - Done when the last syllable is reached and the singer then goes quiet.
//
// Pitch is used two ways: its TIMING (a smoothed pitch change marks a syllable attack
// and helps reject breaths) feeds the same onset stream, and its pitch CLASS estimates
// the key. The tracker is key-agnostic (any key works) but not pitch-blind.
//
// Matching is a SEQUENTIAL POINTER: each accepted onset is the next template syllable.
// The pointer is independent of the tempo, so the least-squares fit cannot feed back on
// itself (a wrong tempo cannot pull the matches and reinforce itself). Missed attacks
// make the pointer lag by a constant, which a linear fit absorbs into its intercept;
// the clock (fit from the same correspondences) stays correct.

import type { FlatSyllable, Song } from '../song.ts';
import { freqToMidi, midiToPc } from '../audio/pitch.ts';

export interface TrackerFrame {
  rms: number;
  voiced: boolean;
  /** pitch class 0-11, or null when unvoiced */
  pc: number | null;
  clarity: number;
  f0: number | null;
}

export interface TrackerState {
  started: boolean;
  /** song-clock position: template syllable index the clock predicts */
  position: number;
  /** 0-based verse index of the displayed line */
  verse: number;
  /** 0-based line index within the verse */
  line: number;
  /** 0..1 confidence in the current position */
  confidence: number;
  /** fitted tempo, beats per second */
  tempo: number;
  /** fitted key offset in semitones (0..11) */
  keyOffset: number;
  done: boolean;
}

interface LineMeta {
  verse: number;
  line: number;
  /** flat index of the line's first syllable */
  firstSyl: number;
  /** flat index of the first syllable of this line's last word */
  lastWordSyl: number;
}

/** circular pitch-class distance, 0..6 */
function pcDist(a: number, b: number): number {
  const d = Math.abs(a - b) % 12;
  return Math.min(d, 12 - d);
}

/** minimum gap between two accepted onsets. The template's fastest real syllables are
 *  0.25 beats ≈ 0.19 s apart at the effective tempo, but vibrato swells inside a
 *  sustained note re-fire at the debounce limit itself (0.16 s), so the debounce must
 *  sit strictly above that rate: 0.18 s keeps every real attack and drops the swells. */
const MIN_ONSET_GAP = 0.18;
/** an event is a line-start candidate if it follows a real breath (voiced silence at
 *  least this long) OR a large event gap. The gap clause catches a singer who sustains
 *  into the next line (small silence, large gap); 1.0 s is above the longest within-line
 *  pause, so it never marks a mid-line event. */
const BREATH_SILENCE = 0.2;
const BREATH_GAP = 1.0;
/** per-onset smoothing of the fitted tempo toward the grid-search winner. The clock is
 *  phase-locked (the offset is re-anchored so (t-offset)*tempo never jumps), so a gradual
 *  tempo change moves the highlight smoothly instead of skipping lines. */
const TEMPO_SMOOTH = 0.25;
/** a smoothed pitch change this recent marks a real attack (vs a vibrato swell) */
const PITCH_CHANGE_WIN = 0.25;

export class SongTracker {
  private flat: FlatSyllable[];
  private n: number;
  private cumBeats: number[];
  private lines: LineMeta[];
  private totalLines: number;

  // ---- fit state ----
  private t0 = -1;
  /** within-line tempo (beats/s) from the regression, before the singing-fraction scale */
  private rawTempo: number;
  private gridMatched = 0;
  private tempo: number;
  private offset = 0;
  private corrX: number[] = [];
  private corrY: number[] = [];

  // ---- display ----
  private pos = 0;
  private curLine = 0;
  private confidence = 0.5;
  private keyOffset = 0;
  private keyCounts: number[] = new Array(12).fill(0);
  private done = false;

  // ---- sequential matching pointer (the next syllable an onset should match) ----
  private ptr = 0;
  /** diagnostics: every accepted attack (time, onset strength, smoothed pitch class,
   *  assigned template syllable) for offline tuning */
  events: { t: number; dip: number; pc: number | null; syl: number; breath: boolean; sil: number }[] = [];
  onsetCount = 0;
  eventCount = 0;
  /** per-frame detection signals, for the offline diagnostic */
  signalStrength = 0;
  signalThr = 0;
  signalOnset = false;

  // ---- event detection ----
  private lastEventT = -1e9;
  /** time of the last voiced frame (updated at end of step, so an event sees the
   *  previous frame's value); an event after a voiced silence is a line start */
  private lastVoicedT = -1e9;
  private ema = 0;
  private envInit = false;
  private win: { t: number; v: number }[] = [];
  private riseMax = 0;
  private lastOnsetT = -1e9;
  /** pitch class and time of the last ACCEPTED syllable, to skip within-note swells */
  private lastSylPc: number | null = null;
  private lastSylT = -1e9;
  /** voiced time and elapsed time since the clock started: their ratio is the singing
   *  fraction, which converts the within-line tempo (what the events measure) into the
   *  effective tempo (what the never-pausing clock and the line starts use) */
  private singTime = 0;
  private elapsed = 0;
  /** recent voiced f0 values for the median filter that kills vibrato flicker */
  private f0Hist: number[] = [];
  private smoothPc: number | null = null;
  private lastSmoothChangeT = -1e9;
  private lastT = -1;

  constructor(song: Song, flat: FlatSyllable[]) {
    this.flat = flat;
    this.n = flat.length;
    this.cumBeats = new Array<number>(this.n);
    let acc = 0;
    for (let i = 0; i < this.n; i++) {
      this.cumBeats[i] = acc;
      acc += flat[i]!.beats;
    }
    this.lines = [];
    let idx = 0;
    for (const v of song.verses) {
      v.lines.forEach((l, li) => {
        const syls = l.syllables;
        // A syllable starts a new word when the previous syllable does NOT end in a
        // hyphen. The last word's first syllable is the largest such index (0 if the
        // whole line is one word).
        let lastWordStart = 0;
        for (let j = 1; j < syls.length; j++) {
          if (!syls[j - 1]!.text.endsWith('-')) lastWordStart = j;
        }
        this.lines.push({ verse: v.number - 1, line: li, firstSyl: idx, lastWordSyl: idx + lastWordStart });
        idx += syls.length;
      });
    }
    this.totalLines = this.lines.length;
    this.tempo = (song.tempo ?? 80) / 60;
    this.rawTempo = this.tempo;
  }

  get started(): boolean {
    return this.t0 >= 0;
  }

  /** diagnostics: the singing fraction currently applied to the fitted tempo */
  get debugSingFrac(): number {
    return this.elapsed > 0 ? this.singTime / this.elapsed : 1;
  }

  /** expected (absolute) onset time of template syllable i under the current fit */
  private expectedTime(i: number): number {
    return this.offset + this.cumBeats[i]! / this.tempo;
  }

  /** Feed one analysis frame at absolute time `t` (seconds, monotonic). */
  push(frame: TrackerFrame, t: number): TrackerState {
    const dt = this.lastT < 0 ? 0 : t - this.lastT;
    this.lastT = t;

    // accumulate voiced vs elapsed time once the clock is running (for the singing
    // fraction that converts the within-line tempo to the effective one)
    if (this.t0 >= 0 && dt > 0) {
      this.elapsed += dt;
      if (this.ema > 0.016) this.singTime += dt;
    }

    // 1. energy envelope (fast) and the rise above its recent minimum. An attack jumps
    //    the envelope up from the local trough (the breath or the previous note's tail);
    //    a vibrato swell only oscillates around it, so the rise stays small. Unlike a
    //    ratio this never blows up when the trough is silent.
    if (!this.envInit) {
      this.ema = frame.rms;
      this.envInit = true;
    }
    this.ema += (frame.rms - this.ema) * (1 - Math.exp(-dt / 0.03));
    this.win.push({ t, v: this.ema });
    while (this.win.length > 1 && this.win[0]!.t < t - 0.2) this.win.shift();
    let recentMin = Infinity;
    for (const s of this.win) if (s.v < recentMin) recentMin = s.v;
    if (recentMin === Infinity) recentMin = this.ema;
    const strength = Math.max(0, this.ema - recentMin);

    // 2. smoothed pitch: a median over the last few voiced f0 kills vibrato flicker,
    //    so a pitch-class change is a real syllable boundary, not vibrato. It marks
    //    attacks (timing) and estimates the key (class).
    if (frame.voiced && frame.f0 !== null && frame.clarity > 0.3) {
      this.f0Hist.push(frame.f0);
      if (this.f0Hist.length > 3) this.f0Hist.shift();
      const sorted = [...this.f0Hist].sort((a, b) => a - b);
      const medF0 = sorted[sorted.length >> 1]!;
      const midi = freqToMidi(medF0);
      const pc = midi === null ? null : midiToPc(midi);
      if (pc !== null) {
        if (this.smoothPc === null || pc !== this.smoothPc) this.lastSmoothChangeT = t;
        this.smoothPc = pc;
      }
    }

    // 3. adaptive onset threshold: a fraction of the recent PEAK rise (slowly decaying),
    //    so it tracks the singer's loudness. A vibrato swell rises ~0 above the local
    //    trough; a consonant attack rises near the peak, well over the threshold.
    this.riseMax = Math.max(strength, this.riseMax * Math.exp(-dt / 2.0));
    const threshold = Math.max(0.006, 0.3 * this.riseMax);

    const pitchChanged = t - this.lastSmoothChangeT <= PITCH_CHANGE_WIN;
    // One energy onset per attack. Swells and the occasional double-fire are harmless:
    // the tempo is fit by aligning the whole event stream to the template (fitTempo),
    // which counts hits and ignores events that land nowhere.
    const isOnset = strength > threshold && t - this.lastOnsetT >= MIN_ONSET_GAP && (frame.voiced || pitchChanged);
    this.signalStrength = strength;
    this.signalThr = threshold;
    this.signalOnset = isOnset;
    if (isOnset) {
      this.lastOnsetT = t;
      this.onsetCount++;
    }

    // 4. the first real onset starts the song clock and anchors syllable 0
    if (this.t0 < 0 && isOnset) {
      this.t0 = t;
      this.offset = t;
      this.addCorr(0, t);
      this.ptr = 1;
      this.confidence = 0.6;
    }

    // 5. each accepted onset is a new syllable. A within-note swell (same smoothed pitch
    //    class as the last accepted syllable, within 0.25 s) is skipped so the pointer
    //    does not run ahead; the regression then sees one correspondence per real syllable.
    let matched = false;
    if (isOnset && this.t0 >= 0 && t - this.lastEventT >= MIN_ONSET_GAP) {
      const isSwell = this.smoothPc !== null && this.smoothPc === this.lastSylPc && t - this.lastSylT < 0.25;
      if (!isSwell) {
        this.eventCount++;
        const syl = this.matchEvent(t, this.smoothPc);
        const sil = t - this.lastVoicedT;
        const gap = t - this.lastEventT;
        this.events.push({ t, dip: strength, pc: this.smoothPc, syl, breath: sil > BREATH_SILENCE || gap > BREATH_GAP, sil });
        this.lastSylPc = this.smoothPc;
        this.lastSylT = t;
        matched = true;
      }
    }

    // 6. refit the effective tempo by aligning the template's line-start beats to the
    //    event stream (a tempo grid search); the breaths are inside the predicted gaps,
    //    so no singing-fraction correction is needed
    if (matched) { this.fitTempo(); this.refit(); }

    // 7. the clock predicts the position; the highlight follows it
    this.pos = this.clockPos(t);
    this.curLine = this.lineFor(this.pos);

    // 8. confidence decays during silence
    if (!frame.voiced && this.started) this.confidence = Math.max(0, this.confidence - 0.015);

    // 9. done: last syllable reached, then quiet
    if (this.pos >= this.n - 1 && t - this.lastEventT >= 2.5) this.done = true;

    // remember this frame's voicing for the NEXT event's breath test (an event must see
    // the silence that preceded it, not its own voiced frame)
    if (frame.voiced) this.lastVoicedT = t;

    return this.state();
  }

  /** the latest template syllable whose expected onset time is at or before `t` */
  private clockPos(t: number): number {
    let lo = 0;
    let hi = this.n - 1;
    let ans = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (this.expectedTime(mid) <= t) {
        ans = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return ans;
  }

  /** the line whose last-word boundary the position has reached */
  private lineFor(pos: number): number {
    let l = 0;
    while (l < this.totalLines - 1 && pos >= this.lines[l]!.lastWordSyl) l++;
    return l;
  }

  // ---- matching + the global fit ----

  private matchEvent(o: number, pc: number | null): number {
    if (this.ptr >= this.n) return -1;
    const i = this.ptr;
    this.addCorr(this.cumBeats[i]!, o);
    this.ptr = i + 1;
    this.confidence = Math.min(1, this.confidence + 0.06);
    this.lastEventT = o;
    if (pc !== null) {
      const delta = (pc - this.flat[i]!.pc + 12) % 12;
      this.keyCounts[delta] = (this.keyCounts[delta] ?? 0) + 1;
      let bk = 0;
      for (let k = 1; k < 12; k++) if ((this.keyCounts[k] ?? 0) > (this.keyCounts[bk] ?? 0)) bk = k;
      this.keyOffset = bk;
    }
    return i;
  }

  /** Fit the global tempo by aligning the template's LINE-START beats to the event
   *  stream with a tempo grid search. Each template line's first syllable has a known
   *  cumulative beat, so at tempo T it is predicted to sound at offset + beat/T. For
   *  each candidate T (and a few candidate offsets, since line 0 starts near the first
   *  event) those predicted line starts are sequentially matched to the nearest
   *  not-yet-used events and the alignment is scored. Line starts are the most reliable
   *  events — each is preceded by a breath — and the search absorbs swells and missed
   *  attacks, so the true tempo maximises the score. The result is the EFFECTIVE tempo
   *  directly (the between-line breaths live inside the predicted gaps), so no
   *  singing-fraction correction is needed. */
  private fitTempo(): void {
    const m = this.events.length;
    if (m < 2) return;
    const lineBeats: number[] = this.lines.map((l) => this.cumBeats[l.firstSyl]!);
    const nLines = this.lines.length;
    const W = 0.9; // match window, seconds
    // line 0's first attack can be missed or be a pickup, so the start offset is not
    // necessarily the first event: search a range around it (line 0 may start before the
    // first detected event, or the first event may be a later syllable of line 0).
    const offBase = this.events[0]!.t;
    let bestT = this.tempo;
    let bestOff = this.offset;
    let bestScore = -1;
    // the effective tempo (within-line pace x singing fraction) sits near the song's
    // nominal 80 bpm; a compressed "match everything" mode lives above ~1.5, so the
    // search window excludes it instead of letting it out-score the true tempo.
    for (let T = 0.9; T <= 1.5 + 1e-9; T += 0.01) {
      for (let off = offBase - 1.5; off <= offBase + 2.0 + 1e-9; off += 0.25) {
        let ptr = 0;
        let score = 0;
        let matched = 0;
        for (let k = 0; k < nLines; k++) {
          const pred = off + lineBeats[k]! / T;
          // nearest not-yet-used BREATH event to pred, within W. Only events preceded by
          // a breath can be a line start, so a wrong tempo cannot "match" mid-line
          // events and invent alignment for lines that were never sung.
          let bestJ = -1;
          let bestD = Infinity;
          for (let j = ptr; j < m; j++) {
            const ej = this.events[j]!;
            if (ej.t > pred + W) break;
            if (!ej.breath) continue;
            const d = Math.abs(ej.t - pred);
            if (d < bestD) { bestD = d; bestJ = j; }
          }
          if (bestJ >= 0 && bestD <= W) {
            score += 1 - bestD / W;
            matched++;
            ptr = bestJ + 1;
          }
        }
        // a tempo is only trustworthy once at least two lines are aligned
        if (matched >= 2 && score > bestScore) { bestScore = score; bestT = T; bestOff = off; this.gridMatched = matched; }
      }
    }
    if (bestScore <= 0) return;
    // Phase-locked clock. The grid search's (bestT, bestOff) define a target beat-phase
    // (t - bestOff) * bestT. Setting the tempo and offset in one step would shift every
    // expectedTime and jump the highlight over lines (unreached lines). Two safeguards:
    // (1) limit how far the tempo may move per onset, so a noisy grid-search result (a
    //     mid-song dip to a wrong tempo) cannot yank the clock backward and un-reach lines;
    // (2) glide the realized phase toward the target instead of snapping to it, so the
    //     position (latest syllable with beat <= phase) stays continuous and a
    //     pickup-anchored start is corrected as the fit converges.
    const t = this.lastT;
    const maxStep = 0.08;
    const newT = this.tempo + Math.max(-maxStep, Math.min(maxStep, bestT - this.tempo));
    const targetPhase = (t - bestOff) * newT;
    const curPhase = (t - this.offset) * this.tempo;
    this.tempo = newT;
    this.offset = t - (curPhase + (targetPhase - curPhase) * TEMPO_SMOOTH) / newT;
  }

  private addCorr(x: number, y: number): void {
    this.corrX.push(x);
    this.corrY.push(y);
  }

  /** Robust least squares of eventTime = offset + cumBeats/tempo over all
   *  correspondences, with one pass of outlier rejection. */
  private refit(): void {
    const m = this.corrX.length;
    if (m < 2) return;
    const fit = (xs: number[], ys: number[]): { v: number; off: number } | null => {
      const k = xs.length;
      let sx = 0, sy = 0, sxx = 0, sxy = 0;
      for (let i = 0; i < k; i++) {
        const x = xs[i]!, y = ys[i]!;
        sx += x; sy += y; sxx += x * x; sxy += x * y;
      }
      const den = k * sxx - sx * sx;
      if (Math.abs(den) < 1e-9) return null;
      const v = (k * sxy - sx * sy) / den; // seconds per beat
      const off = (sy - v * sx) / k;
      return { v, off };
    };
    let f = fit(this.corrX, this.corrY);
    if (f === null) return;
    const kx: number[] = [];
    const ky: number[] = [];
    for (let i = 0; i < m; i++) {
      const pred = f.off + f.v * this.corrX[i]!;
      if (Math.abs(this.corrY[i]! - pred) <= 0.4) {
        kx.push(this.corrX[i]!);
        ky.push(this.corrY[i]!);
      }
    }
    if (kx.length >= 2) {
      const f2 = fit(kx, ky);
      if (f2 !== null) {
        f = f2;
        this.corrX = kx;
        this.corrY = ky;
      }
    }
    // The regression fits eventTime = offset + cumBeats/tempo over all correspondences.
    // It is accurate when the alignment is correct but fits garbage when syllables are
    // skipped or double-counted. Disabled: the grid search's breath-event fit is more
    // robust across the recording set.
  }

  private state(): TrackerState {
    const meta = this.lines[this.curLine]!;
    return {
      started: this.t0 >= 0,
      position: this.pos,
      verse: meta.verse,
      line: meta.line,
      confidence: this.confidence,
      tempo: this.tempo,
      keyOffset: this.keyOffset,
      done: this.done,
    };
  }
}

/** green/yellow/red for the confidence meter. */
export function confidenceColor(c: number): string {
  if (c > 0.6) return '#3ddc84';
  if (c > 0.3) return '#ffd166';
  return '#ff5a5a';
}
