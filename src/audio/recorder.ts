// Debug recorder: captures the raw mic samples the app actually processed plus a
// throttled timeline of the aligner's decisions (position, line, confidence, key),
// and exports them as one JSON file (timeline + a base64 16-bit WAV of the audio).
//
// This exists because screen-recording the app yields silent audio (the browser
// holds the mic, and over Bluetooth HFP the recorder is starved), so the only
// reliable way to see what the tracker heard is for the app to hand it over.

export interface TimelineEntry {
  /** seconds since the first recorded frame */
  t: number;
  /** detected pitch class 0-11, or null when unvoiced */
  pc: number | null;
  v: 0 | 1;
  c: number;
  /** aligner position (template syllable index) */
  p: number;
  /** 0-based verse / line the highlight was on */
  ve: number;
  li: number;
  cf: number;
}

const EXPORT_RATE = 16000;
const LOG_INTERVAL = 0.04;
const CHUNK = 0x8000;

export class MicRecorder {
  private chunks: Float32Array[] = [];
  private total = 0;
  private capSamples = Infinity;
  private lastLogT = -1;
  private firstT = -1;
  sampleRate = 0;
  audioCapped = false;
  timeline: TimelineEntry[] = [];

  constructor(private capSeconds = 120) {}

  /** Called per analysis frame with the live mic buffer (copied here). */
  record(samples: Float32Array, sampleRate: number): void {
    if (this.sampleRate === 0) {
      this.sampleRate = sampleRate;
      this.capSamples = sampleRate * this.capSeconds;
    }
    if (this.total >= this.capSamples) {
      this.audioCapped = true;
      return;
    }
    const keep = Math.min(samples.length, this.capSamples - this.total);
    this.chunks.push(samples.slice(0, keep));
    this.total += keep;
  }

  /** Called per analysis frame with the aligner + line state. */
  log(t: number, pc: number | null, voiced: boolean, clarity: number, pos: number, verse: number, line: number, conf: number): void {
    if (this.firstT < 0) this.firstT = t;
    const rel = t - this.firstT;
    if (rel - this.lastLogT < LOG_INTERVAL) return;
    this.lastLogT = rel;
    this.timeline.push({
      t: +rel.toFixed(3),
      pc,
      v: voiced ? 1 : 0,
      c: +clarity.toFixed(2),
      p: pos,
      ve: verse,
      li: line,
      cf: +conf.toFixed(2),
    });
  }

  get hasAudio(): boolean {
    return this.total > 0;
  }

  get audioSeconds(): number {
    return this.sampleRate ? this.total / this.sampleRate : 0;
  }

  /** Build the export payload and return it as a downloadable Blob. */
  exportBlob(songId: string): Blob {
    const all = new Float32Array(this.total);
    let o = 0;
    for (const c of this.chunks) {
      all.set(c, o);
      o += c.length;
    }
    const ds = downsample(all, this.sampleRate || EXPORT_RATE, EXPORT_RATE);
    const wav = encodeWav(ds, EXPORT_RATE);
    const payload = {
      meta: {
        song: songId,
        exportedAt: new Date().toISOString(),
        userAgent: navigator.userAgent,
        nativeSampleRate: this.sampleRate,
        nativeAudioSeconds: +this.audioSeconds.toFixed(2),
        audioCapped: this.audioCapped,
        audioExportSampleRate: EXPORT_RATE,
        audioExportSeconds: +(ds.length / EXPORT_RATE).toFixed(2),
        timelineEntries: this.timeline.length,
      },
      timeline: this.timeline,
      audio: { sampleRate: EXPORT_RATE, base64: toBase64(wav) },
    };
    return new Blob([JSON.stringify(payload)], { type: 'application/json' });
  }
}

export function downsample(src: Float32Array, srcRate: number, dstRate: number): Float32Array {
  if (srcRate === dstRate || src.length === 0) return src;
  const ratio = srcRate / dstRate;
  const outLen = Math.floor(src.length / ratio);
  const out = new Float32Array(outLen);
  for (let j = 0; j < outLen; j++) {
    const a = Math.floor(j * ratio);
    const b = Math.max(a + 1, Math.floor((j + 1) * ratio));
    let s = 0;
    for (let k = a; k < b; k++) s += src[k] as number;
    out[j] = s / (b - a);
  }
  return out;
}

function encodeWav(samples: Float32Array, sampleRate: number): Uint8Array {
  const buf = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(buf);
  const str = (o: number, s: string): void => {
    for (let i = 0; i < s.length; i++) view.setUint8(o + i, s.charCodeAt(i));
  };
  str(0, 'RIFF');
  view.setUint32(4, 36 + samples.length * 2, true);
  str(8, 'WAVE');
  str(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  str(36, 'data');
  view.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) {
    const v = Math.max(-1, Math.min(1, samples[i] as number));
    view.setInt16(44 + i * 2, v < 0 ? v * 32768 : v * 32767, true);
  }
  return new Uint8Array(buf);
}

function toBase64(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, Math.min(i + CHUNK, bytes.length))));
  }
  return btoa(bin);
}

export function downloadBlob(name: string, blob: Blob): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}