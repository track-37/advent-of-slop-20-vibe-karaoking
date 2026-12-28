// Microphone capture -> frame-wise pitch. getUserMedia with all three browser
// DSP features OFF (noise suppression distorts sustained sung tones, AGC pumps
// between syllables and wrecks energy-based segmentation — see the feasibility
// report §5.2), then an AnalyserNode polled on requestAnimationFrame. The YIN
// detector is the shared, Node-testable one in pitch.ts.
//
// Main-thread polling (rather than an AudioWorklet) keeps the whole audio path
// dependency-free and unit-testable; the online DTW is tolerant of the
// display-refresh-cadence jitter this introduces.

import { yin, freqToMidi, midiToPc, type YinOptions } from './pitch.ts';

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
    this.analyser.fftSize = this.opt.fftSize ?? 2048;
    this.analyser.smoothingTimeConstant = 0;
    src.connect(this.analyser);
    this.buf = new Float32Array(this.analyser.fftSize);

    this.running = true;
    this.opt.onReady?.();
    const tick = (): void => {
      if (!this.running || !this.analyser || !this.buf || !this.ctx) return;
      this.analyser.getFloatTimeDomainData(this.buf);
      const pf = yin(this.buf, this.ctx.sampleRate, this.opt.yin);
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