import { readLocalState, writeLocalState } from "./local-state"
import { LazyStore } from "@tauri-apps/plugin-store"

/**
 * Durable storage for the few values whose loss actually hurts.
 *
 * `localStorage` lives in the WebView's own storage area. It survives restarts,
 * but it is the renderer's data: the system clears it under storage pressure,
 * and "clear cache" and "clear app data" take it with them. Losing a pairing URI
 * there means walking to the computer and re-pairing by hand, and losing the
 * mobile-access intent means the phone cannot come back on its own.
 *
 * # Why this is a mirror and not a replacement
 *
 * Every reader of these values is synchronous — the pairing URI is read while
 * React builds its first state, and the screen preferences during render.
 * `plugin-store` is asynchronous, so making it the only source would mean making
 * the whole app's initial state async, which is a rewrite far larger than the
 * problem. Instead:
 *
 * * **writes** go to both, so the durable copy is always current;
 * * **reads** stay on `localStorage`, unchanged and synchronous;
 * * **startup** copies the durable copy back in, so a cleared WebView storage
 *   is repaired rather than noticed.
 *
 * The plugin owns the file; this module only decides which keys are worth it.
 */

/** Keys worth surviving a WebView storage clear. */
const DURABLE_KEYS = [
  // The phone cannot reach the computer without this.
  "orbit.remote.pairing.v1",
  // Whether mobile access should come back after a restart.
  "orbit.remote.hostEnabled",
  "orbit.remote.transport",
  // Preferences the user set deliberately, in the screen channel and the shell.
  "orbit.screen.prefs.v1",
  "orbit.screen.prefs.v2",
  "orbit.screen.pip.v1",
  // Which project was open. Losing it drops the user back to the picker while
  // the pairing — which is mirrored — survives, which is an odd half-state.
  "pi-gui.cwd",
  "pi-gui.workspaceMode",
  // Where a launch lands, and whether Orbit holds the machine awake while it
  // runs. Both are deliberate preferences; losing them changes the daily
  // behaviour of the app rather than costing one click.
  "orbit.startup.panel",
  "orbit.keepAwake",
  // Whether the composer offers prompt completions. It is a deliberate choice
  // (each one costs a model call), so it should not be forgotten by a storage clear.
  "orbit.promptSuggestion",
  // "Don't ask again" for the browser-login import. A dismissal the user asked
  // for must not come back because the WebView's storage was cleared.
  "orbit.browserImport.dismissed",
  "orbit.browserImport.dismissed.v2",
  "orbit.browserImport.dismissed.cef.v1",
  "pi-gui.sidebarOpen",
  "pi-gui.sidebarOpen.narrow",
  // Whether the phone should hold its pairing connection while the app is in
  // the background. A phone that lost this would silently stop being reachable
  // between two launches, which is the same class as losing the pairing itself.
  "orbit.background.connection",
  // 引导模式：运行中回车是插进当前回合还是排队。改错了会让每一轮的手感都不对，
  // 所以它和别的偏好一样要能挺过一次 WebView 存储清理。
  "orbit.steerMode",
  // 用户在顶部标签栏主动关掉的会话：不能因为窗口重载或 WebView 存储被清又整排冒出来。
  "orbit.closedTitleSessions.v1",
  // Companion（按住说话的浮层）：快捷键、语音引擎和模式都是用户特意设的，清掉就得重新教一遍。
  "pi-gui.companionTalkShortcut",
  "pi-gui.companionMode",
  "pi-gui.companionVoiceEngine",
  // 独立桌面操控模块（Orbit Desktop Companion）全部偏好设置
  "pi-gui.desktopCompanionPrefs",
] as const

const STORE_FILE = "orbit-state.json"

let store: LazyStore | null = null

function durableStore(): LazyStore | null {
  if (store) return store
  try {
    store = new LazyStore(STORE_FILE)
  } catch {
    // Browser preview (`bun run dev`) has no Tauri backend. The mirror is a
    // durability improvement, not a requirement, so its absence is silent.
    store = null
  }
  return store
}

// A local change made while the native read is pending wins, including deletions.
let restoring: Promise<void> | undefined
const changedDuringRestore = new Set<string>()

export function restorePersistentState(): Promise<void> {
  if (restoring) return restoring
  const target = durableStore()
  if (!target) return Promise.resolve()
  restoring = target.entries<unknown>().then(entries => {
    const values = new Map(entries)
    for (const key of DURABLE_KEYS) {
      const value = values.get(key)
      if (typeof value === "string" && !changedDuringRestore.has(key) && readLocalState(key) === null) {
        writeLocalState(key, value)
      }
    }
  }).catch(() => {
    // The renderer can start with local defaults when durable storage is unavailable.
  }).finally(() => {
    changedDuringRestore.clear()
    restoring = undefined
  })
  return restoring
}

/**
 * Record a value durably.
 *
 * Called after the `localStorage` write so the synchronous path never waits on
 * it. Failures are ignored for the same reason `restorePersistentState` is
 * forgiving: durability is a safety net, not a dependency.
 */
export function persistState(key: string, value: string | null): void {
  if (!(DURABLE_KEYS as readonly string[]).includes(key)) return
  if (restoring) changedDuringRestore.add(key)
  const target = durableStore()
  if (!target) return
  void (value === null ? target.delete(key) : target.set(key, value)).catch(() => undefined)
}
