import type { MouseEvent as ReactMouseEvent } from "react";
import { useShell } from "../../features/shell/shellStore";
import { setQuote } from "../../features/chat/quoteStore";
import { useBtwStore } from "../../features/chat/btwStore";
import { useWorkspace } from "../../lib/store";
import {
  buildFilePathMenuItems,
  buildImageMenuItems,
  buildLinkMenuItems,
  copyText,
  isDesktopTauri,
  MOD_KEY,
  openContextMenu,
  openExternalLink,
  REVEAL_IN_FILE_MANAGER,
  revealInFileManager,
  type ContextMenuEntry,
} from "../../shared/ui/contextMenu";
import {
  CodeSimple,
  Copy,
  ExternalLink,
  FolderOpen,
  Link,
  MessageSquare,
  Quote,
  Search,
} from "../../shared/ui/icons";
import { serializeTableToMarkdown, serializeTableToTsv } from "./MarkdownTable";
import { handleMarkdownFragmentClick } from "./markdownFragments";

type CodeBlockMeta = { code: string; language?: string };
const codeBlockSources = new WeakMap<HTMLElement, CodeBlockMeta>();

const DIAGRAM_LANGS = new Set(["mermaid", "dot", "graphviz", "gv", "echarts", "vega", "vega-lite", "vl", "svg"]);

export function registerCodeBlockSource(element: HTMLElement | null, info: CodeBlockMeta) {
  if (!element) return;
  codeBlockSources.set(element, info);
}

function selectElementContents(element: HTMLElement) {
  const selection = window.getSelection();
  if (!selection) return;
  const range = document.createRange();
  range.selectNodeContents(element);
  selection.removeAllRanges();
  selection.addRange(range);
}

function readSelectionIn(container: HTMLElement): string {
  const selection = window.getSelection();
  if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return "";
  const text = selection.toString().trim();
  if (!text) return "";
  const range = selection.getRangeAt(0);
  const anchor = range.commonAncestorContainer;
  if (container.contains(anchor)) return text;
  return "";
}

function readMessageRole(container: HTMLElement): "user" | "assistant" | null {
  const host = container.closest<HTMLElement>("[data-chat-message-role]");
  const role = host?.dataset.chatMessageRole;
  return role === "user" || role === "assistant" ? role : null;
}

