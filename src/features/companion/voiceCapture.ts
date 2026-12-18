/**
 * Zero-drop Push-to-Talk audio capture for the Orbit Voice Companion.
 *
 * Key design choices (zero-drop pre-buffer + silent-mic diagnostics):
 * - Local 16 kHz PCM capture starts IMMEDIATELY on shortcut press into an
 *   in-memory chunk ring before any WebSocket finishes connecting.
 * - For `volcengine-speech` with streaming enabled, `speech_stream_start`
 *   connects in parallel; the moment the WS is ready, buffered PCM frames are
 *   flushed in order and live Chinese/English partial subtitles stream back.
 * - If streaming fails to connect or another transport (`ark-audio`,
 *   `openai-compat`, local whisper.cpp, or flash HTTP) is active, releasing
 *   the key encodes the exact captured PCM into a 16 kHz mono WAV and sends it
 *   through `transcribe_audio` — zero lost audio.
 */
import { Channel } from "@tauri-apps/api/core"
import { invoke } from "@/lib/native"
import { speechConfig, transcribeAudio } from "@/lib/rpc"

const TARGET_SAMPLE_RATE = 16_000
const CHUNK_SAMPLES = 1_600 // 100 ms @ 16 kHz
const SILENT_THRESHOLD = 0.008
const SILENT_AFTER_MS = 1_500

function rmsLevel(frame: Float32Array): number {
  if (!frame.length) return 0
  let sum = 0
  for (let i = 0; i < frame.length; i++) sum += frame[i] * frame[i]
  return Math.min(1, Math.sqrt(sum / frame.length) * 4)
}

function floatToPcm16(frame: Float32Array): Int16Array {
  const out = new Int16Array(frame.length)
  for (let i = 0; i < frame.length; i++) {
    const sample = Math.max(-1, Math.min(1, frame[i] ?? 0))
    out[i] = sample < 0 ? sample * 0x8000 : sample * 0x7fff
  }
  return out
}

type StreamEvent = {
  kind?: "ready" | "partial" | "final" | "error" | "closed"
  text?: string
  definite?: boolean
  message?: string
}

type CaptureCallbacks = {
  onLevel: (level: number) => void
  onPartial: (text: string) => void
  onSilent: (silent: boolean) => void
  onError: (message: string) => void
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = ""
  const step = 0x8000
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode(...bytes.subarray(i, i + step))
  }
  return btoa(binary)
}

/** Encodes concatenated 16 kHz mono signed-16-bit PCM chunks into a standard WAV buffer. */
export function encodePcm16Wav(chunks: readonly Int16Array[], sampleRate = TARGET_SAMPLE_RATE): Uint8Array {
  let totalSamples = 0
  for (const chunk of chunks) totalSamples += chunk.length
  const dataBytes = totalSamples * 2
  const buffer = new ArrayBuffer(44 + dataBytes)
  const view = new DataView(buffer)
  const writeStr = (offset: number, value: string) => {
    for (let i = 0; i < value.length; i++) view.setUint8(offset + i, value.charCodeAt(i))
  }
  writeStr(0, "RIFF")
  view.setUint32(4, 36 + dataBytes, true)
  writeStr(8, "WAVE")
  writeStr(12, "fmt ")
  view.setUint32(16, 16, true) // PCM fmt chunk size
  view.setUint16(20, 1, true) // PCM format
  view.setUint16(22, 1, true) // mono
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  writeStr(36, "data")
  view.setUint32(40, dataBytes, true)
  const out = new Int16Array(buffer, 44, totalSamples)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.length
  }
  return new Uint8Array(buffer)
}

function pcmChunkBase64(chunk: Int16Array): string {
  return bytesToBase64(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength))
}

export class CompanionVoiceCapture {
  private active = false
  private context: AudioContext | null = null
  private mediaStream: MediaStream | null = null
  private node: AudioWorkletNode | null = null
  private pcmChunks: Int16Array[] = []
  private pendingFrames: Int16Array[] = []
  private pendingScratch = new Int16Array(CHUNK_SAMPLES * 4)
  private pendingScratchLen = 0
  private streamingMode = false
  private streamReady = false
  private streamFailed = false
  private streamStarting: Promise<void> | null = null
  private latestPartial = ""
  private peakLevel = 0
  private startedAt = 0
  private silentReported = false
  private callbacks: CaptureCallbacks | null = null

