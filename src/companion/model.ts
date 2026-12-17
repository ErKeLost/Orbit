/**
 * Companion overlay helpers: how a frame reads on screen.
 *
 * Pure, so the colours, the microphone scale and the frame validation are
 * unit-tested without a DOM. The component only positions things.
 */
import type { CallState } from "@/features/voice/model/call"
import { COMPANION_MODES, MODE_LABEL, isCompanionMode, type CompanionFrame, type CompanionMode } from "@/features/companion/model/bridge"
import { isTerminal, type CompanionPhase, type CompanionState, type Rect } from "@/features/companion/model/intents"

export const COLORS = {
  accent: "#3b82f6",
  amber: "#f59e0b",
  green: "#22c55e",
  red: "#ef4444",
  idle: "#9ca3af",
  ink: "#111827",
  paper: "rgba(255, 255, 255, 0.92)",
} as const

const TERMINAL_COLOR: Record<"finished" | "failed" | "stopped", string> = {
  finished: COLORS.green,
  failed: COLORS.red,
  stopped: COLORS.idle,
}

/** The orb's colour: what the companion is doing right now. */
export function orbColor(phase: CompanionPhase, callState: CallState, muted: boolean): string {
  if (phase === "confirming") return COLORS.amber
  if (phase === "thinking" || phase === "planned" || phase === "acting" || phase === "acted") return COLORS.accent
  if (isTerminal(phase)) return TERMINAL_COLOR[phase]
  // idle or listening: the call decides.
  if (callState === "connecting") return COLORS.amber
  if (callState === "speaking" || callState === "thinking") return COLORS.accent
  if (callState === "listening") return muted ? COLORS.idle : COLORS.green
  return COLORS.idle
}

/** The ring is drawn only while a step has a target: from `planned` until the step is done. */
export function ringColor(phase: CompanionPhase): string | null {
  if (phase === "planned" || phase === "acting" || phase === "acted") return COLORS.accent
  if (phase === "confirming") return COLORS.amber
  return null
}

/** The orb swells a little with the microphone level; never past a quarter. */
export function orbScale(level: number): number {
  const bounded = Number.isFinite(level) ? Math.min(Math.max(level, 0), 1) : 0
  return 1 + bounded * 0.25
}

/** What the caption says when no run is speaking for itself. */
export function captionFor(frame: CompanionFrame): string {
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

/**
 * Reads a frame off the wire. The overlay renders whatever the main window
 * sends, but a frame that does not parse is dropped rather than drawn with
 * `undefined` positions.
 */
export function frameFromPayload(payload: unknown): CompanionFrame | null {
  if (!payload || typeof payload !== "object") return null
  const { state, call, mode } = payload as Record<string, unknown>
  if (!state || typeof state !== "object" || !call || typeof call !== "object" || !isCompanionMode(mode)) return null
  const s = state as Record<string, unknown>
  const c = call as Record<string, unknown>
  if (!isPhase(s.phase) || !isCallState(c.state)) return null
  const target = ((): CompanionState["target"] | null => {
    const t = s.target
    if (!t || typeof t !== "object") return null
    const r = t as Record<string, unknown>
    const frame = rect(r.frame)
    const window = rect(r.window)
    if (!frame && !window) return null
    return { ...(frame ? { frame } : {}), ...(window ? { window } : {}), app: typeof r.app === "string" ? r.app : "", title: typeof r.title === "string" ? r.title : "" }
  })()
  const summary = s.confirm && typeof s.confirm === "object" && typeof (s.confirm as { summary?: unknown }).summary === "string" ? { summary: (s.confirm as { summary: string }).summary } : null
  const t = (s.timing && typeof s.timing === "object" ? s.timing : {}) as { decisionMs?: unknown; actionMs?: unknown }
  const timing = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : null)
  return {
    state: {
      phase: s.phase,
      target,
      caption: typeof s.caption === "string" ? s.caption : "",
      confirm: summary,
      status: typeof s.status === "string" ? (s.status as CompanionState["status"]) : null,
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
  }
}
