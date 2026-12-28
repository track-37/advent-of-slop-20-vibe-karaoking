// The lyric display: current line in white, the next two upcoming lines in
// gray below, scrolling as the singer advances. A gentle roll-up animation plays
// on every line change so the advance reads as continuous motion, not a cut.

export interface PromptLine {
  verse: number; // 1-based
  line: number; // 0-based within the verse
  text: string;
}

export class Teleprompter {
  private root: HTMLElement;
  private verseTag: HTMLElement;
  private currentEl: HTMLElement;
  private nextEls: HTMLElement[];
  private lines: PromptLine[];
  private shownIndex = -1;
  private shownVerse = -1;

  constructor(root: HTMLElement, lines: PromptLine[]) {
    this.lines = lines;
    this.root = root;
    root.classList.add('prompter');

    this.verseTag = document.createElement('div');
    this.verseTag.className = 'verse-tag';
    this.verseTag.textContent = '';

    this.currentEl = document.createElement('div');
    this.currentEl.className = 'line current';

    const nextWrap = document.createElement('div');
    nextWrap.className = 'upcoming';
    this.nextEls = [0, 1].map(() => {
      const el = document.createElement('div');
      el.className = 'line next';
      nextWrap.appendChild(el);
      return el;
    });

    root.append(this.verseTag, this.currentEl, nextWrap);
  }

  /** global index of the first line of each verse, for the verse tag */
  private verseStarts: number[] = [];

  setVerseStarts(starts: number[]): void {
    this.verseStarts = starts;
  }

  /** Show the window centred on `index` (global line index). */
  show(index: number): void {
    if (index === this.shownIndex) return;
    const first = this.shownIndex === -1;
    this.shownIndex = index;

    const cur = this.lines[index];
    if (!cur) return;

    // verse tag: which verse are we in?
    let v = 1;
    for (let i = 0; i < this.verseStarts.length; i++) {
      if (index >= (this.verseStarts[i] ?? 0)) v = i + 1;
    }
    if (v !== this.shownVerse) {
      this.shownVerse = v;
      this.verseTag.textContent = `Verse ${v}`;
      this.verseTag.classList.remove('pop');
      void this.verseTag.offsetWidth; // restart the animation
      this.verseTag.classList.add('pop');
    }

    this.currentEl.textContent = cur.text;
    for (let k = 0; k < this.nextEls.length; k++) {
      const nl = this.lines[index + 1 + k];
      const el = this.nextEls[k];
      if (el === undefined) continue;
      el.textContent = nl ? nl.text : '';
      el.classList.toggle('empty', !nl);
    }

    if (!first) {
      // roll-up: slide the whole window up a touch and fade in
      this.root.classList.remove('rolling');
      void this.root.offsetWidth;
      this.root.classList.add('rolling');
    }
    this.currentEl.classList.remove('emphasis');
    void this.currentEl.offsetWidth;
    this.currentEl.classList.add('emphasis');
  }

  /** Dim everything (before singing starts / after finishing). */
  setDimmed(dimmed: boolean): void {
    this.root.classList.toggle('dimmed', dimmed);
  }
}