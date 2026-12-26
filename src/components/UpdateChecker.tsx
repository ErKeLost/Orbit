import { useEffect } from "react"
import { isTauri } from "@tauri-apps/api/core";
import { invoke } from "../lib/native";
import { getVersion } from "@tauri-apps/api/app"
import { toast as gooeyToast } from "../shared/ui/toast";
import { useWorkspace } from "../lib/store"
import {
  autoDownloadEnabled,
  installDesktopUpdate,
  requestUpdateRestart,
  STAGE_RETRY_MS,
  stageDesktopUpdate,
  useDesktopUpdate,
} from "../lib/desktop-update"
import { checkMobileUpdate, type MobileUpdate } from "../lib/mobile-update"

const RETRY_DELAY_MS = 3_000

type DesktopUpdateOptions = {
  notifyNoUpdate?: boolean
  /** The user pressed「检查更新」: say what is happening at each step instead of staying silent. */
  announce?: boolean
}

async function installMobileUpdate(update: MobileUpdate) {
  const installation = invoke("mobile_update_install", {
    url: update.downloadUrl,
    version: update.version,
  })
  gooeyToast.promise(installation, {
    loading: "正在下载 Android 更新，网络不好可能较慢",
    success: "下载完成，请在系统界面确认安装",
    error: "Android 更新下载失败，网络不稳定请稍后重试",
    showTimestamp: false,
  })
  await installation
}

export function offerMobileUpdate(update: MobileUpdate) {
  // 只出标题和操作按钮：release notes 长文案（英文、多行）在通知里没有阅读价值。
  gooeyToast.info(`发现 Orbit ${update.version}`, {
    duration: Infinity,
    showTimestamp: false,
    action: {
      label: "下载并安装",
      onClick: () => void installMobileUpdate(update),
    },
  })
}

/** The manual offer kept on screen when the package could not be fetched in the background. */
let manualToastId: number | null = null

function showManualOffer(version: string, description?: string) {
  if (manualToastId !== null) gooeyToast.dismiss(manualToastId)
  manualToastId = gooeyToast.info(`发现 Orbit ${version}`, {
    description,
    duration: Infinity,
    showTimestamp: false,
    action: { label: "更新并重启", onClick: () => void installDesktopUpdate() },
  })
}

function stagedToast(version: string) {
  gooeyToast.success(`Orbit ${version} 已就绪，重启后生效`, {
    showTimestamp: false,
    action: { label: "重启", onClick: requestUpdateRestart },
  })
}

/**
 * Decide what happens with an offered version: fetch it silently so a restart
 * can apply it, or (后台下载 off) only announce it. `announce` is the manual
 * check, which narrates each step.
 */
export function presentDesktopUpdate(version: string, isNewOffer: boolean, { announce = false } = {}): void {
  const state = useDesktopUpdate.getState()
  if (!autoDownloadEnabled()) {
    if (isNewOffer || announce) showManualOffer(version)
    return
  }
  if (state.phase === "ready" || state.phase === "installing") {
    if (announce) stagedToast(version)
    return
  }
  // The fetch already failed for this version and the manual offer is on screen:
  // try again later, not on every focus.
  if (!announce && state.phase === "failed" && state.failedAt !== null && Date.now() - state.failedAt < STAGE_RETRY_MS) return
  if (announce) {
    gooeyToast.info(`正在后台下载 Orbit ${version}`, { description: "下载完成后会提示重启，不会打断正在运行的任务。", showTimestamp: false })
  }
  void stageDesktopUpdate().then(ready => {
    const current = useDesktopUpdate.getState()
    // A newer version took over while this one was downloading; that one narrates itself.
    if (current.version !== version) return
    if (ready) {
      if (manualToastId !== null) gooeyToast.dismiss(manualToastId)
      manualToastId = null
      if (announce) stagedToast(version)
      return
    }
    if (current.failures <= 1 || announce) showManualOffer(version, "后台下载没有完成，可以在这里重新下载并安装。")
    else gooeyToast.warning("后台下载更新失败", { description: "网络恢复后会再试；也可以从侧栏底部手动更新。", showTimestamp: false })
  })
}

export async function checkForDesktopUpdate({ notifyNoUpdate = false, announce = false }: DesktopUpdateOptions = {}) {
  // 开发构建是裸二进制：更新器无法替换 .app，装了也只会装到构建时的版本。
  // 更新只对打包安装的正式版有意义。
  if (import.meta.env.DEV) {
    if (notifyNoUpdate) gooeyToast.success("开发构建不走更新器，请用打包安装版", { showTimestamp: false })
    return null
  }
  const current = await getVersion()
  const { check } = await import("@tauri-apps/plugin-updater")
  const update = await check()
  if (!update) {
    if (notifyNoUpdate) gooeyToast.success(`当前已是最新版本（${current}）`, { showTimestamp: false })
    return null
  }
  // The store keeps a persistent offer for the sidebar button; a version seen
  // before is not re-announced, so focus/online retries don't stack.
  const isNewOffer = useDesktopUpdate.getState().offer(update, update.version, update.body || "")
  presentDesktopUpdate(update.version, isNewOffer, { announce })
  // For the same version the store keeps the handle that owns the staged bytes.
  return useDesktopUpdate.getState().update
}

export function UpdateChecker() {
  const runtimeTarget = useWorkspace(state => state.runtimeTarget)
  useEffect(() => {
    if ((runtimeTarget !== "desktop" && runtimeTarget !== "mobile") || import.meta.env.DEV || !isTauri()) return

    let disposed = false
    let checking = false
    const checkOnce = async () => {
      if (disposed || checking || document.visibilityState === "hidden") return
      checking = true
      try {
        if (runtimeTarget === "mobile") {
          const update = await checkMobileUpdate(await getVersion())
          if (update && !disposed) offerMobileUpdate(update)
          return
        }
        if (!disposed) await checkForDesktopUpdate()
      } catch (error) {
        if (!disposed) gooeyToast.warning("自动更新检查失败", {
          description: `${error instanceof Error ? error.message : String(error)}；网络恢复后会自动重试。`,
          showTimestamp: false,
        })
        throw error
      } finally {
        checking = false
      }
    }
    const retry = () => { void checkOnce().catch(() => undefined) }
    const startup = window.setTimeout(retry, RETRY_DELAY_MS)
    window.addEventListener("online", retry)
    window.addEventListener("focus", retry)
    // Re-run when the window becomes visible after a background launch.
    document.addEventListener("visibilitychange", retry)
    return () => {
      disposed = true
      window.clearTimeout(startup)
      window.removeEventListener("online", retry)
      window.removeEventListener("focus", retry)
      document.removeEventListener("visibilitychange", retry)
    }
  }, [runtimeTarget])

  return null
}
