/**
 * Companion controller: the side that acts.
 *
 * One instance lives in the main window for as long as the app does. It owns:
 * - Global shortcuts (push-to-talk & kill switch)
 * - Default Push-to-Talk STT capture (Volcengine Seed-ASR V3 streaming/flash,
 *   Volcengine Ark multimodal audio, or OpenAI-compatible / local Whisper)
 * - Optional legacy Rime Prism full-duplex call following
 * - Fast local routing for spoken confirmations ("可以" / "不要"), stops, and mode switches
 * - Session-scoped Computer Use override so global `computerUseEnabled: false`
 *   never turns off `gui_task` on the Companion session
 * - Optional concise TTS replies (Volcengine Seed-TTS V3 or macOS native `say`)
 * - Folding `gui_task` progress events into Orbit Logo overlay frames
 */
import { isTauri } from "@tauri-apps/api/core"
import { emitTo, listen } from "@tauri-apps/api/event"
import { isRegistered, register, unregister } from "@tauri-apps/plugin-global-shortcut"
import { invoke } from "@/lib/native"
import { persistState } from "@/lib/persistent"
import {
  answerDialog,
  connect,
  connections,
  connectionSnapshot,
  request,
  sendPrompt,
  setSessionComputerUseOverride,
  speakSpeech,
  stopSpeechSpeak,
  subscribeSessionEvents,
  syncComputerUseMode,
} from "@/lib/rpc"
import { useWorkspace } from "@/lib/store"
import { voiceCall } from "@/features/voice/model/call"
import { voiceBinding } from "@/features/voice/model/binding"
import { lastAssistantText } from "@/features/voice/model/desk"
import {
  COMPANION_ACTION_EVENT,
  COMPANION_KILL_EVENT,
  COMPANION_KILL_SHORTCUT,
  COMPANION_LABEL,
  COMPANION_MODE_KEY,
  COMPANION_READY_EVENT,
  COMPANION_STATE_EVENT,
  DEFAULT_COMPANION_TALK_SHORTCUT,
  MODE_LABEL,
  actionFromPayload,
  buildFrame,
  companionModeCommand,
  lastConfirmDialog,
  readCompanionMode,
  readCompanionTalkShortcut,
  readCompanionVoiceEngine,
  runActive,
  shouldShowOverlay,
  talkStep,
  writeCompanionMode,
  type CompanionMode,
  type CompanionVoiceStatus,
} from "./model/bridge"
import { reduceCompanionEvent, initialCompanionState, type CompanionState } from "./model/intents"
import { overlayRect, rectChanged, type Rect } from "./model/geometry"
import { routeCompanionUtterance } from "./model/router"
import { CompanionVoiceCapture } from "./voiceCapture"

/** How long the result stays on screen after a run ends. */
const HIDE_DELAY_MS = 4_000
/** How often the Rime bound session is looked for while a legacy call is opening. */
const ATTACH_POLL_MS = 150
/** Give up attaching after this long. */
const ATTACH_TIMEOUT_MS = 8_000

const idleVoice = (): CompanionVoiceStatus => ({
  engine: readCompanionVoiceEngine(),
  status: "idle",
  transcript: "",
  error: null,
  silent: false,
})

class CompanionController {
  private state: CompanionState = initialCompanionState()
  private mode: CompanionMode = readCompanionMode()
  private voice: CompanionVoiceStatus = idleVoice()
  private micLevel = 0
  private capture = new CompanionVoiceCapture()
  private connectionId: string | null = null
  private unsubscribeSession: (() => void) | null = null
  private overlayRect: Rect | null = null
  private shown = false
  private hideTimer: ReturnType<typeof setTimeout> | null = null
  private attachTimer: ReturnType<typeof setInterval> | null = null
  private demoTimers: Array<ReturnType<typeof setTimeout>> = []
  private attachStartedAt = 0
  /** True once the Esc×2 tap is live, so the overlay can say so. */
  private escX2 = false
  private disposed = false
  private cleanups: Array<() => void> = []
  private ttsAudio: HTMLAudioElement | null = null
  private ttsToken = 0
  /** True when the current turn on `connectionId` was dispatched by Companion STT. */
  private awaitingTurnSpeech = false