  isRecording(): boolean {
    return this.active
  }

  async start(callbacks: CaptureCallbacks): Promise<void> {
    if (this.active) return
    this.active = true
    this.callbacks = callbacks
    this.pcmChunks = []
    this.pendingFrames = []
    this.pendingScratchLen = 0
    this.streamingMode = false
    this.streamReady = false
    this.streamFailed = false
    this.streamStarting = null
    this.latestPartial = ""
    this.peakLevel = 0
    this.startedAt = Date.now()
    this.silentReported = false

    const configPromise = speechConfig().catch(() => null)
    try {
      const media = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      })
      if (!this.active) {
        for (const track of media.getTracks()) track.stop()
        return
      }
      this.mediaStream = media
      const context = new AudioContext({ latencyHint: "interactive" })
      this.context = context
      await context.resume().catch(() => undefined)
      await context.audioWorklet.addModule(new URL("../voice/model/capture.worklet.js", import.meta.url).href)
      if (!this.active) {
        this.teardownAudio()
        return
      }
      const source = context.createMediaStreamSource(media)
      const worklet = new AudioWorkletNode(context, "orbit-capture")
      const silence = context.createGain()
      silence.gain.value = 0
      worklet.port.onmessage = (event: MessageEvent<Float32Array>) => {
        if (!this.active) return
        const frame = event.data
        if (!(frame instanceof Float32Array) || !frame.length) return
        const level = rmsLevel(frame)
        const samples = floatToPcm16(frame)
        if (level > this.peakLevel) this.peakLevel = level
        this.callbacks?.onLevel(level)
        if (!this.silentReported && Date.now() - this.startedAt >= SILENT_AFTER_MS && this.peakLevel < SILENT_THRESHOLD) {
          this.silentReported = true
          this.callbacks?.onSilent(true)
        } else if (this.silentReported && level >= SILENT_THRESHOLD) {
          this.silentReported = false
          this.callbacks?.onSilent(false)
        }
        this.ingestPcm(samples)
      }
      source.connect(worklet)
      worklet.connect(silence)
      silence.connect(context.destination)
      this.node = worklet
    } catch (error) {
      this.active = false
      this.teardownAudio()
      const msg = error instanceof Error ? error.message : String(error)
      throw new Error(/NotAllowed|Permission|Security/i.test(msg) ? "麦克风权限未开启，请在系统设置里允许 Orbit 使用麦克风。" : `无法启动麦克风：${msg}`)
    }

    const cfg = await configPromise
    if (!this.active) return

    // Launch Volcengine V3 streaming WS in parallel when configured; buffered
    // PCM frames recorded during handshake will flush automatically on ready.
    if (cfg && (cfg.transport === "volcengine-speech" || !cfg.transport) && cfg.streaming !== false && cfg.hasVolcSpeechKey !== false && cfg.hasCredential) {
      this.streamingMode = true
      this.streamStarting = this.openVolcStream()
    }
  }

  private async openVolcStream(): Promise<void> {
    try {
      const channel = new Channel<StreamEvent>()
      channel.onmessage = event => {
        if (event.kind === "partial" || event.kind === "final") {
          const text = (event.text ?? "").trim()
          if (text) {
            this.latestPartial = text
            this.callbacks?.onPartial(text)
          }
        } else if (event.kind === "error") {
          this.streamFailed = true
        }
      }
      await invoke("speech_stream_start", { onEvent: channel })
      if (!this.active) {
        void invoke("speech_stream_cancel").catch(() => undefined)
        return
      }
      this.streamReady = true
      // Flush all PCM chunks captured during handshake so the first syllable is never lost.
      for (const frame of this.pendingFrames.splice(0)) {
        void invoke("speech_stream_audio", { audioBase64: pcmChunkBase64(frame) }).catch(() => {
          this.streamFailed = true
        })
      }
    } catch {
      this.streamFailed = true
      this.streamingMode = false
      this.pendingFrames = []
    }
  }

  private ingestPcm(samples: Int16Array): void {
    this.pcmChunks.push(samples)
    let offset = 0
    while (offset < samples.length) {
      const space = this.pendingScratch.length - this.pendingScratchLen
      const take = Math.min(space, samples.length - offset)
      this.pendingScratch.set(samples.subarray(offset, offset + take), this.pendingScratchLen)
      this.pendingScratchLen += take
      offset += take
      while (this.pendingScratchLen >= CHUNK_SAMPLES) {
        const frame = this.pendingScratch.slice(0, CHUNK_SAMPLES)
        this.pendingScratch.copyWithin(0, CHUNK_SAMPLES, this.pendingScratchLen)
        this.pendingScratchLen -= CHUNK_SAMPLES
        this.dispatchFrame(frame)
      }
    }
  }

  private dispatchFrame(frame: Int16Array): void {
    if (this.streamFailed) return
    if (this.streamReady) {
      void invoke("speech_stream_audio", { audioBase64: pcmChunkBase64(frame) }).catch(() => {
        this.streamFailed = true
      })
    } else {
      // Keep up to ~4 seconds (40 frames) buffered while WS handshake completes.
      if (this.pendingFrames.length < 40) this.pendingFrames.push(frame)
    }
  }

  async finish(): Promise<{ text: string; noSpeech: boolean }> {
    if (!this.active) return { text: "", noSpeech: true }
    this.active = false
    // Flush trailing sub-chunk samples if any.
    if (this.pendingScratchLen > 0) {
      const tail = this.pendingScratch.slice(0, this.pendingScratchLen)
      this.pendingScratchLen = 0
      this.dispatchFrame(tail)
    }
    this.teardownAudio()
    this.callbacks?.onLevel(0)

    const recorded = this.pcmChunks
    const hadAudio = recorded.some(chunk => chunk.length > 0)
    if (!hadAudio) {
      if (this.streamingMode || this.streamReady) void invoke("speech_stream_cancel").catch(() => undefined)
      return { text: "", noSpeech: true }
    }

    // If streaming WS was active and healthy, finish it to get final punctuation & ITN.
    if (this.streamingMode && !this.streamFailed) {
      if (this.streamStarting) await this.streamStarting.catch(() => undefined)
      if (this.streamReady && !this.streamFailed) {
        try {
          const result = await invoke<{ text?: string; noSpeech?: boolean }>("speech_stream_finish")
          const finalText = (result?.text ?? this.latestPartial).trim()
          return { text: finalText, noSpeech: !finalText }
        } catch {
          // Fall through cleanly to single-shot Flash HTTP transcription with the exact same PCM!
        }
      }
    }

    // Single-shot fallback or primary HTTP backend (Volcengine Flash V3 / Ark Audio / OpenAI-compat / Whisper-local)
    const wavBytes = encodePcm16Wav(recorded, TARGET_SAMPLE_RATE)
    const result = await transcribeAudio(bytesToBase64(wavBytes), "audio/wav")
    const text = (result.text ?? "").trim()
    return { text, noSpeech: Boolean(result.noSpeech) || !text }
  }

  cancel(): void {
    this.active = false
    this.teardownAudio()
    this.pcmChunks = []
    this.pendingFrames = []
    this.callbacks?.onLevel(0)
    if (this.streamingMode || this.streamReady) {
      void invoke("speech_stream_cancel").catch(() => undefined)
    }
    this.streamingMode = false
    this.streamReady = false
  }

  private teardownAudio(): void {
    if (this.node) {
      this.node.port.onmessage = null
      try { this.node.disconnect() } catch { /* already disconnected */ }
      this.node = null
    }
    if (this.mediaStream) {
      for (const track of this.mediaStream.getTracks()) track.stop()
      this.mediaStream = null
    }
    if (this.context) {
      void this.context.close().catch(() => undefined)
      this.context = null
    }
  }
}
