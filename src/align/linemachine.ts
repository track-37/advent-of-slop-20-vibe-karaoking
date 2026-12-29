// Turns the fused syllable position into a stable (verse, line) highlight.
//
// BREATH-GATED CROSSINGS. The onset cursor over-counts on a real single mic:
// vibrato swells and articulation ringing fire several times per syllable
// (clusters 0.12-0.26 s apart), and the cursor is monotonic, so false onsets
// accumulate -- the highlight races ahead (rec19: two lines early by the end
// of a long take). Tightening the onset debounce cannot fix this: genuine fast
// syllables in this hymn run 0.13-0.22 s apart (rec15), the same interval range
// as the false cluster firings, so no fixed threshold separates them (and
// spectral flux / pitch movement do not either -- the singer's wobble keeps the
// spectrum active on sustained notes).
//
// The robust signal is the PHRASE STRUCTURE instead: the singer breathes at
// every line boundary (measured on the marked recordings: 28/29 GT line starts
// fall inside an unvoiced run of 0.26-0.99 s; the exceptions are rushed legato
// entries), and a singer can never skip a line. So a crossing to the next line
// requires BOTH:
//   1. the cursor has crossed the next line's boundary (the onsets earned it), AND
//   2. a breath -- an unvoiced run of >= BREATH_SEC, armed once per run and
//      consumed by the crossing it arms -- has occurred since the last crossing
//      (the singer actually began a new line), OR the safety valve fired: no
//      breath came at all within MAX_LINE_SEC of entering the line (a rushed
//      legato entry with no pause), so the singer must have moved on.
// Over-counted cursor positions are absorbed: the crossing simply waits for the
// breath that really starts the next line. A breath arms at most one crossing
// (per-run consumption), so one missed breath cannot make a later crossing fire
// on the wrong breath; the valve bounds the lag when breaths are missing.
//
// Completion ("Amen") is machine-based, never cursor-based: the displayed line
// must BE the last line and the singer must then go quiet for DONE_SILENCE_SEC.
// A cursor that ran ahead cannot end the song (the round-25 false "Amen", one
// line into verse 2).

import type { FlatSyllable, Song } from '../song.ts';

export interface LineMachineInput {
  /** fused syllable position (monotonic) */
  position: number;
  /** YIN voicing flag for this frame, for breath detection (optional) */
  voiced?: boolean;
  /** seconds since start, for breath/valve timing (optional) */
  t?: number;
}

export interface LineState {
  /** 0-based verse index */
  verse: number;
  /** 0-based line index within the verse */
  line: number;
  /** true once the last line has been displayed AND the singer went quiet */
  done: boolean;
  /** raw (un-hysteresed) position, for the debug overlay */
  rawPosition: number;
}

/** an unvoiced run at least this long counts as the breath into a new line */
const BREATH_SEC = 0.2;
/** a breath arms a crossing only until this long after the unvoiced run ends:
 *  a breath that could not fire a crossing (blocked by the minimum-line-time
 *  gate) is stale and must not fire the NEXT line's crossing instead -- that
 *  is how rec19's g5->g6 jumped a line early (the breath INTO g5 re-armed for
 *  g6 while the over-counted cursor already sat past g6's boundary) */
const BREATH_GRACE_SEC = 0.8;
/** no crossing within this long of entering a line. The shortest line in the
 *  marked recordings is 1.66 s, so this only ever delays a legitimate crossing
 *  by <=0.35 s -- but it MUST exceed the lifetime of a breath arming (run end +
 *  grace), or a stale breath that could not fire its own crossing (blocked
 *  mid-run) fires the NEXT line's crossing instead: rec19's g5->g6 jumped a
 *  line early because the breath INTO g5 re-armed (flicker-fragmented runs
 *  re-arm) while the over-counted cursor already sat past g6's boundary. */
const MIN_LINE_SEC = 2.0;
/** no breath within this long of entering a line: the valve fires (rushed entry) */
const MAX_LINE_SEC = 6.0;
/** trailing silence on the last line that means the song is finished */
const DONE_SILENCE_SEC = 2.5;

