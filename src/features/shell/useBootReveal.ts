import { useEffect, useRef } from "react";
import { useAppearance } from "../../lib/appearance";
import {
  decodeHomeWallpaper,
  nextPaint,
  ONLINE_BUDGET_MS,
  revealWhenReady,
} from "../../lib/boot-reveal";
import { useWorkspace } from "../../lib/store";

/** 会话连上，或者等够 `budgetMs`——谁先到算谁；离开时一定退订。 */
function waitForConnection(budgetMs: number): Promise<void> {
  if (useWorkspace.getState().connection === "online") return Promise.resolve();
  return new Promise((resolve) => {
    let finished = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let unsubscribe: (() => void) | undefined;
    const finish = () => {
      if (finished) return;
      finished = true;
      if (timer) clearTimeout(timer);
      unsubscribe?.();
      resolve();
    };
    unsubscribe = useWorkspace.subscribe((state) => {
      if (state.connection === "online") finish();
    });
    timer = setTimeout(finish, budgetMs);
  });
}

/**
 * 页面「可以见了」的那一刻报给 Rust，换掉启动画面（`src-tauri/src/splash.rs`）。
 *
 * 就绪 = 桌面端 + 运行时发现已落位（scope 已定、启动页已切）+ 那之后的一帧
 * 画完 + 首页银河解码好（设了壁纸就不用）+ 会话连上（最多再等一小会儿）。
 * 每一环都有上限，整体另有硬上限（`revealWhenReady`）：启动再慢也不会把人
 * 永远留在 splash 上。只在挂载后跑一次；⌘R 重载会重新走一遍，Rust 那边幂等。
 */
export function useBootReveal(discoverySettled: boolean) {
  const desktop = useWorkspace((state) => state.runtimeTarget === "desktop");
  const armed = useRef(false);
  useEffect(() => {
    if (!desktop || !discoverySettled || armed.current) return;
    armed.current = true;
    const ready = (async () => {
      await nextPaint();
      if (!useAppearance.getState().chatBackground) await decodeHomeWallpaper();
      await waitForConnection(ONLINE_BUDGET_MS);
    })();
    void revealWhenReady(ready);
  }, [desktop, discoverySettled]);
}
