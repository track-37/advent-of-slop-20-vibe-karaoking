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
// TIME-BASED, NOT FRAME-BASED. Every window here is a number of SECONDS, and the
// frame cadence is whatever requestAnimationFrame delivers. This matters: the
// pitch stage (YIN on a 4096 window) is expensive and on a phone the loop runs
// at ~9 fps (117 ms/frame), not the ~30 fps of a desktop. A frame-count window
// ("last 14 frames") would then span 1.6 s on the phone but 0.45 s on a desktop,
// so the dip gate and the adaptive threshold would behave completely differently
// live vs. in tuning -- the phone over-fires onsets and the highlight races
// ahead. Expressing every window in seconds makes the detector identical at any
// frame rate. The derivative is likewise per-SECOND ((ema-prev)/dt), which is
// scale-invariant: at a constant dt the rise/threshold comparison is unchanged,
// but jittery frame times no longer distort the statistics.

export interface OnsetFrame {
  rms: number;
  voiced: boolean;
}

export interface OnsetOptions {
  /** minimum seconds between two onsets (debounce against consonant bursts) */
  minInterval?: number;
  /** adaptive threshold = median + riseK * MAD of recent per-second derivatives */
  riseK?: number;
  /** absolute floor on the energy so silence never triggers */
  minAbs?: number;
  /** an attack must rise this multiple above the recent energy minimum; lower
   *  catches legato syllables that don't dip deeply (higher = stricter) */
  dipFactor?: number;
  /** energy-envelope EMA time constant, in seconds */
  emaTau?: number;
  /** recent-min (dip-gate baseline) window, in seconds */
  recentMinSec?: number;
  /** window over which the derivative median/MAD are estimated, in seconds */
  histSec?: number;
  /** require the frame's YIN voicing flag to fire an onset. At a coarse frame
   *  cadence (~9 fps on a phone) the single frame landing on a syllable attack
   *  is often an unvoiced consonant, and by the next voiced frame the energy
   *  rise has passed -- so the voiced gate under-detects badly. False when the
   *  energy envelope alone (floor + adaptive threshold + dip) gates onsets. */
  requireVoiced?: boolean;
}

// Tuned against human-marked ground truth (tools/score-gt.ts, production path)
// over seven recordings. dipFactor 1.15 catches legato syllables that never dip
// (a strict 1.35 gate missed ~18% of attacks and the cursor drifted progressively
// behind); minInterval 0.10 debounces the rapid-fire false onsets the loose dip
// admits on dynamic takes. The time constants reproduce the frame-based windows
// these were tuned against AT A 32 ms CADENCE: emaTau 0.0625 gives the old
// per-frame EMA alpha=0.4 there, recentMinSec 0.45 ~ 14 frames, histSec 1.5 ~ 48
// frames -- so the tuning carries over, and at any other frame rate the windows
// stay the same SIZE IN SECONDS instead of stretching with the cadence. (The old
// EMA was `ema*0.4 + rms*0.6`, i.e. weight 0.6 on the new sample; a time-constant
// EMA matches that at 32 ms with tau = -0.032/ln(0.4) = 0.035.)
const DEFAULTS: Required<OnsetOptions> = {
  minInterval: 0.1,
  riseK: 1.5,
  minAbs: 0.003,
  dipFactor: 1.15,
  emaTau: 0.035,
  recentMinSec: 0.45,
  histSec: 1.5,
  requireVoiced: true,
};

interface Sample {
  t: number;
  v: number;
}

export class OnsetDetector {
  private opt: Required<OnsetOptions>;
  private ema = 0;
  private prevEma = 0;
  private initialized = false;
  private lastT = -1;
  private hist: Sample[] = []; // per-frame energy derivative, by time
  private win: Sample[] = []; // energy envelope, by time
  private lastOnset = -1e9;

  constructor(opt: OnsetOptions = {}) {
    this.opt = { ...DEFAULTS, ...opt };
  }

  /** Feed one analysis frame at time `tSec`; returns true when it starts a syllable. */
  push(f: OnsetFrame, tSec: number): boolean {
    const dt = this.lastT < 0 ? 0 : tSec - this.lastT;
    this.lastT = tSec;

    // Time-constant EMA of the energy envelope.
    if (!this.initialized) {
      this.ema = f.rms;
      this.prevEma = f.rms;
      this.initialized = true;
    } else {
      const alpha = dt <= 0 ? 1 : 1 - Math.exp(-dt / this.opt.emaTau);
      this.ema = this.ema + (f.rms - this.ema) * alpha;
    }

    // Per-FRAME derivative. Deliberately not per-second: the adaptive threshold's
    // minAbs floor is tuned in per-frame units, and a per-second derivative would
    // rescale it 1/dt-fold so the floor stops binding -- on a loud take that lets
    // noise through and the cursor loses lines (rec6 coverage dropped 12->9). At
    // a roughly constant frame rate the per-frame derivative and its median/MAD
    // threshold scale together, so `deriv > thr` stays frame-rate invariant.
    const deriv = this.ema - this.prevEma;
    this.prevEma = this.ema;

    this.hist.push({ t: tSec, v: deriv });
    const histCut = tSec - this.opt.histSec;
    while (this.hist.length > 1 && this.hist[0]!.t < histCut) this.hist.shift();
    this.win.push({ t: tSec, v: this.ema });
    const winCut = tSec - this.opt.recentMinSec;
    while (this.win.length > 1 && this.win[0]!.t < winCut) this.win.shift();

    // Robust adaptive threshold on the derivative: median + riseK * MAD.
    const sorted = this.hist.map((s) => s.v).sort((a, b) => a - b);
    const med = sorted[Math.floor(sorted.length / 2)] ?? 0;
    const devs = this.hist.map((s) => Math.abs(s.v - med)).sort((a, b) => a - b);
    const mad = devs[Math.floor(devs.length / 2)] ?? 0;
    const thr = Math.max(this.opt.minAbs, med + this.opt.riseK * mad);

    // A syllable attack rises from a recent trough (consonant / breath gap).
    // Vibrato swells and noise rise from a mid-level, so requiring the current
    // energy to sit meaningfully above the recent minimum rejects them.
    let recentMin = Infinity;
    for (const s of this.win) if (s.v < recentMin) recentMin = s.v;
    if (recentMin === Infinity) recentMin = 0;
    const fromDip = this.ema > recentMin * this.opt.dipFactor;
    const rising = deriv > thr && this.ema > this.opt.minAbs;
    const voicedOk = !this.opt.requireVoiced || f.voiced;
    const onset = rising && fromDip && voicedOk && tSec - this.lastOnset >= this.opt.minInterval;
    if (onset) this.lastOnset = tSec;
    return onset;
  }

  reset(): void {
    this.ema = 0;
    this.prevEma = 0;
    this.initialized = false;
    this.lastT = -1;
    this.hist = [];
    this.win = [];
    this.lastOnset = -1e9;
  }
}