export class LineMachine {
  private song: Song;
  /** flat syllable index at which each line (0..totalLines-1) starts */
  private lineStarts: number[];
  private totalLines: number;
  private curLine = 0;
  private done = false;

  private lastT = 0;
  private lineEntryT = 0;
  private pendingStartT = -1;
  private breathSinceCross = false;
  private runActive = false;
  private runStart = 0;
  private runEndT = 0;
  private runConsumed = false;
  private lastVoicedT = -1e9;
  /** false until a frame carries a voiced flag: without breath information the
   *  machine falls back to the classic hysteresis crossing (tools that feed it
   *  raw aligner states keep their old behaviour) */
  private sawVoiced = false;
  private pendingCount = 0;

  constructor(song: Song, _flat: FlatSyllable[]) {
    this.song = song;
    this.lineStarts = [];
    let idx = 0;
    for (const v of song.verses) {
      for (const l of v.lines) {
        this.lineStarts.push(idx);
        idx += l.syllables.length;
      }
    }
    this.totalLines = this.lineStarts.length;
  }

  update(state: LineMachineInput): LineState {
    const t = state.t ?? this.lastT;
    this.lastT = t;
    if (state.voiced !== undefined) this.sawVoiced = true;

    // -- breath tracking: unvoiced runs, each armed once at BREATH_SEC --
    if (state.voiced === true) {
      if (this.runActive) this.runEndT = t;
      this.runActive = false;
      this.runConsumed = false;
      this.lastVoicedT = t;
    } else if (state.voiced === false) {
      if (!this.runActive) {
        this.runActive = true;
        this.runStart = t;
        this.runConsumed = false;
      } else if (!this.runConsumed && t - this.runStart >= BREATH_SEC) {
        this.runConsumed = true;
        this.breathSinceCross = true;
      }
    }
    // a breath that could not fire a crossing goes stale BREATH_GRACE_SEC after
    // its run ends, so it can never fire the NEXT line's crossing instead
    if (this.breathSinceCross && !this.runActive && t - this.runEndT > BREATH_GRACE_SEC) {
      this.breathSinceCross = false;
    }

    // -- completion: last line displayed + trailing silence --
    if (this.curLine === this.totalLines - 1 && t - this.lastVoicedT >= DONE_SILENCE_SEC) {
      this.done = true;
    }

    // -- sequential crossing gate --
    const target = this.curLine + 1;
    if (target < this.totalLines) {
      const cursorInTarget = state.position >= (this.lineStarts[target] as number);
      if (!this.sawVoiced) {
        // fallback: no breath information -- classic hysteresis crossing
        if (cursorInTarget) this.pendingCount++;
        else this.pendingCount = 0;
        if (this.pendingCount >= 6) {
          this.curLine = target;
          this.lineEntryT = t;
          this.pendingCount = 0;
        }
      } else {
        if (cursorInTarget && this.pendingStartT < 0) this.pendingStartT = t;
        if (!cursorInTarget) this.pendingStartT = -1;
        const minTimeOk = t - this.lineEntryT >= MIN_LINE_SEC;
        const valveOk = cursorInTarget && t - this.lineEntryT >= MAX_LINE_SEC;
        if (minTimeOk && (this.breathSinceCross || valveOk) && this.pendingStartT >= 0) {
          this.curLine = target;
          this.lineEntryT = t;
          this.breathSinceCross = false;
          this.pendingStartT = -1;
        }
      }
    }

    const verse = Math.floor(this.curLine / 6);
    const linesInVerse = this.song.verses[verse]?.lines.length ?? 6;
    return {
      verse: Math.min(verse, this.song.verses.length - 1),
      line: Math.min(this.curLine % 6, linesInVerse - 1),
      done: this.done,
      rawPosition: state.position,
    };
  }

  reset(): void {
    this.curLine = 0;
    this.done = false;
    this.lastT = 0;
    this.lineEntryT = 0;
    this.pendingStartT = -1;
    this.breathSinceCross = false;
    this.runActive = false;
    this.runStart = 0;
    this.runEndT = 0;
    this.runConsumed = false;
    this.lastVoicedT = -1e9;
    this.sawVoiced = false;
    this.pendingCount = 0;
  }

  get totalVerses(): number {
    return this.song.verses.length;
  }
}
