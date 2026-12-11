import { useEffect, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { Copy, Minus, Square, X } from "../../shared/ui/icons";
import { CAPTION_HEIGHT, captionControls } from "../../lib/platform";

type ResizeDirection = Parameters<ReturnType<typeof getCurrentWindow>["startResizeDragging"]>[0];

const RESIZE_DIRECTIONS: readonly ResizeDirection[] = [
  "North",
  "South",
  "East",
  "West",
  "NorthWest",
  "NorthEast",
  "SouthWest",
  "SouthEast",
];

/**
 * Windows 的窗口按钮：最小化 / 最大化 / 关闭。
 *
 * macOS 走 `titleBarStyle: Overlay`，红绿灯由系统画在页面左上角；Windows 没有这一层，
 * 原来顶着一条白色原生标题栏。`tauri.windows.conf.json` 把 `decorations` 关掉之后，
 * 这三个按钮得由页面自己画：固定在窗口右上角、和系统的一样贴边，各页面的顶部标题条
 * 用 `data-window-controls-pad` 让出这一段（见 orbit-theme.css）。只在 Windows 桌面端
 * 渲染，macOS / Linux / 手机端不受影响。
 */
// 标题条的让位要在第一帧就有：这是纯平台判断，模块加载时就能定。
if (typeof document !== "undefined" && captionControls()) {
  document.documentElement.dataset.windowControls = "caption";
}

export function WindowControls() {
  const [maximized, setMaximized] = useState(false);
  useEffect(() => {
    if (!captionControls()) return;
    const current = getCurrentWindow();
    let disposed = false;
    const refresh = () => void current.isMaximized().then((value) => { if (!disposed) setMaximized(value); }).catch(() => undefined);
    refresh();
    const unlisten = current.onResized(refresh).catch(() => undefined);
    return () => {
      disposed = true;
      void unlisten.then((stop) => stop?.());
    };
  }, []);
  if (!captionControls()) return null;
  const current = getCurrentWindow();
  const act = (run: () => Promise<unknown>) => () => void run().catch(() => undefined);
  return (
    <>
      {!maximized
        ? RESIZE_DIRECTIONS.map((direction) => (
            <div
              key={direction}
              role="presentation"
              aria-hidden="true"
              data-window-resize={direction}
              className={`window-resize-handle window-resize-${direction.toLowerCase()}`}
              onMouseDown={(event) => {
                if (event.button !== 0) return;
                event.preventDefault();
                void current.startResizeDragging(direction).catch(() => undefined);
              }}
            />
          ))
        : null}
      <div className="window-controls" role="group" aria-label="窗口" style={{ height: CAPTION_HEIGHT }}>
        <button type="button" aria-label="最小化" title="最小化" onClick={act(() => current.minimize())}>
          <Minus className="size-2.5" strokeWidth={1.5} />
        </button>
        <button
          type="button"
          aria-label={maximized ? "还原" : "最大化"}
          title={maximized ? "还原" : "最大化"}
          aria-pressed={maximized}
          onClick={act(() => current.toggleMaximize())}
        >
          {maximized ? <Copy className="size-2.5" strokeWidth={1.5} /> : <Square className="size-2.5" strokeWidth={1.5} />}
        </button>
        <button type="button" className="window-controls-close" aria-label="关闭" title="关闭" onClick={act(() => current.close())}>
          <X className="size-3" strokeWidth={1.5} />
        </button>
      </div>
    </>
  );
}