  constructor() {
    this.installShortcuts()
    void listen(COMPANION_ACTION_EVENT, event => {
      const action = actionFromPayload(event.payload)
      if (action) this.handle(action)
    }).then(stop => this.untilDisposed(stop)).catch(() => undefined)
    void listen(COMPANION_READY_EVENT, () => {
      this.publish()
    }).then(stop => this.untilDisposed(stop)).catch(() => undefined)
    // The kill switch lives in Rust, on its own event tap; it reaches us as an event.
    void listen(COMPANION_KILL_EVENT, () => this.stop()).then(stop => this.untilDisposed(stop)).catch(() => undefined)
    // Esc×2 needs Input Monitoring; without it the watch reports false and the
    // stop shortcut and the overlay's button still work.
    void invoke<{ watching: boolean; permission: boolean }>("companion_escape_watch", { enabled: true })
      .then(status => {
        this.escX2 = Boolean(status?.watching)
        this.publish()
      })
      .catch(() => undefined)
    if (typeof window !== "undefined") {
      const onSettled = (event: Event) => this.onTurnSettled(event)
      window.addEventListener("orbit-turn-settled", onSettled)
      this.untilDisposed(() => window.removeEventListener("orbit-turn-settled", onSettled))
    }
    this.untilDisposed(voiceCall.subscribe(() => this.onCallChange()))
    this.untilDisposed(() => this.detach())
    this.untilDisposed(() => this.capture.cancel())
    this.untilDisposed(() => this.stopTts())
    this.untilDisposed(() => this.clearDemoTimers())
    if (voiceCall.getSnapshot().state !== "off") this.startAttachPoll()
  }

  // ------------------------------------------------------------ lifecycle

  private untilDisposed(cleanup: () => void) {
    if (this.disposed) cleanup()
    else this.cleanups.push(cleanup)
  }

  dispose() {
    if (this.disposed) return
    this.disposed = true
    for (const cleanup of this.cleanups.splice(0)) {
      try { cleanup() } catch { /* a closed listener is already gone */ }
    }
    this.stopAttachPoll()
    this.clearHideTimer()
  }

  private installShortcuts() {
    const install = async (shortcut: string, onEvent: (pressed: boolean) => void, onTaken?: () => Promise<void>) => {
      try {
        if (await isRegistered(shortcut)) await unregister(shortcut)
        if (this.disposed) return
        await register(shortcut, event => {
          if (event.state === "Pressed") onEvent(true)
          else if (event.state === "Released") onEvent(false)
        })
        this.untilDisposed(() => { void unregister(shortcut).catch(() => undefined) })
      } catch {
        await onTaken?.().catch(() => undefined)
      }
    }
    const stored = readCompanionTalkShortcut()
    void install(
      stored,
      pressed => this.talk(pressed),
      stored === DEFAULT_COMPANION_TALK_SHORTCUT
        ? undefined
        : () => install(DEFAULT_COMPANION_TALK_SHORTCUT, pressed => this.talk(pressed)),
    )
    void install(COMPANION_KILL_SHORTCUT, pressed => { if (pressed) this.stop() })
  }

  // ------------------------------------------------------------ talk

  private talk(pressed: boolean) {
    this.clearDemoTimers()
    const engine = readCompanionVoiceEngine()
    // Follow Rime when the user explicitly chose Rime or already has an open Rime call.
    if (engine === "rime" || voiceCall.getSnapshot().state !== "off") {
      this.talkViaRime(pressed)
      return
    }
    if (pressed) void this.startSttTalk()
    else void this.finishSttTalk()
  }

  private talkViaRime(pressed: boolean) {
    const call = voiceCall.getSnapshot()
    const step = talkStep(pressed, call.state, call.muted)
    if (step === "start") {
      void voiceCall.start().catch(() => undefined)
      this.startAttachPoll()
    } else if (step === "unmute") {
      voiceCall.setMuted(false)
    } else if (step === "mute") {
      voiceCall.setMuted(true)
    }
    this.show()
    this.publish()
  }

