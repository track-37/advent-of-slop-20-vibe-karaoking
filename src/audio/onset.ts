// Syllable-onset detection for the singing voice.
//
// Research basis (see research/day20-onset.md): singing onsets are SOFT (long
// attacks), so spectral-flux-only detectors miss them (MIREX best F ~56%). The
// robust recipe is to fuse an energy envelope with the voiced/unvoiced state and
// use an ADAPTIVE threshold (median + MAD of recent derivatives) plus a
// min-interval debounce. Each detected onset = the start of a new syllable,
// which is the pacing signal a teleprompter needs; it does not depend on the
// (noisy) fundamental frequency, so it survives a poor pitch track.
//
// Pure and frame-based (no FFT): it consumes the per-frame rms + voiced flag the
// pitch stage already produces, keeping the whole audio path dependency-free.

export interface OnsetFrame {
  rms: number;
  voiced: boolean;
}

export interface OnsetOptions {
  /** minimum seconds between two onsets (debounce against consonant bursts) */
  minInterval?: number;
  /** adaptive threshold = median + riseK * MAD of recent energy derivatives */
  riseK?: number;
  /** absolute floor on the threshold so silence never triggers */
  minAbs?: number;
  /** energy-envelope smoothing (0..1, higher = slower) */
  smooth?: number;
  /** an attack must rise this multiple above the recent energy minimum; lower
   *  catches legato syllables that don't dip deeply (higher = stricter) */
  dipFactor?: number;
}

const DEFAULTS: Required<OnsetOptions> = {
  // Tuned against seven human-marked recordings (tools/score-gt.ts, production
  // path). The dip gate was relaxed (1.35 -> 1.15) so legato syllables that never
  // dip deeply still fire -- a strict gate made the tracker fall progressively
  // behind on a straight-through take (it missed ~18% of attacks). The debounce
  // was lengthened (0.09 -> 0.10) so the rapid-fire false onsets a loose dip
  // admits on dynamic/noisy recordings are suppressed. Together these cut the
  // mean line error on EVERY marked recording (no regressions), most sharply on
  // the straight-through take: 2.92s -> 1.07s.
  minInterval: 0.1,
  riseK: 1.5,
  minAbs: 0.003,
  smooth: 0.4,
  dipFactor: 1.15,
};

export class OnsetDetector {
  private opt: Required<OnsetOptions>;
  private ema = 0;
  private prev = 0;
  private hist: number[] = [];
  private win: number[] = [];
  private lastOnset = -1e9;

  constructor(opt: OnsetOptions = {}) {
    this.opt = { ...DEFAULTS, ...opt };
  }

  /** Feed one analysis frame; returns true when this frame starts a syllable. */
  push(f: OnsetFrame, tSec: number): boolean {
    const s = this.opt.smooth;
    this.ema = this.ema * s + f.rms * (1 - s);
    const deriv = this.ema - this.prev;
    this.prev = this.ema;

    this.hist.push(deriv);
    if (this.hist.length > 48) this.hist.shift();
    this.win.push(this.ema);
    if (this.win.length > 14) this.win.shift();

    // Robust adaptive threshold: median + riseK * median-absolute-deviation.
    const sorted = [...this.hist].sort((a, b) => a - b);
    const med = sorted[Math.floor(sorted.length / 2)] ?? 0;
    const devs = this.hist.map((d) => Math.abs(d - med)).sort((a, b) => a - b);
    const mad = devs[Math.floor(devs.length / 2)] ?? 0;
    const thr = Math.max(this.opt.minAbs, med + this.opt.riseK * mad);

    // A syllable attack rises from a recent trough (consonant / breath gap).
    // Vibrato swells and noise rise from a mid-level, so requiring the current
    // energy to sit meaningfully above the recent minimum rejects them (this is
    // what stopped the double-onsets and the post-singing tail fires).
    const recentMin = this.win.length ? Math.min(...this.win) : 0;
    const fromDip = this.ema > recentMin * this.opt.dipFactor;
    const rising = deriv > thr && this.ema > this.opt.minAbs;
    const onset = rising && fromDip && f.voiced && tSec - this.lastOnset >= this.opt.minInterval;
    if (onset) this.lastOnset = tSec;
    return onset;
  }

  reset(): void {
    this.ema = 0;
    this.prev = 0;
    this.hist = [];
    this.win = [];
    this.lastOnset = -1e9;
  }
}
