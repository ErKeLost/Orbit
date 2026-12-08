/**
 * The one place that answers "which platform is this webview on".
 *
 * `navigator.platform` is what every surface here already read (Tauri's webview
 * keeps it accurate on macOS/Windows/Linux), so this stays a single read
 * instead of a copy per module.
 */
import { isTauri } from "@tauri-apps/api/core";
export const IS_MAC =
  typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);

export const IS_WIN =
  typeof navigator !== "undefined" && /Win/i.test(navigator.platform);

/** The platform's primary modifier, as it is spelled inside a label. */
export const MOD = IS_MAC ? "⌘" : "Ctrl+";

/**
 * Windows 桌面端没有系统标题栏：`tauri.windows.conf.json` 关掉了 `decorations`，
 * 最小化 / 最大化 / 关闭由页面自己画（`features/shell/WindowControls.tsx`），
 * 固定在窗口右上角、`CAPTION_HEIGHT` 这么高。macOS 走系统 overlay，Linux 保留原生边框，
 * 手机端和浏览器预览都没有这一层。
 */
export const CAPTION_HEIGHT = 40;

export function captionControls(): boolean {
  return IS_WIN && isTauri();
}
