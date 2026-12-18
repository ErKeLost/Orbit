/**
 * Companion bridge: the decisions between the main window and the overlay
 * that can be made without touching Tauri, React or the network.
 *
 * The overlay webview is a separate page: it cannot share memory with the
 * main window, so everything it learns arrives as one `CompanionFrame` and
 * everything it asks for leaves as one `CompanionAction`. Both shapes are
 * validated here, on the side that acts on them.
 */
import type { UiRequest } from "@/lib/protocol"
import { readLocalState, writeLocalState } from "@/lib/local-state"
import type { CallSnapshot, CallState } from "@/features/voice/model/call"
import type { CompanionState } from "./intents"

/** The Tauri window label of the overlay; also the event target. */
export const COMPANION_LABEL = "companion"
/** Main → overlay. */
export const COMPANION_STATE_EVENT = "orbit:companion-state"
/** Overlay → main. */
export const COMPANION_ACTION_EVENT = "orbit:companion-action"
/** Overlay → main: overlay mounted and ready for its initial frame. */
export const COMPANION_READY_EVENT = "orbit:companion-ready"
/** Rust → main: Esc×2 was pressed on the kill switch's event tap. */
export const COMPANION_KILL_EVENT = "orbit:companion-kill"

/** Companion push-to-talk engine: `stt` (Volcengine / Ark / OpenAI-compat, Chinese+English) or legacy `rime` full-duplex. */
export type CompanionVoiceEngine = "stt" | "rime"
export const COMPANION_VOICE_ENGINE_KEY = "pi-gui.companionVoiceEngine"

export function readCompanionVoiceEngine(): CompanionVoiceEngine {
  return readLocalState(COMPANION_VOICE_ENGINE_KEY) === "rime" ? "rime" : "stt"
}

export function writeCompanionVoiceEngine(engine: CompanionVoiceEngine): void {
  writeLocalState(COMPANION_VOICE_ENGINE_KEY, engine)
}

/** Mirrors the extension's `/gui-companion-mode` values. */
export type CompanionMode = "dry-run" | "background" | "drive" | "guide"
export const COMPANION_MODES: readonly CompanionMode[] = ["dry-run", "background", "drive", "guide"]
export const COMPANION_MODE_KEY = "pi-gui.companionMode"

export const MODE_LABEL: Record<CompanionMode, string> = {
  "dry-run": "只演示",
  background: "后台操作",
  drive: "直接操作",
  guide: "只讲解",
}

/** Local-state key for the push-to-talk shortcut; the kill switch is fixed. */
export const COMPANION_TALK_SHORTCUT_KEY = "pi-gui.companionTalkShortcut"
/** ⌃⇧Space rather than Freefall's ⌃Space: macOS switches input sources on ⌃Space, and ⌘⇧Space is the quick composer's. */
export const DEFAULT_COMPANION_TALK_SHORTCUT = "Control+Shift+Space"
/** Stops everything: the run, the speech, the overlay. */
export const COMPANION_KILL_SHORTCUT = "Control+Shift+Escape"

const MODIFIERS = new Set(["control", "ctrl", "shift", "alt", "option", "super", "cmd", "command", "commandorcontrol", "cmdorctrl", "commandorctrl"])
const KEY = /^(?:[a-z0-9]|f[1-9]|f1[0-9]|f2[0-4]|key[a-z]|digit[0-9]|space|tab|enter|return|escape|esc|backspace|delete|insert|home|end|pageup|pagedown|arrowup|arrowdown|arrowleft|arrowright|up|down|left|right|plus|minus|equal|comma|period|semicolon|slash|backslash|backquote|quote|numpad[0-9])$/i

/**
 * A Tauri accelerator as this app writes it: one to three modifiers from
 * the set Tauri accepts, in a fixed order, then one key. `⌃⇧Space` style
 * glyphs are read too (`⌘⌃⌥⇧`), so a value pasted from a Mac shortcut list
 * still parses. Returns null for anything else.
 */
export function normalizeShortcut(value: unknown): string | null {
  if (typeof value !== "string") return null
  const glyphs: Record<string, string> = { "⌘": "super", "⌃": "control", "⌥": "option", "⇧": "shift" }
  const parts = value.split("+").map(part => part.trim()).filter(Boolean)
  // Glyph modifiers stick to the key without a separator (⌃⇧Space).
  const expanded: string[] = []
  for (const part of parts) {
    let rest = part
    while (rest.length > 1 && glyphs[rest[0]]) {
      expanded.push(glyphs[rest[0]])
      rest = rest.slice(1)
    }
    if (rest) expanded.push(rest)
  }
  if (expanded.length < 2 || expanded.length > 5) return null
  const key = expanded.at(-1)!
  if (!KEY.test(key) || MODIFIERS.has(key.toLowerCase())) return null
  const mods = expanded.slice(0, -1).map(part => part.toLowerCase())
  if (!mods.every(mod => MODIFIERS.has(mod))) return null
  if (new Set(mods).size !== mods.length) return null
  const order = ["control", "alt", "shift", "super"]
  const canonical = mods
    .map(mod => (mod === "ctrl" ? "control" : mod === "option" ? "alt" : mod === "cmd" || mod === "command" || mod === "commandorcontrol" || mod === "cmdorctrl" || mod === "commandorctrl" ? "super" : mod))
    .sort((a, b) => order.indexOf(a) - order.indexOf(b))
    .map(mod => mod[0].toUpperCase() + mod.slice(1))
  // Tauri names keys after `keyboard_types::Code`; the multi-word ones keep their camel case.
  const named: Record<string, string> = { esc: "Escape", arrowup: "ArrowUp", arrowdown: "ArrowDown", arrowleft: "ArrowLeft", arrowright: "ArrowRight", pageup: "PageUp", pagedown: "PageDown" }
  const lower = key.toLowerCase()
  const keyName = named[lower]
    ?? (/^key[a-z]$/i.test(key) ? `Key${key.slice(3).toUpperCase()}`
      : /^numpad\d$/i.test(key) ? `Numpad${key.slice(6)}`
        : /^f\d+$|^[a-z0-9]$/i.test(key) ? key.toUpperCase()
          : key[0].toUpperCase() + key.slice(1).toLowerCase())
  return `${canonical.join("+")}+${keyName}`
}