  private async startSttTalk() {
    if (this.capture.isRecording()) return
    this.stopTts()
    this.clearHideTimer()
    this.micLevel = 0
    this.voice = { engine: "stt", status: "listening", transcript: "", error: null, silent: false }
    this.show()
    this.publish()
    try {
      await this.capture.start({
        onLevel: level => {
          if (Math.abs(level - this.micLevel) >= 0.03 || level === 0) {
            this.micLevel = level
            this.publish()
          }
        },
        onPartial: text => {
          this.voice = { ...this.voice, status: "listening", transcript: text, silent: false }
          this.publish()
        },
        onSilent: silent => {
          if (this.voice.silent !== silent) {
            this.voice = { ...this.voice, silent }
            this.publish()
          }
        },
        onError: message => {
          this.voice = { engine: "stt", status: "error", transcript: "", error: message, silent: false }
          this.publish()
        },
      })
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      this.micLevel = 0
      this.voice = { engine: "stt", status: "error", transcript: "", error: msg, silent: false }
      this.publish()
      this.scheduleHide()
    }
  }

  private async finishSttTalk() {
    if (!this.capture.isRecording()) return
    this.micLevel = 0
    this.voice = { ...this.voice, status: "transcribing", silent: false }
    this.publish()
    try {
      const result = await this.capture.finish()
      if (this.disposed) return
      if (result.noSpeech || !result.text.trim()) {
        this.voice = idleVoice()
        if (!runActive(this.state)) {
          this.state = { ...this.state, phase: "idle", caption: "没有听到清晰语音", seq: this.state.seq + 1 }
          this.scheduleHide()
        }
        this.publish()
        return
      }
      this.voice = idleVoice()
      await this.handleSpokenText(result.text.trim())
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      this.voice = { engine: "stt", status: "error", transcript: "", error: msg, silent: false }
      this.publish()
      this.scheduleHide()
    }
  }

  private async handleSpokenText(text: string) {
    const route = routeCompanionUtterance(text, this.state.phase)
    switch (route.kind) {
      case "empty":
        this.scheduleHide()
        this.publish()
        return
      case "confirm":
        this.confirm(route.accept)
        return
      case "stop":
        this.stop()
        return
      case "mode":
        this.setMode(route.mode)
        this.state = { ...this.state, caption: `已切换为「${MODE_LABEL[route.mode]}」`, seq: this.state.seq + 1 }
        this.publish()
        if (!runActive(this.state)) this.scheduleHide()
        return
      case "dispatch":
        await this.dispatchToPi(route.text)
    }
  }

  private async ensureCompanionSession(): Promise<string> {
    if (this.connectionId && connections?.has?.(this.connectionId)) {
      return this.connectionId
    }
    const ws = useWorkspace.getState()
    if (ws.connection === "online" && ws.connectionId) {
      await this.attachAndPrime(ws.connectionId)
      return ws.connectionId
    }
    // Works even with NO open project by falling back to homeDir.
    const targetCwd = ws.cwd || ws.homeDir
    if (!targetCwd) {
      throw new Error("未找到可用工作目录，请先打开 Orbit 主窗口")
    }
    await connect(targetCwd)
    const after = useWorkspace.getState()
    const id = after.connectionId || targetCwd
    await this.attachAndPrime(id)
    return id
  }

  private async dispatchToPi(text: string) {
    this.clearHideTimer()
    this.state = { ...this.state, phase: "thinking", caption: `「${text}」`, confirm: null, guideInk: null, seq: this.state.seq + 1 }
    this.show()
    this.publish()
    try {
      const id = await this.ensureCompanionSession()
      const snap = connectionSnapshot?.(id)
      const running = snap?.transcript.running ?? (useWorkspace.getState().connectionId === id && useWorkspace.getState().transcript?.running)
      this.awaitingTurnSpeech = true
      await sendPrompt(
        running ? { type: "prompt", message: text, streamingBehavior: "steer" } : { type: "prompt", message: text },
        id,
      )
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      this.awaitingTurnSpeech = false
      this.state = { ...this.state, phase: "failed", status: "error", caption: `无法发送指令：${msg}`, confirm: null, seq: this.state.seq + 1 }
      this.publish()
      this.scheduleHide()
    }
  }

  // ------------------------------------------------------------ session

