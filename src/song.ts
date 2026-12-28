// Song template types + flattening. A template is generated offline from an
// Open Hymnal ABC file by tools/make-template.py (see README). The aligner
// matches a live singer against the flattened syllable stream.

export interface Syllable {
  text: string;
  /** pitch class 0-11 (C=0), key signature applied */
  pc: number;
  /** duration in default-note units */
  beats: number;
}

export interface Line {
  text: string;
  syllables: Syllable[];
}

export interface Verse {
  number: number;
  lines: Line[];
}

export interface Song {
  id: string;
  title: string;
  tune: string | null;
  key: string | null;
  meter: number[] | null;
  timeSignature: string | null;
  tempo: number | null;
  source: string;
  verses: Verse[];
}

/** One syllable in the global stream the aligner walks through. */
export interface FlatSyllable {
  pc: number;
  beats: number;
  text: string;
  /** 1-based verse number */
  verse: number;
  /** 0-based line index within the verse */
  line: number;
  /** global syllable index across all verses */
  index: number;
}

export function flatten(song: Song): FlatSyllable[] {
  const out: FlatSyllable[] = [];
  for (const v of song.verses) {
    v.lines.forEach((line, li) => {
      for (const s of line.syllables) {
        out.push({
          pc: s.pc,
          beats: s.beats,
          text: s.text,
          verse: v.number,
          line: li,
          index: out.length,
        });
      }
    });
  }
  return out;
}

/** Total number of lines (verse-major) for UI scrolling. */
export function lineCount(song: Song): number {
  return song.verses.reduce((n, v) => n + v.lines.length, 0);
}

const LETTER_PC: Record<string, number> = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };

/** "D" -> 2, "F#" -> 6, "Bb" -> 10; null/unknown -> 0. */
export function keyToPc(key: string | null): number {
  if (key === null) return 0;
  const s = key.trim();
  const letter = (s[0] ?? 'C').toUpperCase();
  let pc = LETTER_PC[letter] ?? 0;
  if (s.includes('#')) pc += 1;
  if (s.includes('b')) pc -= 1;
  return ((pc % 12) + 12) % 12;
}