export function handleMarkdownContextMenu(
  event: ReactMouseEvent<HTMLElement>,
  options: {
    content: string;
    links: "external" | "panel";
    extraItems?: ContextMenuEntry[];
  },
) {
  if (event.defaultPrevented) return;
  const container = event.currentTarget;
  const rawTarget = event.target;
  const target = rawTarget instanceof Element ? rawTarget : rawTarget instanceof Node ? rawTarget.parentElement : null;
  if (!target) return;

  const cwd = useWorkspace.getState().cwd;
  const items: ContextMenuEntry[] = [];
  let menuLabel = "Markdown 操作";
  let width = 232;

  // 1. 光标下的具体目标（文件芯片、链接、媒体、代码块、表格、标题）
  const fileChip = target.closest<HTMLElement>("[data-file-path]");
  const anchor = target.closest<HTMLAnchorElement>("a[href]");
  const img = target.closest<HTMLImageElement>("img[src]");
  const mediaEl = target.closest<HTMLElement>("[data-media-kind]");
  const codeShell = target.closest<HTMLElement>(".markdown-code-shell");
  const tableEl = target.closest<HTMLTableElement>("table");
  const headingEl = target.closest<HTMLElement>("h1, h2, h3, h4, h5, h6");

  if (fileChip?.dataset.filePath) {
    const filePath = fileChip.dataset.filePath;
    const isDir = fileChip.dataset.fileDir === "true";
    const line = fileChip.dataset.fileLine;
    menuLabel = isDir ? "目录操作" : "文件链接操作";
    items.push(
      ...buildFilePathMenuItems({
        path: filePath,
        cwd,
        isDir,
        line,
        onOpen: () => useShell.getState().openFile(filePath, { pin: true, ...(isDir ? { isDir: true } : {}) }),
      }),
    );
  } else if (anchor) {
    const href = anchor.getAttribute("href")?.trim() ?? "";
    if (href.startsWith("#")) {
      menuLabel = "章节锚点";
      items.push(
        {
          label: "跳转到该章节",
          icon: <Link strokeWidth={1.75} />,
          onSelect: () => {
            const fake = { currentTarget: anchor, preventDefault() {} } as unknown as ReactMouseEvent<HTMLAnchorElement>;
            handleMarkdownFragmentClick(fake, href);
          },
        },
        {
          label: "复制锚点",
          icon: <Copy strokeWidth={1.75} />,
          onSelect: () => copyText(href, "已复制锚点"),
        },
      );
    } else if (/^(?:https?|mailto):/i.test(href)) {
      menuLabel = "链接操作";
      items.push(
        ...buildLinkMenuItems({
          href,
          label: anchor.textContent ?? "",
          allowPanel: !/^mailto:/i.test(href),
        }),
      );
    }
  } else if (img && img.src) {
    menuLabel = "图片操作";
    items.push(
      ...buildImageMenuItems({
        src: img.currentSrc || img.src,
        alt: img.alt,
        localPath: img.dataset.mediaPath,
        rawSrc: img.dataset.mediaRaw ?? img.getAttribute("src") ?? undefined,
      }),
    );
  } else if (mediaEl) {
    const kind = mediaEl.dataset.mediaKind;
    const localPath = mediaEl.dataset.mediaPath;
    const raw = mediaEl.dataset.mediaRaw ?? "";
    menuLabel = kind === "audio" ? "音频操作" : "视频操作";
    if (localPath) {
      if (isDesktopTauri()) {
        items.push({
          label: REVEAL_IN_FILE_MANAGER,
          icon: <FolderOpen strokeWidth={1.75} />,
          onSelect: () => revealInFileManager(localPath),
        });
      }
      items.push({
        label: "复制媒体路径",
        icon: <Copy strokeWidth={1.75} />,
        onSelect: () => copyText(localPath, "已复制路径"),
      });
    } else if (/^https?:\/\//i.test(raw)) {
      items.push(
        {
          label: "复制媒体链接",
          icon: <Link strokeWidth={1.75} />,
          onSelect: () => copyText(raw, "已复制链接"),
        },
        {
          label: "在系统浏览器中打开",
          icon: <ExternalLink strokeWidth={1.75} />,
          onSelect: () => openExternalLink(raw),
        },
      );
    }
  } else if (codeShell) {
    const meta = codeBlockSources.get(codeShell);
    const code = meta?.code ?? codeShell.querySelector("pre")?.textContent ?? "";
    const lang = meta?.language ?? "";
    const isDiagram = Boolean(lang && DIAGRAM_LANGS.has(lang.toLowerCase()));
    const codeSelection = readSelectionIn(codeShell);
    menuLabel = isDiagram ? "图表操作" : "代码块操作";
    width = 240;
    if (codeSelection) {
      items.push({
        label: "复制选中代码",
        icon: <Copy strokeWidth={1.75} />,
        shortcut: `${MOD_KEY}C`,
        onSelect: () => copyText(codeSelection, "已复制代码"),
      });
    }
    if (code) {
      items.push({
        label: isDiagram ? "复制图表源码" : "复制代码块",
        icon: <CodeSimple strokeWidth={1.75} />,
        onSelect: () => copyText(code, isDiagram ? "已复制图表源码" : "已复制代码块"),
      });
      items.push({
        label: "以 Markdown 围栏复制",
        icon: <Copy strokeWidth={1.75} />,
        onSelect: () => copyText(`\`\`\`${lang}\n${code}\n\`\`\``, "已复制 Markdown 代码块"),
      });
      items.push({
        label: "引用代码到对话",
        icon: <Quote strokeWidth={1.75} />,
        onSelect: () => setQuote({ role: readMessageRole(container) ?? "assistant", text: `\`\`\`${lang}\n${codeSelection || code}\n\`\`\`` }),
      });
    }
    const selectableNode = codeShell.querySelector<HTMLElement>("pre, .highlighted");
    if (selectableNode) {
      items.push({
        label: "选中整个代码块",
        onSelect: () => selectElementContents(selectableNode),
      });
    }
  } else if (tableEl) {
    const cell = target.closest<HTMLTableCellElement>("td, th");
    const row = target.closest<HTMLTableRowElement>("tr");
    menuLabel = "表格操作";
    width = 236;
    const cellText = cell?.textContent?.trim() ?? "";
    if (cellText) {
      items.push({
        label: "复制单元格",
        icon: <Copy strokeWidth={1.75} />,
        onSelect: () => copyText(cellText, "已复制单元格"),
      });
    }
    if (row) {
      const rowText = Array.from(row.cells)
        .map((c) => (c.textContent ?? "").replace(/[\t\r\n]+/g, " ").trim())
        .join("\t");
      if (rowText) {
        items.push({
          label: "复制整行",
          icon: <Copy strokeWidth={1.75} />,
          onSelect: () => copyText(rowText, "已复制整行"),
        });
      }
    }
    items.push(
      { type: "separator" },
      {
        label: "复制表格为 Markdown",
        icon: <Copy strokeWidth={1.75} />,
        onSelect: () => copyText(serializeTableToMarkdown(tableEl), "已复制 Markdown 表格"),
      },
      {
        label: "复制表格为 TSV（Excel）",
        icon: <Copy strokeWidth={1.75} />,
        onSelect: () => copyText(serializeTableToTsv(tableEl), "已复制 TSV 表格"),
      },
    );
  } else if (headingEl) {
    const headingText = headingEl.textContent?.trim() ?? "";
    if (headingText) {
      items.push({
        label: "复制标题",
        icon: <Copy strokeWidth={1.75} />,
        onSelect: () => copyText(headingText, "已复制标题"),
      });
    }
  }

  // 2. 当前选中的文字（若光标所在区域已有代码选区则不重复）
  const selectedText = readSelectionIn(container);
  if (selectedText && !codeShell) {
    const role = readMessageRole(container) ?? "assistant";
    const preview = selectedText.length > 18 ? `${selectedText.slice(0, 18)}…` : selectedText;
    const ws = useWorkspace.getState();
    const activeWorkspace = useShell.getState().activeWorkspaceId;
    const activePane = useShell.getState().workspaces.find((w) => w.id === activeWorkspace)?.activePane ?? "";
    const sessionFile = ws.state?.sessionFile ?? "";
    const canBtw = isDesktopTauri() && Boolean(ws.cwd && activePane);

    items.push({ type: "separator" });
    items.push({
      label: "复制选中文字",
      icon: <Copy strokeWidth={1.75} />,
      shortcut: `${MOD_KEY}C`,
      onSelect: () => copyText(selectedText, "已复制"),
    });
    items.push({
      label: "引用选中内容",
      icon: <Quote strokeWidth={1.75} />,
      onSelect: () => setQuote({ role, text: selectedText }),
    });
    if (canBtw && options.links === "panel") {
      items.push({
        label: "Ask /btw（旁路提问）",
        icon: <MessageSquare strokeWidth={1.75} />,
        onSelect: () => {
          useBtwStore.getState().openBtw(activePane, {
            question: "请结合当前代码和上下文解释这段内容并给出关键位置。",
            quotedText: selectedText,
            sourceSessionPath: sessionFile,
            cwd: ws.cwd,
          });
        },
      });
    }
    items.push({
      label: `搜索「${preview}」`,
      icon: <Search strokeWidth={1.75} />,
      onSelect: () => openExternalLink(`https://www.google.com/search?q=${encodeURIComponent(selectedText)}`),
    });
  }

  // 3. 文档 / 消息级通用操作
  const trimmedContent = options.content.trim();
  const plainText = (container.innerText || container.textContent || "").trim();
  if (trimmedContent || plainText) {
    items.push({ type: "separator" });
    if (trimmedContent) {
      items.push({
        label: "复制 Markdown 原文",
        icon: <Copy strokeWidth={1.75} />,
        onSelect: () => copyText(trimmedContent, "已复制 Markdown"),
      });
    }
    if (plainText && plainText !== trimmedContent) {
      items.push({
        label: "复制纯文本",
        icon: <Copy strokeWidth={1.75} />,
        onSelect: () => copyText(plainText, "已复制纯文本"),
      });
    }
    items.push({
      label: "全选内容",
      shortcut: `${MOD_KEY}A`,
      onSelect: () => selectElementContents(container),
    });
  }

  // 4. 调用方附加的语义操作（例如聊天消息的引用、分叉、编辑重发等）
  if (options.extraItems?.length) {
    items.push({ type: "separator" }, ...options.extraItems);
  }

  openContextMenu(event, { label: menuLabel, items, width });
}