  private startAttachPoll() {
    this.stopAttachPoll()
    this.attachStartedAt = Date.now()
    this.attachTimer = setInterval(() => {
      const binding = voiceBinding()
      if (binding && binding.connectionId !== this.connectionId) {
        this.attach(binding.connectionId)
        this.stopAttachPoll()
        return
      }
      if (Date.now() - this.attachStartedAt > ATTACH_TIMEOUT_MS || (Date.now() - this.attachStartedAt > 1_000 && voiceCall.getSnapshot().state === "off")) {
        this.stopAttachPoll()
      }
    }, ATTACH_POLL_MS)
  }

  private stopAttachPoll() {
    if (this.attachTimer) clearInterval(this.attachTimer)
    this.attachTimer = null
  }

  /** Follows one session: locks Computer Use ON via override, sets companion mode, and watches events. */
  private attach(connectionId: string) {
    this.detach()
    this.connectionId = connectionId
    setSessionComputerUseOverride?.(connectionId, true)
    void syncComputerUseMode(connectionId, true).catch(() => undefined)
    void request(companionModeCommand(this.mode), 30_000, connectionId).catch(() => undefined)
    this.unsubscribeSession = subscribeSessionEvents(connectionId, observed => {
      const prevPhase = this.state.phase
      const next = reduceCompanionEvent(this.state, observed.event)
      if (next === this.state) return
      this.state = next
      if (prevPhase !== "confirming" && next.phase === "confirming" && next.confirm?.summary) {
        void this.speakOptional(`请确认：${next.confirm.summary}`)
      }
      this.onStateChange()
    })
  }

  private async attachAndPrime(connectionId: string) {
    this.detach()
    this.connectionId = connectionId
    setSessionComputerUseOverride?.(connectionId, true)
    this.unsubscribeSession = subscribeSessionEvents(connectionId, observed => {
      const prevPhase = this.state.phase
      const next = reduceCompanionEvent(this.state, observed.event)
      if (next === this.state) return
      this.state = next
      if (prevPhase !== "confirming" && next.phase === "confirming" && next.confirm?.summary) {
        void this.speakOptional(`请确认：${next.confirm.summary}`)
      }
      this.onStateChange()
    })
    await Promise.all([
      syncComputerUseMode(connectionId, true).catch(() => undefined),
      request(companionModeCommand(this.mode), 30_000, connectionId).catch(() => undefined),
    ])
  }

  private detach() {
    if (this.connectionId) {
      setSessionComputerUseOverride?.(this.connectionId, null)
    }
    this.unsubscribeSession?.()
    this.unsubscribeSession = null
    this.connectionId = null
  }

  private onTurnSettled(event: Event) {
    const detail = (event as CustomEvent<{ connectionId?: string; error?: string | null; aborted?: boolean }>).detail
    if (!detail || !this.connectionId || detail.connectionId !== this.connectionId) return
    if (!this.awaitingTurnSpeech) return
    this.awaitingTurnSpeech = false
    if (detail.aborted) {
      if (this.state.phase === "thinking") {
        this.state = { ...this.state, phase: "stopped", status: "aborted", caption: "已停止", confirm: null, seq: this.state.seq + 1 }
        this.onStateChange()
      }
      return
    }
    if (detail.error) {
      if (this.state.phase === "thinking") {
        this.state = { ...this.state, phase: "failed", status: "error", caption: detail.error, confirm: null, seq: this.state.seq + 1 }
        this.onStateChange()
      }
      void this.speakOptional(`执行出错：${detail.error.slice(0, 60)}`)
      return
    }
    const snap = connectionSnapshot?.(this.connectionId)
    const reply = snap ? lastAssistantText(snap.transcript) : ""
    const shortReply = reply.replace(/```[\s\S]*?```/g, "").replace(/\s+/g, " ").trim().slice(0, 120)
    if (this.state.phase === "thinking") {
      this.state = {
        ...this.state,
        phase: "finished",
        status: "done",
        caption: shortReply || "已完成",
        confirm: null,
        seq: this.state.seq + 1,
      }
      this.onStateChange()
    }
    if (shortReply) void this.speakOptional(shortReply)
  }

  // ------------------------------------------------------------ optional TTS

