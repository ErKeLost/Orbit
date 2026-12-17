import { describe, expect, test } from "bun:test"
import type { CallState } from "../src/features/voice/model/call"
import { writeLocalState } from "../src/lib/local-state"
import {
  COMPANION_MODES,
  actionFromPayload,
  buildFrame,
  companionModeCommand,
  isCompanionMode,
  lastConfirmDialog,
  readCompanionMode,
  readCompanionTalkShortcut,
  normalizeShortcut,
  runActive,
  shouldShowOverlay,
  talkStep,
  writeCompanionMode,
  writeCompanionTalkShortcut,
  COMPANION_KILL_SHORTCUT,
  COMPANION_TALK_SHORTCUT_KEY,
  DEFAULT_COMPANION_TALK_SHORTCUT,
  type CompanionMode,
} from "../src/features/companion/model/bridge"
import { initialCompanionState, type CompanionPhase } from "../src/features/companion/model/intents"
import { captionFor, frameFromPayload, modeOptions, orbColor, orbScale, ringColor, showConfirm } from "../src/companion/model"

function frame(phase: CompanionPhase = "idle", call: CallState = "off", muted = false, mode: CompanionMode = "background") {
  const state = { ...initialCompanionState(), phase }
  return buildFrame(state, { state: call, error: null, muted, turns: [], level: 0.4, outputLevel: 0, engineId: "" }, mode)
}

describe("companion mode", () => {
  test("the four modes are the only ones", () => {
    expect(COMPANION_MODES).toEqual(["dry-run", "background", "drive", "guide"])
    for (const mode of COMPANION_MODES) expect(isCompanionMode(mode)).toBe(true)
    for (const bad of ["Drive", "", "auto", undefined, null, 1]) expect(isCompanionMode(bad)).toBe(false)
  })

  test("the stored mode round-trips and an unknown one falls back to background", () => {
    writeCompanionMode("guide")
    expect(readCompanionMode()).toBe("guide")
    writeCompanionMode("dry-run")
    expect(readCompanionMode()).toBe("dry-run")
    writeCompanionMode(null)
    expect(readCompanionMode()).toBe("background")
  })

  test("the mode command is the /gui-companion-mode prompt with JSON", () => {
    expect(companionModeCommand("drive")).toEqual({ type: "prompt", message: '/gui-companion-mode {"mode":"drive"}' })
    expect(() => companionModeCommand("turbo" as CompanionMode)).toThrow(/Unknown companion mode/)
  })
})

describe("shortcuts", () => {
  test("shortcuts are canonicalised the way Tauri writes them", () => {
    expect(normalizeShortcut("Control+Shift+Space")).toBe("Control+Shift+Space")
    expect(normalizeShortcut("ctrl+shift+space")).toBe("Control+Shift+Space")
    expect(normalizeShortcut(" ⌃⇧Space ")).toBe("Control+Shift+Space")
    expect(normalizeShortcut("CmdOrCtrl+Alt+KeyA")).toBe("Alt+Super+KeyA")
    expect(normalizeShortcut("CommandOrControl+Shift+O")).toBe("Shift+Super+O")
    expect(normalizeShortcut("super+space")).toBe("Super+Space")
    expect(normalizeShortcut("Alt+F5")).toBe("Alt+F5")
    expect(normalizeShortcut("Control+ArrowUp")).toBe("Control+ArrowUp")
    expect(normalizeShortcut("Control+PageDown")).toBe("Control+PageDown")
    expect(normalizeShortcut("Control+esc")).toBe("Control+Escape")
    expect(normalizeShortcut("Control+Shift+Alt+Super+A")).toBe("Control+Alt+Shift+Super+A")
    expect(normalizeShortcut("Option+Space")).toBe("Alt+Space")
    expect(normalizeShortcut(DEFAULT_COMPANION_TALK_SHORTCUT)).toBe(DEFAULT_COMPANION_TALK_SHORTCUT)
    expect(normalizeShortcut(COMPANION_KILL_SHORTCUT)).toBe("Control+Shift+Escape")
  })

  test("anything Tauri would refuse is null", () => {
    for (const bad of ["Control", "Space", "Control+", "+Space", "Foo+Space", "Control+Control+Space", "Control+Shift", "Shift+Control", "", "   ", "Control+Space+Extra", "Control+Bogus", 42, null, undefined, "⌃", "Control+⌘"]) {
      expect(normalizeShortcut(bad)).toBeNull()
    }
  })

  test("the stored shortcut round-trips and a bad one falls back to the default", () => {
    expect(readCompanionTalkShortcut()).toBe(DEFAULT_COMPANION_TALK_SHORTCUT)
    expect(writeCompanionTalkShortcut("⌥⇧V")).toBe("Alt+Shift+V")
    expect(readCompanionTalkShortcut()).toBe("Alt+Shift+V")
    expect(() => writeCompanionTalkShortcut("nope")).toThrow(/不是可用的快捷键/)
    expect(readCompanionTalkShortcut()).toBe("Alt+Shift+V")
    // bun has no localStorage; the local-state module keeps writes in a
    // private map when storage is missing, so this works in both runners.
    writeLocalState(COMPANION_TALK_SHORTCUT_KEY, "garbage")
    expect(readCompanionTalkShortcut()).toBe(DEFAULT_COMPANION_TALK_SHORTCUT)
    writeLocalState(COMPANION_TALK_SHORTCUT_KEY, null)
    expect(readCompanionTalkShortcut()).toBe(DEFAULT_COMPANION_TALK_SHORTCUT)
  })
})

