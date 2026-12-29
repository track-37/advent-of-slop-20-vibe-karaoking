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
}

const DEFAULTS: Required<OnsetOptions> = {
  // Tuned against human-marked ground truth (tools/tune.ts, four recordings):
  // a shorter debounce and this threshold caught fast/soft syllable attacks the
  // stricter settings missed, which was the tracker falling progressively behind.
  minInterval: 0.09,
  riseK: 2.0,
  minAbs: 0.003,
  smooth: 0.4,
};

export class OnsetDetector {
  private opt: Required<OnsetOptions>;
  private ema = 0;
  private prev = 0;
  private hist: number[] = [];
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

    // Robust adaptive threshold: median + riseK * median-absolute-deviation.
    const sorted = [...this.hist].sort((a, b) => a - b);
    const med = sorted[Math.floor(sorted.length / 2)] ?? 0;
    const devs = this.hist.map((d) => Math.abs(d - med)).sort((a, b) => a - b);
    const mad = devs[Math.floor(devs.length / 2)] ?? 0;
    const thr = Math.max(this.opt.minAbs, med + this.opt.riseK * mad);

    const rising = deriv > thr && this.ema > this.opt.minAbs;
    const onset = rising && f.voiced && tSec - this.lastOnset >= this.opt.minInterval;
    if (onset) this.lastOnset = tSec;
    return onset;
  }

  reset(): void {
    this.ema = 0;
    this.prev = 0;
    this.hist = [];
    this.lastOnset = -1e9;
  }
}