  private async speakOptional(text: string) {
    const clean = text.trim()
    if (!clean || voiceCall.getSnapshot().state !== "off") return
    const token = ++this.ttsToken
    this.stopLocalAudioElement()
    try {
      const res = await speakSpeech?.(clean)
      if (!res || token !== this.ttsToken || res.mode !== "audio" || !res.audioBase64) return
      const audio = new Audio(`data:${res.mime ?? "audio/mpeg"};base64,${res.audioBase64}`)
      this.ttsAudio = audio
      await audio.play().catch(() => undefined)
    } catch {
      // Optional TTS never interrupts desktop control.
    }
  }

  private stopLocalAudioElement() {
    if (this.ttsAudio) {
      try {
        this.ttsAudio.pause()
        this.ttsAudio.src = ""
      } catch { /* ignore */ }
      this.ttsAudio = null
    }
  }

  private stopTts() {
    this.ttsToken += 1
    this.stopLocalAudioElement()
    void stopSpeechSpeak?.().catch(() => undefined)
  }

  // ------------------------------------------------------------ state → overlay

  private onStateChange() {
    const rect = overlayRect(this.state.target)
    if (rectChanged(this.overlayRect, rect)) {
      this.overlayRect = rect
      if (rect) void invoke("companion_geometry", { rect }).catch(() => undefined)
    }
    if (runActive(this.state)) {
      this.clearHideTimer()
      this.show()
    } else if (this.hideTimer === null && voiceCall.getSnapshot().state === "off" && this.voice.status === "idle") {
      this.scheduleHide()
    }
    this.publish()
  }

  private onCallChange() {
    const call = voiceCall.getSnapshot()
    if (call.state === "off") {
      if (!runActive(this.state) && this.voice.status === "idle") this.scheduleHide()
    } else {
      this.clearHideTimer()
      this.show()
      if (!this.connectionId && !this.attachTimer && !this.disposed) this.startAttachPoll()
    }
    this.publish()
  }

  private show() {
    if (this.shown) return
    this.shown = true
    this.clearHideTimer()
    void invoke("companion_show").catch(() => { this.shown = false })
  }

  private scheduleHide() {
    if (this.hideTimer !== null) return
    this.hideTimer = setTimeout(() => {
      this.hideTimer = null
      if (shouldShowOverlay(this.frame())) return
      this.shown = false
      this.overlayRect = null
      this.voice = idleVoice()
      void invoke("companion_hide").catch(() => undefined)
    }, HIDE_DELAY_MS)
  }

  private clearHideTimer() {
    if (this.hideTimer !== null) clearTimeout(this.hideTimer)
    this.hideTimer = null
  }

  private clearDemoTimers() {
    for (const t of this.demoTimers.splice(0)) clearTimeout(t)
  }

  private frame() {
    const call = voiceCall.getSnapshot()
    const level = this.voice.status === "listening" ? this.micLevel : call.level
    return buildFrame(this.state, { ...call, level }, this.mode, this.escX2, this.voice)
  }

  private publish() {
    const frame = this.frame()
    void emitTo(COMPANION_LABEL, COMPANION_STATE_EVENT, frame).catch(() => undefined)
  }

  // ------------------------------------------------------------ overlay → action

  private handle(action: ReturnType<typeof actionFromPayload>) {
    switch (action?.type) {
      case "stop":
        this.stop()
        return
      case "talk":
        this.talk(action.pressed)
        return
      case "mode":
        this.setMode(action.mode)
        return
      case "confirm":
        this.confirm(action.accept)
        return
      default:
    }
  }

  /** The kill switch: cancel mic capture, abort the run, cut speech, clear the overlay. */
  private stop() {
    this.clearDemoTimers()
    if (this.capture.isRecording()) this.capture.cancel()
    this.stopTts()
    this.awaitingTurnSpeech = false
    this.micLevel = 0
    this.voice = idleVoice()
    const active = runActive(this.state)
    const connectionId = this.connectionId
    if (active && connectionId) void request({ type: "abort" }, 60_000, connectionId).catch(() => undefined)
    voiceCall.interrupt()
    if (active) {
      this.state = { ...this.state, phase: "stopped", status: "aborted", caption: "已停止", confirm: null, guideInk: null, seq: this.state.seq + 1 }
      this.onStateChange()
    } else {
      this.publish()
    }
    if (voiceCall.getSnapshot().state === "off") this.scheduleHide()
  }

