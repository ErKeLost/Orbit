/**
 * Pure presentation helpers for the Orbit Companion overlay webview.
 * Maps CompanionFrame → Orbit Logo 7-state visuals, colors, captions, and payload validation.
 */
import type { CallState } from "../features/voice/model/call"
import { COMPANION_MODES, MODE_LABEL, isCompanionMode, type CompanionFrame, type CompanionMode, type CompanionVoiceStatus } from "../features/companion/model/bridge"
import type { CompanionPhase, CompanionState, CompanionStatus, GuideInk, Rect } from "../features/companion/model/intents"
import type { BuddyVisualState } from "../features/companion/OrbitBuddyAvatar"

export const COLORS = {
  idle: "#9ca3af",
  accent: "#3b82f6",
  green: "#22c55e",
  amber: "#f59e0b",
  red: "#ef4444",
  emerald: "#10b981",
  ink: "#111827",
  paper: "rgba(255, 255, 255, 0.94)",
} as const

/** Maps the live companion run + voice status onto Orbit Logo's 7 visual states. */
export function buddyVisualState(frame: CompanionFrame | null): BuddyVisualState {
  if (!frame) return "idle"
  const phase = frame.state.phase
  if (phase === "confirming" || phase === "stopped") return "paused"
  if (phase === "failed" || frame.voice?.status === "error") return "error"
  if (phase === "finished") return "done"
  if (phase === "planned" || phase === "acting" || phase === "acted") return "working"
  if (frame.voice?.status === "listening") return "listening"
  if (frame.call.state === "listening" && !frame.call.muted) return "listening"
  if (phase === "thinking" || frame.voice?.status === "transcribing" || frame.call.state === "thinking" || frame.call.state === "connecting") return "thinking"
  return "idle"
}

export function orbColor(phase: CompanionPhase, callState: CallState, muted: boolean): string {
  if (phase === "confirming") return COLORS.amber
  if (phase === "failed") return COLORS.red
  if (phase === "stopped") return COLORS.idle
  if (phase === "finished") return COLORS.green
  if (phase === "planned" || phase === "acting" || phase === "acted") return COLORS.accent
  if (phase === "thinking" || callState === "thinking" || callState === "speaking") return COLORS.accent
  if (callState === "connecting") return COLORS.amber
  if (callState === "listening") return muted ? COLORS.idle : COLORS.green
  return COLORS.idle
}

/** The ring is drawn only while a step has a target: from `planned` until the step is done. */
export function ringColor(phase: CompanionPhase): string | null {
  if (phase === "planned" || phase === "acting" || phase === "acted") return COLORS.accent
  if (phase === "confirming") return COLORS.amber
  return null
}

/** The orb swells gently with the microphone level; never past a quarter. */
export function orbScale(level: number): number {
  const bounded = Number.isFinite(level) ? Math.min(Math.max(level, 0), 1) : 0
  return 1 + bounded * 0.25
}

/** Human-readable Chinese caption for the active voice or desktop-run state. */
export function captionFor(frame: CompanionFrame): string {
  if (frame.voice) {
    if (frame.voice.status === "listening") {
      if (frame.voice.transcript) return `「${frame.voice.transcript}」`
      if (frame.voice.silent) return "没有检测到声音，请检查麦克风输入…"
      return "正在听，松开即执行…"
    }
    if (frame.voice.status === "transcribing") {
      return frame.voice.transcript ? `识别中：「${frame.voice.transcript}」` : "正在识别语音…"
    }
    if (frame.voice.status === "error" && frame.voice.error) {
      return frame.voice.error
    }
  }
  if (frame.state.caption) return frame.state.caption
  switch (frame.call.state) {
    case "connecting":
      return "连接中…"
    case "listening":
      return frame.call.muted ? "按住 ⌃⇧Space 说话" : "在听…"
    case "thinking":
      return "想一想…"
    case "speaking":
      return ""
    default:
      return ""
  }
}

export function showConfirm(frame: CompanionFrame): boolean {
  return frame.state.phase === "confirming"
}

export function modeOptions(): Array<{ mode: CompanionMode; label: string }> {
  return COMPANION_MODES.map(mode => ({ mode, label: MODE_LABEL[mode] }))
}

