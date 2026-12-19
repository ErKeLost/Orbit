/**
 * Energy VAD with adaptive noise floor, hangover, and steady-noise escape.
 *
 * Mirrors Freefall `audio/vad.py` (`EnergyVad` + fan/AC steady-noise escape
 * that resets on silence and drops pure-noise clips instead of sending them to STT).
 */

interface VadConfig {
  rate?: number;
  marginDb?: number;
  minDb?: number;
  startMs?: number;
  earlyPauseMs?: number;
  hangoverMs?: number;
  noiseEscapeMs?: number;
  noiseEscapeDb?: number;
  noiseSteadyDb?: number;
  maxUtteranceSec?: number;
}

interface VadEvent {
  kind: "start" | "early" | "end";
  pcm?: Int16Array;
}

export function rmsDbfsInt16(samples: Int16Array): number {
  if (samples.length === 0) return -120;
  let acc = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const x = samples[i];
    acc += x * x;
  }
  const mean = acc / samples.length;
  if (mean <= 0) return -120;
  return 20 * Math.log10(Math.sqrt(mean) / 32768);
}

export function float32ToInt16(input: Float32Array): Int16Array {
  const out = new Int16Array(input.length);
  for (let i = 0; i < input.length; i += 1) {
    const s = Math.max(-1, Math.min(1, input[i]));
    out[i] = s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff);
  }
  return out;
}

export function normalizedMicLevel(samples: Int16Array): number {
  const db = rmsDbfsInt16(samples);
  // Map -58 dBFS .. -14 dBFS -> 0..1
  return Math.max(0, Math.min(1, (db + 58) / 44));
}

/**
 * Checks whether a recorded PCM clip actually contains clear voice energy
 * (at least `minSpeechMs` worth of 30ms windows louder than `minDbfs`),
 * preventing silence / breath / key-click clips from reaching cloud STT.
 */
export function hasLoudSpeech(
  pcm: Int16Array,
  rate = 16_000,
  minDbfs = -44,
  minSpeechMs = 210,
): boolean {
  const step = Math.max(160, Math.round(rate * 0.03));
  let loudWindows = 0;
  const needed = Math.max(1, Math.ceil(minSpeechMs / 30));
  for (let i = 0; i < pcm.length; i += step) {
    const slice = pcm.subarray(i, Math.min(pcm.length, i + step));
    if (rmsDbfsInt16(slice) > minDbfs) {
      loudWindows += 1;
      if (loudWindows >= needed) return true;
    }
  }
  return false;
}

const NOISE_TAGS = /\[[^\]]*\]|\([^)]*\)|\*[^*]*\*|[♪♫]+/g;
const SILENCE_HALLUCINATIONS = new Set([
  "silence",
  "blank_audio",
  "empty",
  "none",
  "no speech",
  "nospeech",
  "null",
  "空",
  "空字符串",
  "无",
  "无人声",
  "静音",
  "没有声音",
  "无语音",
  "背景噪音",
  "噪音",
  "嗯",
  "啊",
  "哦",
  "呃",
  "额",
  "唉",
  "哼",
  "咳",
  "喂",
]);

