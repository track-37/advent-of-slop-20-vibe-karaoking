// Microphone capture -> frame-wise pitch. getUserMedia with all three browser
// DSP features OFF (noise suppression distorts sustained sung tones, AGC pumps
// between syllables and wrecks energy-based segmentation — see the feasibility
// report §5.2), then an AnalyserNode polled on requestAnimationFrame. The YIN
// detector is the shared, Node-testable one in pitch.ts.
//
// Main-thread polling (rather than an AudioWorklet) keeps the whole audio path
// dependency-free and unit-testable; the online DTW is tolerant of the
// display-refresh-cadence jitter this introduces.

import { yin, highpassFrame, freqToMidi, midiToPc, type YinOptions } from './pitch.ts';

export interface AudioFrame {
  f0: number | null;
  /** pitch class 0-11, or null when unvoiced */
  pc: number | null;
  voiced: boolean;
  clarity: number;
  rms: number;
}

export interface CaptureOptions {
  fftSize?: number;
  yin?: YinOptions;
  onFrame: (frame: AudioFrame) => void;
  /** called each tick with the live mic buffer (callers must copy if they keep it) */
  onSamples?: (samples: Float32Array, sampleRate: number) => void;
  /** called once the mic is live and the analysis loop is running */
  onReady?: () => void;
  onError?: (err: unknown) => void;
}

export class MicCapture {
  private ctx: AudioContext | null = null;
  private analyser: AnalyserNode | null = null;
  private stream: MediaStream | null = null;
  private buf: Float32Array<ArrayBuffer> | null = null;
  private rafId = 0;
  private running = false;
  private lastSampleT = -1;
  private opt: CaptureOptions;

  constructor(opt: CaptureOptions) {
    this.opt = opt;
  }

  async start(): Promise<void> {
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
        },
      });
    } catch (err) {
      this.opt.onError?.(err);
      throw err;
    }

    const Ctx: typeof AudioContext =
      window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    this.ctx = new Ctx();
    if (this.ctx.state === 'suspended') {
      await this.ctx.resume().catch(() => undefined);
    }
    const src = this.ctx.createMediaStreamSource(this.stream);
    this.analyser = this.ctx.createAnalyser();
    // 4096 @ 48k = ~85ms: a low singing fundamental (70-160Hz) needs several
    // periods per window for YIN's autocorrelation to lock; 2048 (42ms) is only
    // ~3 periods at 74Hz and wobbles on a moving melody.
    this.analyser.fftSize = this.opt.fftSize ?? 4096;
    this.analyser.smoothingTimeConstant = 0;
    src.connect(this.analyser);
    this.buf = new Float32Array(this.analyser.fftSize);

    this.running = true;
    this.lastSampleT = -1;
    this.opt.onReady?.();
    const tick = (): void => {
      if (!this.running || !this.analyser || !this.buf || !this.ctx) return;
      this.analyser.getFloatTimeDomainData(this.buf);
      // Hand the recorder only the samples that are NEW since the last tick, so
      // the exported stream is continuous rather than a stack of overlapping
      // windows (which would come out time-compressed).
      const nowS = this.ctx.currentTime;
      let elapsed = this.lastSampleT < 0 ? this.buf.length : Math.round((nowS - this.lastSampleT) * this.ctx.sampleRate);
      this.lastSampleT = nowS;
      elapsed = Math.max(1, Math.min(elapsed, this.buf.length));
      this.opt.onSamples?.(this.buf.subarray(this.buf.length - elapsed), this.ctx.sampleRate);
      // high-pass the window before pitch detection (rumble removal); the
      // recorder above still gets the raw signal.
      const pf = yin(highpassFrame(this.buf, this.ctx.sampleRate), this.ctx.sampleRate, this.opt.yin);
      const midi = freqToMidi(pf.f0);
      this.opt.onFrame({
        f0: pf.f0,
        pc: midi === null ? null : midiToPc(midi),
        voiced: pf.voiced,
        clarity: pf.clarity,
        rms: pf.rms,
      });
      this.rafId = requestAnimationFrame(tick);
    };
    this.rafId = requestAnimationFrame(tick);
  }

  stop(): void {
    this.running = false;
    cancelAnimationFrame(this.rafId);
    if (this.stream) {
      for (const t of this.stream.getTracks()) t.stop();
      this.stream = null;
    }
    if (this.ctx && this.ctx.state !== 'closed') {
      void this.ctx.close().catch(() => undefined);
    }
    this.ctx = null;
    this.analyser = null;
  }
}