  private setMode(mode: CompanionMode) {
    if (mode === this.mode) return
    this.mode = mode
    writeCompanionMode(mode)
    persistState(COMPANION_MODE_KEY, mode)
    if (this.connectionId) void request(companionModeCommand(mode), 30_000, this.connectionId).catch(() => undefined)
    this.publish()
  }

  /** Answers the newest confirmation on the bound session; both pill clicks and spoken "可以/不要" use this. */
  private confirm(accept: boolean) {
    if (this.state.phase !== "confirming") return
    this.stopTts()
    const dialog = lastConfirmDialog(useWorkspace.getState().dialogs)
    if (!dialog) return
    const connectionId = this.connectionId ?? undefined
    void answerDialog(dialog, accept ? { confirmed: true } : { cancelled: true }, connectionId).catch(() => undefined)
    this.state = { ...this.state, phase: accept ? "acting" : "stopped", caption: accept ? "已确认，继续执行" : "已取消", confirm: null, seq: this.state.seq + 1 }
    this.publish()
    if (!accept && voiceCall.getSnapshot().state === "off") this.scheduleHide()
  }

  /** Safe zero-click desktop dry-run showcase so users can preview Orbit Logo flying live on screen. */
  previewShowcase() {
    this.clearDemoTimers()
    this.clearHideTimer()
    this.show()
    const base = { app: "Orbit 演示", title: "安全试飞（零点击）" }
    const steps: Array<{ delayMs: number; patch: Partial<CompanionState>; voice?: CompanionVoiceStatus; level?: number }> = [
      {
        delayMs: 0,
        patch: { phase: "idle", target: null, caption: "", confirm: null, guideInk: null },
        voice: { engine: "stt", status: "listening", transcript: "打开 Safari 搜索火山引擎语音大模型", error: null, silent: false },
        level: 0.55,
      },
      {
        delayMs: 1_500,
        patch: { phase: "thinking", target: null, caption: "思考规划中…", confirm: null, guideInk: null },
        voice: idleVoice(),
        level: 0,
      },
      {
        delayMs: 2_800,
        patch: {
          phase: "planned",
          target: { frame: { x: 420, y: 240, w: 220, h: 42 }, window: { x: 120, y: 80, w: 1100, h: 720 }, ...base },
          caption: "准备点击「搜索框」（只演示，不会真点）",
          confirm: null,
          guideInk: { label: "搜索框", target: { frame: { x: 420, y: 240, w: 220, h: 42 }, ...base } },
        },
      },
      {
        delayMs: 4_400,
        patch: {
          phase: "acted",
          target: { frame: { x: 420, y: 240, w: 220, h: 42 }, window: { x: 120, y: 80, w: 1100, h: 720 }, ...base },
          caption: "指引：搜索框（未点击）",
          guideInk: { label: "搜索框", target: { frame: { x: 420, y: 240, w: 220, h: 42 }, ...base } },
        },
      },
      {
        delayMs: 5_800,
        patch: {
          phase: "finished",
          status: "done",
          caption: "试飞完成 · 随时按住 ⌃⇧Space 用中文说话",
          confirm: null,
          guideInk: null,
        },
      },
    ]
    for (const item of steps) {
      const timer = setTimeout(() => {
        if (this.disposed) return
        if (item.voice) this.voice = item.voice
        if (typeof item.level === "number") this.micLevel = item.level
        this.state = { ...this.state, ...item.patch, seq: this.state.seq + 1 }
        this.onStateChange()
      }, item.delayMs)
      this.demoTimers.push(timer)
    }
  }
}

let controller: CompanionController | null = null

export function installCompanion(): () => void {
  if (!isTauri()) return () => undefined
  if (controller) return () => undefined
  controller = new CompanionController()
  return disposeInstalled
}

function disposeInstalled() {
  controller?.dispose()
  controller = null
}

/** Takes the instance down and brings a new one up, so a changed shortcut applies at once. */
export function restartCompanion(): void {
  if (!isTauri()) return
  disposeInstalled()
  controller = new CompanionController()
}

/** Launches a safe zero-click live showcase of the Orbit Logo buddy on the user's desktop. */
export function previewCompanionOverlay(): void {
  if (!isTauri()) return
  if (!controller) controller = new CompanionController()
  controller.previewShowcase()
}
