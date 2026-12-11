import { syncBrowserView, type BrowserViewStatus, type ViewRect } from "./browser-view"

const owners = new Map<string, symbol>()
const pending = new Map<string, Promise<unknown>>()
const NATIVE_OCCLUSION_SELECTOR = '[role="dialog"][aria-modal="true"], [data-native-view-occluded]'
const occlusionListeners = new Set<() => void>()
let occlusionObserver: MutationObserver | null = null
let lastOccluded = false

/** Whether a modal dialog or command palette currently sits over native child views. */
export function isNativeViewOccluded(): boolean {
  return typeof document !== "undefined" && document.querySelector(NATIVE_OCCLUSION_SELECTOR) !== null
}

function checkOcclusion() {
  const next = isNativeViewOccluded()
  if (next === lastOccluded) return
  lastOccluded = next
  for (const listener of [...occlusionListeners]) listener()
}

export function subscribeNativeViewOcclusion(listener: () => void): () => void {
  occlusionListeners.add(listener)
  if (!occlusionObserver && typeof MutationObserver !== "undefined" && typeof document !== "undefined" && document.body) {
    lastOccluded = isNativeViewOccluded()
    occlusionObserver = new MutationObserver(checkOcclusion)
    occlusionObserver.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["aria-modal", "data-native-view-occluded", "role"],
    })
  }
  return () => {
    occlusionListeners.delete(listener)
    if (occlusionListeners.size === 0 && occlusionObserver) {
      occlusionObserver.disconnect()
      occlusionObserver = null
    }
  }
}

/** Serialize native placement and fence a surface's late hide when PiP takes over. */
export function claimBrowserSurface(tab: string) {
  const owner = Symbol(tab)
  owners.set(tab, owner)
  let box: ViewRect | undefined
  let revision = 0
  const enqueue = (action: () => Promise<BrowserViewStatus | undefined>) => {
    const result = (pending.get(tab) ?? Promise.resolve()).catch(() => undefined).then(action)
    pending.set(tab, result)
    void result.finally(() => { if (pending.get(tab) === result) pending.delete(tab) }).catch(() => undefined)
    return result
  }
  return {
    present(rect: ViewRect, url?: string, visible = true, background = false, scope?: string) {
      box = rect
      const current = ++revision
      return enqueue(() => owners.get(tab) === owner && current === revision ? syncBrowserView(tab, rect, url, visible, background, scope) : Promise.resolve(undefined))
    },
    release() {
      if (owners.get(tab) !== owner) return
      owners.delete(tab)
      const last = box
      if (last) void enqueue(() => !owners.has(tab) ? syncBrowserView(tab, last, undefined, false) : Promise.resolve(undefined)).catch(() => undefined)
    },
  }
}
