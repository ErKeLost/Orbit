import { isTauri } from "@tauri-apps/api/core";
import { invoke } from "./native";
import { perfMark } from "./perf-monitor";

/**
 * 启动揭示（`src-tauri/src/splash.rs` 的另一半）。
 *
 * 桌面端启动时主窗口藏在 splash 底下跑；页面走到「可以见了」由这里报给 Rust，
 * Rust 淡出 splash、把主窗口亮出来。就绪的判定故意保守——运行时发现落位、
 * 下一帧画完、首页银河解码好、会话连上——但每一环都有上限，再慢也不会把
 * 用户永远留在 splash 上。浏览器预览和手机没有 splash，这里直接不跑。
 */
export type RevealReason = "ready" | "deadline";

/** 等下一帧的上限：窗口若被系统判成隐藏，rAF 永远不来，不能被它卡住。 */
export const PAINT_BUDGET_MS = 160;
/** 首页银河图解码的等待上限：超了就先揭示，银河在它自己的下一帧补上。 */
export const WALLPAPER_BUDGET_MS = 400;
/** 会话连上的额外等待：连不上也要揭示，composer 自己会显示连接中。 */
export const ONLINE_BUDGET_MS = 500;
/** 整个启动的硬上限。 */
export const REVEAL_DEADLINE_MS = 4000;

/** 空会话背景的原图（`GalaxyDotBackground`），预先解一遍，揭示时它已经在画布上。 */
export const HOME_WALLPAPER_SOURCE = "/orbit-galaxy.png";

export function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 下一帧画完，或者超时——谁先到算谁。 */
export function nextPaint(): Promise<void> {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      resolve();
    };
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(() => requestAnimationFrame(finish));
    }
    void wait(PAINT_BUDGET_MS).then(finish);
  });
}

/** 首页银河：先解码好。加载失败、或太久，都按完成处理。 */
export function decodeHomeWallpaper(source = HOME_WALLPAPER_SOURCE): Promise<void> {
  return new Promise((resolve) => {
    if (typeof Image === "undefined") {
      resolve();
      return;
    }
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      resolve();
    };
    const image = new Image();
    image.onload = finish;
    image.onerror = finish;
    image.src = source;
    void wait(WALLPAPER_BUDGET_MS).then(finish);
  });
}

/** 向 Rust 报就绪。`perfMark` 落在时间线上，HUD 里能看到 splash 换掉的那一刻。
 * 只在桌面端被调用；`invoke` 仍走 `lib/native.ts` 的路由，和其它命令一样。 */
export async function revealMainWindow(reason: RevealReason): Promise<void> {
  perfMark("reveal", reason);
  if (!isTauri()) return;
  await invoke("reveal_main_window", { reason }).catch(() => undefined);
}

/** `ready` 和硬上限赛跑；输的那条路不再有人等。 */
export async function revealWhenReady(
  ready: Promise<void>,
  reveal: (reason: RevealReason) => Promise<void> = revealMainWindow,
  deadlineMs = REVEAL_DEADLINE_MS,
): Promise<RevealReason> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<"deadline">((resolve) => {
    timer = setTimeout(() => resolve("deadline"), deadlineMs);
  });
  const reason = await Promise.race([ready.then(() => "ready" as const), deadline]);
  if (timer) clearTimeout(timer);
  await reveal(reason);
  return reason;
}
