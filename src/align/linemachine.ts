// Turns the aligner's raw syllable position into a stable (verse, line)
// highlight. The raw DTW position jitters frame-to-frame; the highlight must
// not. A line only changes after the raw position has sat in the new line for
// a sustained number of frames (hysteresis), which is what makes line-level
// tracking feasible where word-level would be flaky.

import type { FlatSyllable, Song } from '../song.ts';
import type { AlignState } from './aligner.ts';

export interface LineState {
  /** 0-based verse index */
  verse: number;
  /** 0-based line index within the verse */
  line: number;
  /** true once the last line of the last verse has been reached */
  done: boolean;
  /** raw (un-hysteresed) position, for the debug overlay */
  rawPosition: number;
}

export class LineMachine {
  private flat: FlatSyllable[];
  private song: Song;
  /** consecutive frames the raw position has been in a candidate line */
  private pendingVerse = -1;
  private pendingLine = -1;
  private pendingCount = 0;
  private curVerse = 0;
  private curLine = 0;
  private hystFrames: number;
  private done = false;

  constructor(song: Song, flat: FlatSyllable[], hystFrames = 6) {
    this.song = song;
    this.flat = flat;
    this.hystFrames = hystFrames;
  }

  private locate(index: number): { verse: number; line: number } {
    const s = this.flat[Math.max(0, Math.min(this.flat.length - 1, index))];
    if (!s) return { verse: 0, line: 0 };
    return { verse: s.verse - 1, line: s.line };
  }

  update(state: AlignState): LineState {
    if (state.done) {
      this.done = true;
    }
    const { verse, line } = this.locate(state.position);

    if (verse === this.curVerse && line === this.curLine) {
      // settled on the current line: reset any pending candidate
      this.pendingVerse = -1;
      this.pendingLine = -1;
      this.pendingCount = 0;
    } else if (verse === this.pendingVerse && line === this.pendingLine) {
      this.pendingCount++;
      if (this.pendingCount >= this.hystFrames) {
        this.curVerse = verse;
        this.curLine = line;
        this.pendingCount = 0;
        this.pendingVerse = -1;
        this.pendingLine = -1;
      }
    } else {
      this.pendingVerse = verse;
      this.pendingLine = line;
      this.pendingCount = 1;
    }

    return {
      verse: this.curVerse,
      line: this.curLine,
      done: this.done,
      rawPosition: state.position,
    };
  }

  reset(): void {
    this.curVerse = 0;
    this.curLine = 0;
    this.pendingVerse = -1;
    this.pendingLine = -1;
    this.pendingCount = 0;
    this.done = false;
  }

  get totalVerses(): number {
    return this.song.verses.length;
  }
}