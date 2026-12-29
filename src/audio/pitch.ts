// Frame-wise fundamental-frequency estimation for singing voice.
//
// YIN (de Cheveigné & Kawahara 2002): difference function -> cumulative mean
// normalized difference (CMNDF) -> absolute-threshold valley pick -> parabolic
// interpolation. Pure function over a Float32Array so it is unit-testable in
// Node and runnable from an AudioWorklet or the main thread alike.
//
// Singing-specific choices:
//   - search range limited to the vocal fundamental band (70-1100 Hz),
//   - clarity gate from the CMNDF valley depth doubles as the voicing decision,
//   - an energy floor rejects breath/silence frames before any search.

export interface PitchFrame {
  /** fundamental frequency in Hz, or null when unvoiced */
  f0: number | null;
  voiced: boolean;
  /** 0..1, higher = more periodic / more confident */
  clarity: number;
  /** root-mean-square amplitude of the frame */
  rms: number;
}

export interface YinOptions {
  minFreq?: number;
  maxFreq?: number;
  /** CMNDF valley threshold; lower = stricter voicing */
  threshold?: number;
  /** RMS floor below which a frame is unvoiced regardless of periodicity */
  rmsFloor?: number;
}

const DEFAULTS: Required<YinOptions> = {
  minFreq: 60,
  maxFreq: 1100,
  threshold: 0.12,
  rmsFloor: 0.004,
};

export function yin(buf: Float32Array, sampleRate: number, opts: YinOptions = {}): PitchFrame {
  const o = { ...DEFAULTS, ...opts };
  const n = buf.length;

  // Energy gate first: silence/breath frames never reach the search.
  let sumSq = 0;
  for (let i = 0; i < n; i++) {
    const x = buf[i] as number;
    sumSq += x * x;
  }
  const rms = Math.sqrt(sumSq / n);
  if (rms < o.rmsFloor) {
    return { f0: null, voiced: false, clarity: 0, rms };
  }

  const tauMin = Math.max(2, Math.floor(sampleRate / o.maxFreq));
  const tauMax = Math.min(Math.floor(sampleRate / o.minFreq), Math.floor(n / 2));
  if (tauMax <= tauMin + 1) {
    return { f0: null, voiced: false, clarity: 0, rms };
  }

  // Difference function d(tau) = sum_i (x[i] - x[i+tau])^2, for tau in [1, tauMax].
  // The cumulative mean below needs every lag from 1, so we compute the full range.
  const diff = new Float32Array(tauMax + 1);
  for (let tau = 1; tau <= tauMax; tau++) {
    let sum = 0;
    const lim = n - tau;
    for (let i = 0; i < lim; i++) {
      const d = (buf[i] as number) - (buf[i + tau] as number);
      sum += d * d;
    }
    diff[tau] = sum;
  }

  // Cumulative mean normalized difference.
  const cmndf = new Float32Array(tauMax + 1);
  cmndf[0] = 1;
  let running = 0;
  for (let tau = 1; tau <= tauMax; tau++) {
    running += diff[tau] as number;
    cmndf[tau] = running > 0 ? ((diff[tau] as number) * tau) / running : 1;
  }

  // Absolute threshold: first valley below the threshold, walked down to its
  // local minimum. This is what rejects octave errors better than a raw argmin.
  let bestTau = -1;
  for (let tau = tauMin; tau <= tauMax; tau++) {
    if ((cmndf[tau] as number) < o.threshold) {
      while (tau + 1 <= tauMax && (cmndf[tau + 1] as number) < (cmndf[tau] as number)) {
        tau++;
      }
      bestTau = tau;
      break;
    }
  }

  let valleyDepth = 1;
  if (bestTau < 0) {
    // No valley under threshold: fall back to the global minimum if it is at
    // least plausibly periodic, else mark unvoiced.
    let minVal = Infinity;
    for (let tau = tauMin; tau <= tauMax; tau++) {
      const v = cmndf[tau] as number;
      if (v < minVal) {
        minVal = v;
        bestTau = tau;
      }
    }
    valleyDepth = minVal;
    if (minVal > o.threshold * 2.5) {
      return { f0: null, voiced: false, clarity: Math.max(0, 1 - minVal), rms };
    }
  } else {
    valleyDepth = cmndf[bestTau] as number;
  }

  // Parabolic interpolation around the valley for sub-sample period precision.
  let tauBest = bestTau;
  if (bestTau > tauMin && bestTau < tauMax) {
    const s0 = cmndf[bestTau - 1] as number;
    const s1 = cmndf[bestTau] as number;
    const s2 = cmndf[bestTau + 1] as number;
    const denom = s0 + s2 - 2 * s1;
    if (denom !== 0) {
      const shift = (0.5 * (s0 - s2)) / denom;
      if (Math.abs(shift) < 1) tauBest = bestTau + shift;
    }
  }

  const f0 = sampleRate / tauBest;
  if (f0 < o.minFreq * 0.9 || f0 > o.maxFreq * 1.1) {
    return { f0: null, voiced: false, clarity: Math.max(0, 1 - valleyDepth), rms };
  }
  const clarity = Math.max(0, Math.min(1, 1 - valleyDepth));
  return { f0, voiced: true, clarity, rms };
}

/**
 * One-pole high-pass (DC/rumble removal) applied per analysis window. Real mic
 * captures carry handling/ HVAC/ Bluetooth low-frequency rumble (30-100 Hz) that
 * sits under or inside the vocal fundamental band and wrecks periodicity; this
 * strips it before YIN. State is reset per window, which is fine because the
 * filter settles in a few ms inside a ~40 ms window.
 */
export function highpassFrame(buf: Float32Array, sampleRate: number, cutoff = 50): Float32Array {
  const out = new Float32Array(buf.length);
  const rc = 1 / (2 * Math.PI * cutoff);
  const a = rc / (rc + 1 / sampleRate);
  let prevX = 0;
  let prevY = 0;
  for (let i = 0; i < buf.length; i++) {
    const x = buf[i] as number;
    const y = a * (prevY + x - prevX);
    out[i] = y;
    prevX = x;
    prevY = y;
  }
  return out;
}

/** Quantize a frequency to the nearest semitone; returns MIDI note number or null. */
export function freqToMidi(f0: number | null): number | null {
  if (f0 === null || f0 <= 0) return null;
  return Math.round(69 + 12 * Math.log2(f0 / 440));
}

/** MIDI note number -> pitch class 0-11 (C=0). */
export function midiToPc(midi: number): number {
  return ((midi % 12) + 12) % 12;
}