describe("actions from the overlay", () => {
  test("each well-formed action is read back exactly", () => {
    expect(actionFromPayload({ type: "stop" })).toEqual({ type: "stop" })
    expect(actionFromPayload({ type: "mode", mode: "guide" })).toEqual({ type: "mode", mode: "guide" })
    expect(actionFromPayload({ type: "confirm", accept: true })).toEqual({ type: "confirm", accept: true })
    expect(actionFromPayload({ type: "talk", pressed: false })).toEqual({ type: "talk", pressed: false })
  })

  test("malformed actions are dropped, never guessed", () => {
    expect(actionFromPayload(null)).toBeNull()
    expect(actionFromPayload("stop")).toBeNull()
    expect(actionFromPayload({})).toBeNull()
    expect(actionFromPayload({ type: "mode" })).toBeNull()
    expect(actionFromPayload({ type: "mode", mode: "turbo" })).toBeNull()
    expect(actionFromPayload({ type: "confirm" })).toBeNull()
    expect(actionFromPayload({ type: "confirm", accept: "yes" })).toBeNull()
    expect(actionFromPayload({ type: "talk" })).toBeNull()
    expect(actionFromPayload({ type: "talk", pressed: 1 })).toBeNull()
    expect(actionFromPayload({ type: "explode" })).toBeNull()
  })
})

describe("push-to-talk steps", () => {
  test("pressing with the call down starts it", () => {
    expect(talkStep(true, "off", false)).toBe("start")
    expect(talkStep(true, "off", true)).toBe("start")
  })

  test("pressing while up and muted opens the microphone; pressing while open is a no-op", () => {
    for (const state of ["connecting", "listening", "thinking", "speaking"] as const) {
      expect(talkStep(true, state, true)).toBe("unmute")
      expect(talkStep(true, state, false)).toBe("none")
    }
  })

  test("releasing mutes, unless already muted", () => {
    for (const state of ["connecting", "listening", "thinking", "speaking"] as const) {
      expect(talkStep(false, state, false)).toBe("mute")
      expect(talkStep(false, state, true)).toBe("none")
    }
    expect(talkStep(false, "off", false)).toBe("mute")
  })
})

