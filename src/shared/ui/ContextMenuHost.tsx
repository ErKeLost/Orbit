import { isTauri } from "@tauri-apps/api/core";
import { useEffect } from "react";
import { setQuote } from "../../features/chat/quoteStore";
import {
  buildEditableMenuItems,
  buildImageMenuItems,
  buildLinkMenuItems,
  closeContextImage,
  closeContextMenu,
  copyText,
  MOD_KEY,
  openContextMenu,
  openExternalLink,
  useContextLightboxState,
  useContextMenuState,
} from "./contextMenu";
import { MenuItem, MenuSeparator, PointMenu } from "./controls";
import { ImageLightbox } from "./ImageLightbox";
import { Copy, Quote, Search } from "./icons";

function isTextEditable(el: Element | null): el is HTMLInputElement | HTMLTextAreaElement {
  if (el instanceof HTMLTextAreaElement) return true;
  if (el instanceof HTMLInputElement) {
    const nonText = new Set(["button", "checkbox", "color", "file", "hidden", "image", "radio", "range", "reset", "submit"]);
    return !nonText.has(el.type);
  }
  return false;
}

/**
 * 全局右键菜单宿主 + 兜底上下文检测。
 *
 * 任何组件都可以直接调用 `openContextMenu(event, ...)`，无需各自维护 state 与 Portal。
 * 如果一个右键事件冒泡到 `window` 时还没有被具体组件接管（`!event.defaultPrevented`），
 * 这里会根据光标下的元素（输入框、链接、图片、文本选区）自动给出原生级右键菜单；
 * 桌面端空白处也会屏蔽 WebView 原生「重新加载」菜单（开发模式下按住 Alt 可保留检查元素）。
 */
export function ContextMenuHost() {
  const menu = useContextMenuState();
  const lightbox = useContextLightboxState();

  useEffect(() => {
    const onContextMenu = (event: MouseEvent) => {
      if (event.defaultPrevented) return;
      // 开发模式下按住 Alt+右键 保留 WebView 的「检查元素」方便调试。
      if (import.meta.env.DEV && event.altKey) return;

      const rawTarget = event.target;
      const target = rawTarget instanceof Element ? rawTarget : rawTarget instanceof Node ? rawTarget.parentElement : null;
      if (!target) return;

      // 1. 文本输入框 / textarea
      const editable = target.closest("textarea, input");
      if (isTextEditable(editable)) {
        openContextMenu(event, {
          label: "编辑操作",
          width: 210,
          items: buildEditableMenuItems(editable),
        });
        return;
      }

      // 2. 任意未自定义右键的超链接
      const anchor = target.closest<HTMLAnchorElement>("a[href]");
      const href = anchor?.getAttribute("href")?.trim();
      if (anchor && href && /^(?:https?|mailto):/i.test(href)) {
        const allowPanel = !/^mailto:/i.test(href);
        openContextMenu(event, {
          label: "链接操作",
          width: 224,
          items: buildLinkMenuItems({
            href,
            label: anchor.textContent ?? "",
            allowPanel,
          }),
        });
        return;
      }

      // 3. 任意未自定义右键的图片
      const img = target.closest<HTMLImageElement>("img[src]");
      if (img && img.src) {
        openContextMenu(event, {
          label: "图片操作",
          width: 216,
          items: buildImageMenuItems({
            src: img.currentSrc || img.src,
            alt: img.alt,
            rawSrc: img.getAttribute("src") ?? undefined,
          }),
        });
        return;
      }

      // 4. 选中文本兜底
      const selectedText = window.getSelection()?.toString().trim() ?? "";
      if (selectedText) {
        const preview = selectedText.length > 20 ? `${selectedText.slice(0, 20)}…` : selectedText;
        openContextMenu(event, {
          label: "文字操作",
          width: 224,
          items: [
            {
              label: "复制",
              icon: <Copy strokeWidth={1.75} />,
              shortcut: `${MOD_KEY}C`,
              onSelect: () => copyText(selectedText, "已复制"),
            },
            {
              label: "引用到对话",
              icon: <Quote strokeWidth={1.75} />,
              onSelect: () => setQuote({ role: "assistant", text: selectedText }),
            },
            { type: "separator" },
            {
              label: `搜索「${preview}」`,
              icon: <Search strokeWidth={1.75} />,
              onSelect: () => openExternalLink(`https://www.google.com/search?q=${encodeURIComponent(selectedText)}`),
            },
          ],
        });
        return;
      }

      // 5. 桌面端空白区域：屏蔽 WKWebView/WebView2 默认的「刷新/检查」菜单。
      if (isTauri()) {
        event.preventDefault();
      }
    };

    window.addEventListener("contextmenu", onContextMenu);
    return () => window.removeEventListener("contextmenu", onContextMenu);
  }, []);

  return (
    <>
      {menu ? (
        <PointMenu x={menu.x} y={menu.y} label={menu.label} width={menu.width} onClose={closeContextMenu}>
          {menu.items.map((entry, index) => {
            if (entry.type === "separator") {
              return <MenuSeparator key={entry.id ?? `sep-${index}`} />;
            }
            if (entry.type === "label") {
              return (
                <div
                  key={entry.id ?? `lbl-${index}`}
                  className="px-2.5 py-1 text-2xs font-medium text-ink-3 select-none"
                >
                  {entry.text}
                </div>
              );
            }
            return (
              <MenuItem
                key={entry.id ?? `${entry.label}-${index}`}
                icon={entry.icon}
                shortcut={entry.shortcut}
                danger={entry.danger}
                disabled={entry.disabled}
                onClick={() => {
                  closeContextMenu();
                  entry.onSelect();
                }}
              >
                {entry.label}
              </MenuItem>
            );
          })}
        </PointMenu>
      ) : null}
      {lightbox ? (
        <ImageLightbox src={lightbox.src} alt={lightbox.alt} onClose={closeContextImage} />
      ) : null}
    </>
  );
}
