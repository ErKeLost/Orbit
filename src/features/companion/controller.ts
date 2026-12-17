/**
 * Companion controller: the side that acts.
 *
 * One instance lives in the main window for as long as the app does. It
 * owns the two global shortcuts (push-to-talk and the kill switch), follows
 * the voice call's bound session, folds that session's `gui_task` progress
 * into overlay state, and keeps the overlay window placed over the driven
 * app. The overlay itself never talks to Pi: everything it asks for arrives
 * here as an action and is answered with the same calls the chat surface
 * already uses (`answerDialog`, `abort`, the mode commands).
 *
 * Nothing here changes the default Pi session. The voice call opens its own
 * session, as it always has; this controller only sets that session's
 * companion mode and enables Computer Use on it.
 */
import { isTauri } from "@tauri-apps/api/core"
import { emitTo, listen } from "@tauri-apps/api/event"
import { isRegistered, register, unregister } from "@tauri-apps/plugin-global-shortcut"
import { invoke } from "@/lib/native"
import { persistState } from "@/lib/persistent"
import { answerDialog, request, subscribeSessionEvents, syncComputerUseMode } from "@/lib/rpc"
import { useWorkspace } from "@/lib/store"
import { voiceCall } from "@/features/voice/model/call"
import { voiceBinding } from "@/features/voice/model/binding"
import {
  COMPANION_ACTION_EVENT,
  COMPANION_KILL_EVENT,
  COMPANION_KILL_SHORTCUT,
  COMPANION_LABEL,
  COMPANION_MODE_KEY,
  COMPANION_STATE_EVENT,
  DEFAULT_COMPANION_TALK_SHORTCUT,
  actionFromPayload,
  buildFrame,
  companionModeCommand,
  lastConfirmDialog,
  readCompanionMode,
  readCompanionTalkShortcut,
  runActive,
  shouldShowOverlay,
  talkStep,
  writeCompanionMode,
  type CompanionMode,
} from "./model/bridge"
import { reduceCompanionEvent, initialCompanionState, type CompanionState } from "./model/intents"
import { overlayRect, rectChanged, type Rect } from "./model/geometry"

/** How long the result stays on screen after a run ends with the call down. */
const HIDE_DELAY_MS = 4_000
/** How often the bound session is looked for while a call is opening. */
const ATTACH_POLL_MS = 150
/** Give up attaching after this long; the call opens a session within a second or two. */
const ATTACH_TIMEOUT_MS = 8_000

class CompanionController {
  private state: CompanionState = initialCompanionState()
  private mode: CompanionMode = readCompanionMode()
  private connectionId: string | null = null
  private unsubscribeSession: (() => void) | null = null
  private overlayRect: Rect | null = null
  private shown = false
  private hideTimer: ReturnType<typeof setTimeout> | null = null
  private attachTimer: ReturnType<typeof setInterval> | null = null
  private attachStartedAt = 0
  /** True once the Esc×2 tap is live, so the overlay can say so. */
  private escX2 = false
  private disposed = false
  private cleanups: Array<() => void> = []

  constructor() {
    this.installShortcuts()
    void listen(COMPANION_ACTION_EVENT, event => {
      const action = actionFromPayload(event.payload)
      if (action) this.handle(action)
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
    this.untilDisposed(voiceCall.subscribe(() => this.onCallChange()))
    this.untilDisposed(() => this.detach())
    // A call that is already up when this instance starts (a restart after a
    // settings change) is followed from the first tick rather than from the
    // next call event, which may never come.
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
    // The talk key is the stored one; when another app owns it, the default
    // gets its chance. The kill key is fixed. Each registration cleans up its
    // own shortcut on dispose, and a key another app owns is not a reason to
    // fail the feature: the overlay's buttons still work.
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
    void install(stored, pressed => this.talk(pressed), stored === DEFAULT_COMPANION_TALK_SHORTCUT ? undefined : () => install(DEFAULT_COMPANION_TALK_SHORTCUT, pressed => this.talk(pressed)))
    void install(COMPANION_KILL_SHORTCUT, pressed => { if (pressed) this.stop() })
  }

  // ------------------------------------------------------------ talk

  private talk(pressed: boolean) {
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
      // "off" only counts as giving up once the call had a moment to come up:
      // `start()` may still be connecting on the first tick.
      if (Date.now() - this.attachStartedAt > ATTACH_TIMEOUT_MS || (Date.now() - this.attachStartedAt > 1_000 && voiceCall.getSnapshot().state === "off")) this.stopAttachPoll()
    }, ATTACH_POLL_MS)
  }

  private stopAttachPoll() {
    if (this.attachTimer) clearInterval(this.attachTimer)
    this.attachTimer = null
  }

  /** Follows one session: enables Computer Use and sets the mode on it, then watches its events. */
  private attach(connectionId: string) {
    this.detach()
    this.connectionId = connectionId
    void syncComputerUseMode(connectionId, true).catch(() => undefined)
    void request(companionModeCommand(this.mode), 30_000, connectionId).catch(() => undefined)
    this.unsubscribeSession = subscribeSessionEvents(connectionId, observed => {
      const next = reduceCompanionEvent(this.state, observed.event)
      if (next === this.state) return
      this.state = next
      this.onStateChange()
    })
  }

  private detach() {
    this.unsubscribeSession?.()
    this.unsubscribeSession = null
    this.connectionId = null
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
    } else if (this.hideTimer === null && voiceCall.getSnapshot().state === "off") {
      this.scheduleHide()
    }
    this.publish()
  }

  private onCallChange() {
    const call = voiceCall.getSnapshot()
    if (call.state === "off") {
      if (!runActive(this.state)) this.scheduleHide()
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
      void invoke("companion_hide").catch(() => undefined)
    }, HIDE_DELAY_MS)
  }

  private clearHideTimer() {
    if (this.hideTimer !== null) clearTimeout(this.hideTimer)
    this.hideTimer = null
  }

  private frame() {
    return buildFrame(this.state, voiceCall.getSnapshot(), this.mode, this.escX2)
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

  /** The kill switch: abort the run, cut the speech, clear the overlay, leave the call up. */
  private stop() {
    const active = runActive(this.state)
    const connectionId = this.connectionId
    if (active && connectionId) void request({ type: "abort" }, 60_000, connectionId).catch(() => undefined)
    voiceCall.interrupt()
    if (active) {
      this.state = { ...this.state, phase: "stopped", status: "aborted", caption: "已停止", confirm: null, seq: this.state.seq + 1 }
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

  /** Answers the newest confirmation on the bound session; the voice path answers the same dialog. */
  private confirm(accept: boolean) {
    if (this.state.phase !== "confirming") return
    const dialog = lastConfirmDialog(useWorkspace.getState().dialogs)
    if (!dialog) return
    const connectionId = this.connectionId ?? undefined
    void answerDialog(dialog, accept ? { confirmed: true } : { cancelled: true }, connectionId).catch(() => undefined)
    this.state = { ...this.state, phase: accept ? "acting" : "stopped", caption: accept ? "已确认" : "已拒绝", confirm: null, seq: this.state.seq + 1 }
    this.publish()
  }
}

let controller: CompanionController | null = null

/**
 * Installs the companion for the lifetime of the main window. A no-op
 * outside Tauri. One instance serves the process: a second install returns a
 * disposer that owns nothing, so only the first owner can take it down.
 */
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