export function isCompanionMode(value: unknown): value is CompanionMode {
  return typeof value === "string" && (COMPANION_MODES as readonly string[]).includes(value)
}

export function readCompanionMode(): CompanionMode {
  const stored = readLocalState(COMPANION_MODE_KEY)
  return isCompanionMode(stored) ? stored : "background"
}

export function writeCompanionMode(mode: CompanionMode): void {
  writeLocalState(COMPANION_MODE_KEY, mode)
}

/** The push-to-talk shortcut, or the default when none (or a bad one) is stored. */
export function readCompanionTalkShortcut(): string {
  return normalizeShortcut(readLocalState(COMPANION_TALK_SHORTCUT_KEY)) ?? DEFAULT_COMPANION_TALK_SHORTCUT
}

/** Stores a shortcut, returning the canonical form. Throws on anything Tauri would refuse. */
export function writeCompanionTalkShortcut(value: string): string {
  const normalized = normalizeShortcut(value)
  if (!normalized) throw new Error(`不是可用的快捷键：${value}`)
  writeLocalState(COMPANION_TALK_SHORTCUT_KEY, normalized)
  return normalized
}

/** The `/gui-companion-mode` prompt for the bound session. */
export function companionModeCommand(mode: CompanionMode): { type: "prompt"; message: string } {
  if (!isCompanionMode(mode)) throw new Error(`Unknown companion mode: ${String(mode)}`)
  return { type: "prompt", message: `/gui-companion-mode ${JSON.stringify({ mode })}` }
}

export type CompanionAction =
  | { type: "stop" }
  | { type: "mode"; mode: CompanionMode }
  | { type: "confirm"; accept: boolean }
  | { type: "talk"; pressed: boolean }

/** Reads an action off the overlay's event payload; anything malformed is dropped. */
export function actionFromPayload(payload: unknown): CompanionAction | null {
  if (!payload || typeof payload !== "object") return null
  const record = payload as Record<string, unknown>
  switch (record.type) {
    case "stop":
      return { type: "stop" }
    case "mode":
      return isCompanionMode(record.mode) ? { type: "mode", mode: record.mode } : null
    case "confirm":
      return typeof record.accept === "boolean" ? { type: "confirm", accept: record.accept } : null
    case "talk":
      return typeof record.pressed === "boolean" ? { type: "talk", pressed: record.pressed } : null
    default:
      return null
  }
}

/**
 * What a push-to-talk edge means for the voice call.
 *
 * Pressing with the call down starts it; pressing while up and muted opens
 * the microphone; releasing mutes. Rime does its own endpointing, so a
 * muted microphone is how "I am done talking" is said without hanging up.
 * Pressing while already open is a no-op, as is releasing when muted.
 */
export type TalkStep = "start" | "unmute" | "mute" | "none"

export function talkStep(pressed: boolean, callState: CallState, muted: boolean): TalkStep {
  if (!pressed) return muted ? "none" : "mute"
  if (callState === "off") return "start"
  return muted ? "unmute" : "none"
}

/** Live STT voice overlay status (independent of legacy Rime full-duplex call). */
export type CompanionVoiceStatus = {
  engine: CompanionVoiceEngine
  status: "idle" | "listening" | "transcribing" | "error"
  transcript: string
  error: string | null
  silent: boolean
}

/** What the overlay renders: the run, the call, the mode and the kill switch, in one object. */
export type CompanionFrame = {
  state: CompanionState
  call: { state: CallState; muted: boolean; level: number }
  mode: CompanionMode
  /** True while Esc×2 will stop everything, so the overlay can say so. */
  escX2: boolean
  /** Live push-to-talk STT status & partial Chinese/English transcript. */
  voice?: CompanionVoiceStatus
}

export function buildFrame(
  state: CompanionState,
  call: CallSnapshot,
  mode: CompanionMode,
  escX2 = false,
  voice?: CompanionVoiceStatus,
): CompanionFrame {
  return {
    state,
    call: { state: call.state, muted: call.muted, level: Number.isFinite(call.level) ? call.level : 0 },
    mode,
    escX2: escX2 === true,
    ...(voice ? { voice } : {}),
  }
}

/** True while a run is in flight and the overlay has something to show or ask. */
export function runActive(state: CompanionState): boolean {
  return state.phase !== "idle" && !isTerminalPhase(state.phase)
}

function isTerminalPhase(phase: CompanionState["phase"]): boolean {
  return phase === "finished" || phase === "failed" || phase === "stopped"
}

/**
 * Whether the overlay should be on screen: while the call is up (the person
 * may talk at any moment) or while a run is in flight. A finished run with
 * the call down leaves the screen to the person.
 */
export function shouldShowOverlay(frame: CompanionFrame): boolean {
  const voiceActive = frame.voice?.status === "listening" || frame.voice?.status === "transcribing"
  return frame.call.state !== "off" || voiceActive || runActive(frame.state)
}

/** The newest confirmation dialog, which is the one a pill click answers. */
export function lastConfirmDialog(dialogs: readonly UiRequest[]): UiRequest | undefined {
  for (let index = dialogs.length - 1; index >= 0; index--) {
    if (dialogs[index]?.method === "confirm") return dialogs[index]
  }
  return undefined
}