describe("frames", () => {
  test("buildFrame copies the call and normalises the level", () => {
    const built = buildFrame(initialCompanionState(), { state: "listening", error: null, muted: true, turns: [], level: Number.NaN, outputLevel: 0, engineId: "" }, "drive")
    expect(built.call).toEqual({ state: "listening", muted: true, level: 0 })
    expect(built.mode).toBe("drive")
    expect(built.state).toEqual(initialCompanionState())
    expect(built.escX2).toBe(false)
    expect(buildFrame(initialCompanionState(), { state: "off", error: null, muted: false, turns: [], level: 0, outputLevel: 0, engineId: "" }, "drive", true).escX2).toBe(true)
  })

  test("a run is active from thinking until it ends", () => {
    for (const phase of ["thinking", "planned", "confirming", "acting", "acted"] as const) expect(runActive(frame(phase).state)).toBe(true)
    for (const phase of ["idle", "finished", "failed", "stopped"] as const) expect(runActive(frame(phase).state)).toBe(false)
  })

  test("the overlay shows while the call is up or a run is in flight", () => {
    expect(shouldShowOverlay(frame("idle", "off"))).toBe(false)
    expect(shouldShowOverlay(frame("finished", "off"))).toBe(false)
    expect(shouldShowOverlay(frame("idle", "listening"))).toBe(true)
    expect(shouldShowOverlay(frame("idle", "connecting"))).toBe(true)
    expect(shouldShowOverlay(frame("planned", "off"))).toBe(true)
    expect(shouldShowOverlay(frame("confirming", "off"))).toBe(true)
  })

  test("the newest confirm dialog wins and others are ignored", () => {
    const confirm = { id: "a", method: "confirm" }
    const input = { id: "b", method: "input" }
    const confirm2 = { id: "c", method: "confirm" }
    expect(lastConfirmDialog([])).toBeUndefined()
    expect(lastConfirmDialog([confirm, input])).toEqual(confirm)
    expect(lastConfirmDialog([confirm, input, confirm2])).toEqual(confirm2)
    expect(lastConfirmDialog([input])).toBeUndefined()
  })
})

describe("overlay helpers", () => {
  test("orb colour follows the run first, then the call", () => {
    expect(orbColor("confirming", "off", false)).toBe("#f59e0b")
    for (const phase of ["thinking", "planned", "acting", "acted"] as const) expect(orbColor(phase, "off", false)).toBe("#3b82f6")
    expect(orbColor("finished", "off", false)).toBe("#22c55e")
    expect(orbColor("failed", "off", false)).toBe("#ef4444")
    expect(orbColor("stopped", "off", false)).toBe("#9ca3af")
    expect(orbColor("idle", "connecting", false)).toBe("#f59e0b")
    expect(orbColor("idle", "listening", false)).toBe("#22c55e")
    expect(orbColor("idle", "listening", true)).toBe("#9ca3af")
    expect(orbColor("idle", "speaking", false)).toBe("#3b82f6")
    expect(orbColor("idle", "off", false)).toBe("#9ca3af")
  })

  test("the ring is painted only while a target is in play", () => {
    expect(ringColor("planned")).toBe("#3b82f6")
    expect(ringColor("acting")).toBe("#3b82f6")
    expect(ringColor("acted")).toBe("#3b82f6")
    expect(ringColor("confirming")).toBe("#f59e0b")
    for (const phase of ["idle", "listening", "thinking", "finished", "failed", "stopped"] as const) expect(ringColor(phase)).toBeNull()
  })

  test("the orb swells with the level and never past a quarter", () => {
    expect(orbScale(0)).toBe(1)
    expect(orbScale(0.5)).toBe(1.125)
    expect(orbScale(1)).toBe(1.25)
    expect(orbScale(2)).toBe(1.25)
    expect(orbScale(-1)).toBe(1)
    expect(orbScale(Number.NaN)).toBe(1)
  })

  test("the caption falls back to the call when the run is silent", () => {
    expect(captionFor(frame("idle", "off"))).toBe("")
    expect(captionFor(frame("idle", "connecting"))).toBe("连接中…")
    expect(captionFor(frame("idle", "listening", false))).toBe("在听…")
    expect(captionFor(frame("idle", "listening", true))).toBe("按住 ⌃⇧Space 说话")
    expect(captionFor(frame("idle", "thinking"))).toBe("想一想…")
    expect(captionFor(frame("idle", "speaking"))).toBe("")
    const talking = frame("planned", "listening")
    talking.state.caption = "准备点击"
    expect(captionFor(talking)).toBe("准备点击")
  })

  test("the confirm card shows only while confirming", () => {
    expect(showConfirm(frame("confirming"))).toBe(true)
    expect(showConfirm(frame("planned"))).toBe(false)
  })

  test("mode options cover every mode with a label", () => {
    const options = modeOptions()
    expect(options.map(option => option.mode)).toEqual([...COMPANION_MODES])
    expect(options.every(option => option.label.length > 0)).toBe(true)
  })
})