/** Strips non-speech tags and silence hallucinations (e.g. "空。", "[SILENCE]", "嗯。"). */
export function cleanTranscript(text: string): string {
  const stripped = (text || "")
    .replace(NOISE_TAGS, " ")
    .replace(/^["'“”「」`]+|["'“”「」`]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();
  const bare = stripped
    .replace(/^[.,!?;:。，！？、…·\s]+|[.,!?;:。，！？、…·\s]+$/g, "")
    .trim();
  if (!bare) return "";
  if (SILENCE_HALLUCINATIONS.has(bare.toLowerCase())) return "";
  return stripped;
}

export class EnergyVad {
  readonly rate: number;
  readonly marginDb: number;
  readonly minDb: number;
  readonly startMs: number;
  readonly earlyPauseMs: number;
  readonly hangoverMs: number;
  readonly noiseEscapeMs: number;
  readonly noiseEscapeDb: number;
  readonly noiseSteadyDb: number;
  readonly maxUtteranceSec: number;

  noiseDb = -60;
  private voicedSamples = 0;
  private silentSamples = 0;
  private steadySamples = 0;
  private steadyLo = 0;
  private steadyHi = 0;
  private peakDb = -120;
  private active = false;
  private earlyFired = false;
  private chunks: Int16Array[] = [];
  private totalBufSamples = 0;
  private preRoll: Int16Array[] = [];

  constructor(cfg: VadConfig = {}) {
    this.rate = cfg.rate ?? 16_000;
    this.marginDb = cfg.marginDb ?? 12;
    this.minDb = cfg.minDb ?? -45;
    this.startMs = cfg.startMs ?? 80;
    this.earlyPauseMs = cfg.earlyPauseMs ?? 240;
    this.hangoverMs = cfg.hangoverMs ?? 420;
    this.noiseEscapeMs = cfg.noiseEscapeMs ?? 750;
    this.noiseEscapeDb = cfg.noiseEscapeDb ?? 10;
    this.noiseSteadyDb = cfg.noiseSteadyDb ?? 6;
    this.maxUtteranceSec = cfg.maxUtteranceSec ?? 18;
  }

  get isSpeaking(): boolean {
    return this.active;
  }

  reset() {
    this.voicedSamples = 0;
    this.silentSamples = 0;
    this.steadySamples = 0;
    this.peakDb = -120;
    this.active = false;
    this.earlyFired = false;
    this.chunks = [];
    this.totalBufSamples = 0;
    this.preRoll = [];
  }

  feed(pcm: Int16Array): VadEvent[] {
    if (pcm.length === 0) return [];
    const samples = pcm.length;
    const db = rmsDbfsInt16(pcm);
    const threshold = Math.max(this.minDb, this.noiseDb + this.marginDb);
    const voiced = db > threshold;

    if (!voiced && !this.active) {
      this.noiseDb = 0.95 * this.noiseDb + 0.05 * db;
    }

    const out: VadEvent[] = [];
    if (!this.active) {
      this.preRoll.push(pcm);
      if (this.preRoll.length > 14) this.preRoll.shift();
      this.voicedSamples = voiced ? this.voicedSamples + samples : 0;
      this.peakDb = voiced ? Math.max(this.peakDb, db) : -120;
      if (this.voicedSamples * 1000 >= this.startMs * this.rate) {
        this.active = true;
        this.silentSamples = 0;
        this.steadySamples = 0;
        this.chunks = [...this.preRoll];
        this.totalBufSamples = this.chunks.reduce((acc, c) => acc + c.length, 0);
        out.push({ kind: "start" });
      }
      return out;
    }

    this.chunks.push(pcm);
    this.totalBufSamples += samples;
    if (voiced) {
      this.peakDb = Math.max(this.peakDb, db);
      this.earlyFired = false;
    }
    this.silentSamples = voiced ? 0 : this.silentSamples + samples;
    this.trackSteady(db, voiced, samples);

    const escaped =
      this.noiseEscapeMs > 0 &&
      this.steadySamples * 1000 >= this.noiseEscapeMs * this.rate;
    if (escaped) {
      const hadRealSpeechPeak = this.peakDb > this.steadyHi + this.noiseEscapeDb;
      this.noiseDb = Math.max(this.noiseDb, this.steadyHi);
      if (!hadRealSpeechPeak) {
        // Pure steady fan/AC hum: raise noise floor and drop instead of sending noise to STT!
        this.reset();
        return out;
      }
    }

    const hitEnd =
      this.silentSamples * 1000 >= this.hangoverMs * this.rate ||
      escaped ||
      this.totalBufSamples / this.rate >= this.maxUtteranceSec;

    if (
      !hitEnd &&
      !voiced &&
      !this.earlyFired &&
      this.earlyPauseMs > 0 &&
      this.earlyPauseMs < this.hangoverMs &&
      this.silentSamples * 1000 >= this.earlyPauseMs * this.rate &&
      this.totalBufSamples >= 3_200
    ) {
      this.earlyFired = true;
      out.push({ kind: "early", pcm: concatInt16(this.chunks, this.totalBufSamples) });
    }

    if (hitEnd) {
      const merged = concatInt16(this.chunks, this.totalBufSamples);
      this.reset();
      out.push({ kind: "end", pcm: merged });
    }
    return out;
  }

  flush(): Int16Array | null {
    if (!this.active || this.totalBufSamples === 0) return null;
    const merged = concatInt16(this.chunks, this.totalBufSamples);
    this.reset();
    return merged;
  }

  private trackSteady(db: number, voiced: boolean, samples: number) {
    if (!voiced) {
      this.steadySamples = 0;
      return;
    }
    if (db > this.peakDb - this.noiseEscapeDb && this.peakDb > this.steadyHi + this.noiseEscapeDb) {
      this.steadySamples = 0;
      return;
    }
    if (this.steadySamples === 0) {
      this.steadyLo = db;
      this.steadyHi = db;
      this.steadySamples = samples;
      return;
    }
    const lo = Math.min(this.steadyLo, db);
    const hi = Math.max(this.steadyHi, db);
    if (hi - lo <= this.noiseSteadyDb) {
      this.steadyLo = lo;
      this.steadyHi = hi;
      this.steadySamples += samples;
    } else {
      this.steadyLo = db;
      this.steadyHi = db;
      this.steadySamples = samples;
    }
  }
}

function concatInt16(chunks: Int16Array[], totalLength?: number): Int16Array {
  const len = totalLength ?? chunks.reduce((acc, c) => acc + c.length, 0);
  const out = new Int16Array(len);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

export function encodeWavBase64(pcm: Int16Array, sampleRate = 16_000): string {
  const dataBytes = pcm.length * 2;
  const buf = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buf);
  const writeStr = (off: number, s: string) => {
    for (let i = 0; i < s.length; i += 1) view.setUint8(off + i, s.charCodeAt(i));
  };
  writeStr(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, "data");
  view.setUint32(40, dataBytes, true);
  new Int16Array(buf, 44).set(pcm);

  const bytes = new Uint8Array(buf);
  let binary = "";
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return btoa(binary);
}

export function int16ToBase64(pcm: Int16Array): string {
  const bytes = new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  let binary = "";
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return btoa(binary);
}