const PHASES: readonly CompanionPhase[] = ["idle", "listening", "thinking", "planned", "confirming", "acting", "acted", "finished", "failed", "stopped"]
const CALL_STATES: readonly CallState[] = ["off", "connecting", "listening", "thinking", "speaking"]
const VOICE_STATUSES = new Set(["idle", "listening", "transcribing", "error"])

function isPhase(value: unknown): value is CompanionPhase {
  return typeof value === "string" && (PHASES as readonly string[]).includes(value)
}

function isCallState(value: unknown): value is CallState {
  return typeof value === "string" && (CALL_STATES as readonly string[]).includes(value)
}

function rect(value: unknown): Rect | undefined {
  if (!value || typeof value !== "object") return undefined
  const { x, y, w, h } = value as Record<string, unknown>
  if (![x, y, w, h].every(item => typeof item === "number" && Number.isFinite(item))) return undefined
  if (!((w as number) > 0) || !((h as number) > 0)) return undefined
  return { x: x as number, y: y as number, w: w as number, h: h as number }
}

function parseTarget(raw: unknown): CompanionState["target"] | null {
  if (!raw || typeof raw !== "object") return null
  const r = raw as Record<string, unknown>
  const frame = rect(r.frame)
  const window = rect(r.window)
  if (!frame && !window) return null
  return {
    ...(frame ? { frame } : {}),
    ...(window ? { window } : {}),
    app: typeof r.app === "string" ? r.app : "",
    title: typeof r.title === "string" ? r.title : "",
  }
}

function parseGuideInk(raw: unknown): GuideInk | null {
  if (!raw || typeof raw !== "object") return null
  const record = raw as Record<string, unknown>
  const target = parseTarget(record.target)
  if (!target) return null
  return { label: typeof record.label === "string" ? record.label : "", target }
}

function parseVoice(raw: unknown): CompanionVoiceStatus | undefined {
  if (!raw || typeof raw !== "object") return undefined
  const record = raw as Record<string, unknown>
  const status = typeof record.status === "string" && VOICE_STATUSES.has(record.status) ? (record.status as CompanionVoiceStatus["status"]) : "idle"
  return {
    engine: record.engine === "rime" ? "rime" : "stt",
    status,
    transcript: typeof record.transcript === "string" ? record.transcript : "",
    error: typeof record.error === "string" ? record.error : null,
    silent: record.silent === true,
  }
}

/**
 * Reads a frame off the wire. Malformed frames are dropped rather than drawn
 * with undefined coordinates.
 */
export function frameFromPayload(payload: unknown): CompanionFrame | null {
  if (!payload || typeof payload !== "object") return null
  const { state, call, mode, voice } = payload as Record<string, unknown>
  if (!state || typeof state !== "object" || !call || typeof call !== "object" || !isCompanionMode(mode)) return null
  const s = state as Record<string, unknown>
  const c = call as Record<string, unknown>
  if (!isPhase(s.phase) || !isCallState(c.state)) return null
  const target = parseTarget(s.target)
  const guideInk = parseGuideInk(s.guideInk)
  const summary = s.confirm && typeof s.confirm === "object" && typeof (s.confirm as { summary?: unknown }).summary === "string" ? { summary: (s.confirm as { summary: string }).summary } : null
  const t = (s.timing && typeof s.timing === "object" ? s.timing : {}) as { decisionMs?: unknown; actionMs?: unknown }
  const timing = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : null)
  const parsedVoice = parseVoice(voice)
  return {
    state: {
      phase: s.phase,
      target,
      caption: typeof s.caption === "string" ? s.caption : "",
      confirm: summary,
      ...(guideInk ? { guideInk } : {}),
      status: typeof s.status === "string" ? (s.status as CompanionStatus) : null,
      note: typeof s.note === "string" ? s.note : null,
      step: typeof s.step === "number" ? s.step : 0,
      actions: typeof s.actions === "number" ? s.actions : 0,
      decisions: typeof s.decisions === "number" ? s.decisions : 0,
      toolCallId: typeof s.toolCallId === "string" ? s.toolCallId : null,
      timing: { decisionMs: timing(t.decisionMs), actionMs: timing(t.actionMs) },
      seq: typeof s.seq === "number" ? s.seq : 0,
    },
    call: { state: c.state, muted: c.muted === true, level: typeof c.level === "number" && Number.isFinite(c.level) ? c.level : 0 },
    mode,
    escX2: (payload as Record<string, unknown>).escX2 === true,
    ...(parsedVoice ? { voice: parsedVoice } : {}),
  }
}
