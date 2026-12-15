import { useEffect } from "react";

/**
 * macOS 上 Tauri 使用系统 WKWebView。WebKit 绘制原生选区时会额外填充
 * “selection gaps”（RenderBlock::blockSelectionGap / logicalRightSelectionGap）：
 * 行尾到容器右边缘、段落之间、表格单元格周围都会被涂满选区色。
 * Chromium（Codex 等 Electron 应用）不画这些间隙，所以选区只包住文字。
 *
 * 做法：聊天区原生 ::selection 设为极淡透明（间隙随之不可见），再用
 * CSS Custom Highlight API 把同一选区只画在文字上。选区本身、复制、
 * 拖选行为都保持原生，只替换绘制。
 *
 * 多个保活标签页（`KEEP_ALIVE_SURFACES`）会同时挂载多个 ChatPane：因此用模块级
 * 共享集合与单个 `selectionchange` 监听统一同步，避免隐藏标签页在选区变化时把当前
 * 可见标签页的 `chat-selection` 高亮误删掉。
 */
const HIGHLIGHT_NAME = "chat-selection";
const activeRoots = new Set<HTMLElement>();
let sharedFrame = 0;

function syncChatSelectionHighlight() {
  sharedFrame = 0;
  const highlights = typeof CSS !== "undefined" ? CSS.highlights : undefined;
  if (!highlights || typeof Highlight === "undefined") return;
  const selection = document.getSelection();
  const ranges: Range[] = [];
  if (selection && !selection.isCollapsed && activeRoots.size > 0) {
    for (let index = 0; index < selection.rangeCount; index++) {
      const range = selection.getRangeAt(index);
      for (const root of activeRoots) {
        if (!root.isConnected) continue;
        if (root.contains(range.commonAncestorContainer) || range.intersectsNode(root)) {
          ranges.push(range.cloneRange());
          break;
        }
      }
    }
  }
  if (ranges.length) highlights.set(HIGHLIGHT_NAME, new Highlight(...ranges));
  else highlights.delete(HIGHLIGHT_NAME);
}

function scheduleSharedSync() {
  if (!sharedFrame) sharedFrame = requestAnimationFrame(syncChatSelectionHighlight);
}

export function useSelectionHighlight(root: HTMLElement | null) {
  useEffect(() => {
    const highlights = typeof CSS !== "undefined" ? CSS.highlights : undefined;
    if (!root || !highlights || typeof Highlight === "undefined") return;
    root.classList.add("custom-selection-highlight");
    const first = activeRoots.size === 0;
    activeRoots.add(root);
    if (first) document.addEventListener("selectionchange", scheduleSharedSync);
    syncChatSelectionHighlight();
    return () => {
      activeRoots.delete(root);
      root.classList.remove("custom-selection-highlight");
      if (activeRoots.size === 0) {
        document.removeEventListener("selectionchange", scheduleSharedSync);
        if (sharedFrame) {
          cancelAnimationFrame(sharedFrame);
          sharedFrame = 0;
        }
        highlights.delete(HIGHLIGHT_NAME);
      } else {
        syncChatSelectionHighlight();
      }
    };
  }, [root]);
}