describe("frameFromPayload", () => {
  const good = {
    state: { phase: "planned", target: { frame: { x: 1, y: 2, w: 3, h: 4 }, window: { x: 0, y: 0, w: 100, h: 100 }, app: "Demo", title: "Demo" }, caption: "准备点击", confirm: null, status: null, note: null, step: 1, actions: 0, decisions: 1, toolCallId: "c", seq: 3 },
    call: { state: "listening", muted: false, level: 0.2 },
    mode: "background",
  }

  test("a well-formed frame round-trips", () => {
    expect(frameFromPayload(good)).toEqual({ state: { ...good.state, status: null, timing: { decisionMs: null, actionMs: null } }, call: good.call, mode: "background", escX2: false })
    const timed = frameFromPayload({ ...good, state: { ...good.state, timing: { decisionMs: 320.6, actionMs: "x", other: 1 } } })
    expect(timed?.state.timing).toEqual({ decisionMs: 321, actionMs: null })
    expect(frameFromPayload({ ...good, state: { ...good.state, timing: "slow" } })?.state.timing).toEqual({ decisionMs: null, actionMs: null })
    expect(frameFromPayload({ ...good, state: { ...good.state, timing: { decisionMs: -1 } } })?.state.timing?.decisionMs).toBeNull()
    expect(frameFromPayload({ ...good, escX2: true })?.escX2).toBe(true)
    expect(frameFromPayload({ ...good, escX2: "yes" })?.escX2).toBe(false)
    const built = buildFrame(initialCompanionState(), { state: "off", error: null, muted: false, turns: [], level: 0, outputLevel: 0, engineId: "" }, "guide", true)
    expect(frameFromPayload(JSON.parse(JSON.stringify(built)))).toEqual(built)
    expect(built.escX2).toBe(true)
  })

  test("defaults are filled in rather than dropped", () => {
    const minimal = frameFromPayload({ state: { phase: "idle" }, call: { state: "off" }, mode: "drive" })
    expect(minimal?.state).toEqual(initialCompanionState())
    expect(minimal?.call).toEqual({ state: "off", muted: false, level: 0 })
    expect(minimal?.mode).toBe("drive")
    expect(minimal?.escX2).toBe(false)
  })

  test("bad frames are null", () => {
    expect(frameFromPayload(null)).toBeNull()
    expect(frameFromPayload("frame")).toBeNull()
    expect(frameFromPayload({})).toBeNull()
    expect(frameFromPayload({ ...good, mode: "turbo" })).toBeNull()
    expect(frameFromPayload({ ...good, mode: undefined })).toBeNull()
    expect(frameFromPayload({ ...good, state: { ...good.state, phase: "flying" } })).toBeNull()
    expect(frameFromPayload({ ...good, call: { ...good.call, state: "yelling" } })).toBeNull()
    expect(frameFromPayload({ ...good, call: "listening" })).toBeNull()
  })

  test("a malformed target or confirm is dropped, not drawn", () => {
    const badTarget = frameFromPayload({ ...good, state: { ...good.state, target: { frame: { x: Number.NaN, y: 0, w: 1, h: 1 } } } })
    expect(badTarget?.state.target).toBeNull()
    const halfTarget = frameFromPayload({ ...good, state: { ...good.state, target: { window: { x: 0, y: 0, w: 10, h: 10 }, app: 7 } } })
    expect(halfTarget?.state.target).toEqual({ window: { x: 0, y: 0, w: 10, h: 10 }, app: "", title: "" })
    const badConfirm = frameFromPayload({ ...good, state: { ...good.state, confirm: { summary: 5 } } })
    expect(badConfirm?.state.confirm).toBeNull()
    const confirm = frameFromPayload({ ...good, state: { ...good.state, phase: "confirming", confirm: { summary: "是否执行？" } } })
    expect(confirm?.state.confirm).toEqual({ summary: "是否执行？" })
    const badLevel = frameFromPayload({ ...good, call: { ...good.call, level: "loud" } })
    expect(badLevel?.call.level).toBe(0)
  })
})
