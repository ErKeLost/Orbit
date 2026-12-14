import { isTauri } from "@tauri-apps/api/core";
import { Image as ClipboardImage } from "@tauri-apps/api/image";
import { writeImage } from "@tauri-apps/plugin-clipboard-manager";
import { save as saveDialog } from "@tauri-apps/plugin-dialog";
import { openPath, openUrl, revealItemInDir } from "@tauri-apps/plugin-opener";
import { useSyncExternalStore, type ReactNode } from "react";
import { IS_MAC } from "../../platform/tauri/platform";
import { invoke } from "../../lib/native";
import { normalizeProjectPath } from "../../lib/projects";
import { desktopRuntime, report } from "../../lib/rpc";
import { useShell } from "../../features/shell/shellStore";
import { toast } from "./toast";
import {
  ArrowDownCircle,
  Copy,
  ExternalLink,
  File,
  FolderOpen,
  Globe,
  Link,
  Maximize2,
  PenLine,
  Quote,
} from "./icons";

export type ContextMenuEntry =
  | {
      type?: "item";
      id?: string;
      label: string;
      icon?: ReactNode;
      shortcut?: string;
      danger?: boolean;
      disabled?: boolean;
      onSelect: () => void;
    }
  | { type: "separator"; id?: string }
  | { type: "label"; id?: string; text: string };

type ActiveContextMenu = {
  x: number;
  y: number;
  label: string;
  width?: number;
  items: ContextMenuEntry[];
};

type ActiveLightbox = {
  src: string;
  alt: string;
};

export const REVEAL_IN_FILE_MANAGER = IS_MAC ? "在访达中显示" : "在文件管理器中显示";
export const MOD_KEY = IS_MAC ? "⌘" : "Ctrl+";

let activeMenu: ActiveContextMenu | null = null;
let activeLightbox: ActiveLightbox | null = null;
const menuListeners = new Set<() => void>();
const lightboxListeners = new Set<() => void>();

function emitMenu() {
  for (const listener of menuListeners) listener();
}

function emitLightbox() {
  for (const listener of lightboxListeners) listener();
}

export function normalizeMenuEntries(raw: ContextMenuEntry[]): ContextMenuEntry[] {
  const cleaned: ContextMenuEntry[] = [];
  for (const entry of raw) {
    if (entry.type === "separator") {
      const prev = cleaned.at(-1);
      if (!prev || prev.type === "separator") continue;
      cleaned.push(entry);
    } else {
      cleaned.push(entry);
    }
  }
  while (cleaned.at(-1)?.type === "separator") cleaned.pop();
  return cleaned;
}

export function openContextMenu(
  event: { clientX: number; clientY: number; preventDefault?: () => void; stopPropagation?: () => void },
  options: { label: string; items: ContextMenuEntry[]; width?: number },
): boolean {
  const items = normalizeMenuEntries(options.items);
  const hasAction = items.some((entry) => entry.type !== "separator" && entry.type !== "label");
  if (!hasAction) return false;
  event.preventDefault?.();
  event.stopPropagation?.();
  activeMenu = {
    x: event.clientX,
    y: event.clientY,
    label: options.label,
    width: options.width,
    items,
  };
  emitMenu();
  return true;
}

export function closeContextMenu() {
  if (!activeMenu) return;
  activeMenu = null;
  emitMenu();
}

function previewContextImage(src: string, alt = "") {
  activeLightbox = { src, alt };
  emitLightbox();
}

export function closeContextImage() {
  if (!activeLightbox) return;
  activeLightbox = null;
  emitLightbox();
}

export function useContextMenuState() {
  return useSyncExternalStore(
    (listener) => {
      menuListeners.add(listener);
      return () => menuListeners.delete(listener);
    },
    () => activeMenu,
    () => null,
  );
}

export function useContextLightboxState() {
  return useSyncExternalStore(
    (listener) => {
      lightboxListeners.add(listener);
      return () => lightboxListeners.delete(listener);
    },
    () => activeLightbox,
    () => null,
  );
}

export function isDesktopTauri() {
  return isTauri() && desktopRuntime();
}

export function copyText(text: string, successMessage?: string) {
  if (!text) return;
  void navigator.clipboard
    ?.writeText(text)
    .then(() => {
      if (successMessage) toast.success(successMessage);
    })
    .catch((error) => {
      report(error);
    });
}

export function toRelativePath(path: string, cwd: string): string {
  if (!cwd) return path;
  const base = `${normalizeProjectPath(cwd).replace(/\/+$/, "")}/`;
  const normalized = normalizeProjectPath(path);
  return normalized.startsWith(base) ? normalized.slice(base.length) : path;
}

export function openExternalLink(url: string) {
  if (!url) return;
  if (isTauri()) {
    void openUrl(url).catch(report);
  } else {
    window.open(url, "_blank", "noopener,noreferrer");
  }
}

function openLinkInPanel(url: string) {
  if (!url) return;
  useShell.getState().openLink(url);
}

export function revealInFileManager(path: string) {
  if (!path || !isDesktopTauri()) return;
  void revealItemInDir(path).catch(report);
}

function openInDefaultApp(path: string) {
  if (!path || !isDesktopTauri()) return;
  void openPath(path).catch(report);
}

async function renderImageToCanvas(src: string): Promise<{ canvas: HTMLCanvasElement; width: number; height: number }> {
  const image = new Image();
  if (/^https?:\/\//i.test(src)) image.crossOrigin = "anonymous";
  await new Promise<void>((resolve, reject) => {
    image.onload = () => resolve();
    image.onerror = () => reject(new Error("无法加载图片"));
    image.src = src;
  });
  const width = image.naturalWidth || image.width;
  const height = image.naturalHeight || image.height;
  if (!width || !height) throw new Error("图片尺寸无效");
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) throw new Error("无法读取图片像素");
  ctx.drawImage(image, 0, 0);
  return { canvas, width, height };
}

async function copyImageSrcToClipboard(src: string) {
  const { canvas, width, height } = await renderImageToCanvas(src);
  if (isDesktopTauri()) {
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) throw new Error("无法读取图片像素");
    const { data } = ctx.getImageData(0, 0, width, height);
    await writeImage(await ClipboardImage.new(new Uint8Array(data.buffer), width, height));
    toast.success("图片已复制");
    return;
  }
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
  if (blob && typeof ClipboardItem !== "undefined" && navigator.clipboard?.write) {
    await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
    toast.success("图片已复制");
    return;
  }
  throw new Error("当前环境不支持复制图片");
}

async function saveImageSrcToFile(src: string, localPath?: string, suggestedName?: string) {
  if (!isDesktopTauri()) return;
  const fallback =
    suggestedName ||
    localPath?.split(/[\\/]/).filter(Boolean).at(-1) ||
    `orbit-image-${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}.png`;
  const destination = await saveDialog({ defaultPath: fallback, title: "保存图片" });
  if (!destination) return;
  if (localPath) {
    await invoke<string>("copy_media_file", { source: localPath, destination });
    toast.success("图片已保存");
    return;
  }
  const dataMatch = /^data:[^;,]+;base64,(.*)$/s.exec(src);
  if (dataMatch?.[1]) {
    await invoke<string>("save_media_file", { data: dataMatch[1], destination });
    toast.success("图片已保存");
    return;
  }
  const { canvas } = await renderImageToCanvas(src);
  const dataUrl = canvas.toDataURL("image/png");
  const base64 = dataUrl.split(",")[1] ?? "";
  if (!base64) throw new Error("无法编码图片");
  await invoke<string>("save_media_file", { data: base64, destination });
  toast.success("图片已保存");
}

/** 通用的外部链接右键菜单项。 */
export function buildLinkMenuItems(options: {
  href: string;
  label?: string;
  allowPanel?: boolean;
}): ContextMenuEntry[] {
  const { href, label, allowPanel = true } = options;
  const trimmedLabel = label?.trim() ?? "";
  const isMailto = /^mailto:/i.test(href);
  const isHttp = /^https?:\/\//i.test(href);
  const items: ContextMenuEntry[] = [];

  if (isHttp && allowPanel) {
    items.push({
      label: "在右侧浏览器中打开",
      icon: <Globe strokeWidth={1.75} />,
      onSelect: () => openLinkInPanel(href),
    });
  }
  if (isHttp || isMailto) {
    items.push({
      label: isMailto ? "打开邮件客户端" : "在系统浏览器中打开",
      icon: <ExternalLink strokeWidth={1.75} />,
      onSelect: () => openExternalLink(href),
    });
  }
  items.push({ type: "separator" });
  items.push({
    label: isMailto ? "复制邮箱地址" : "复制链接地址",
    icon: <Link strokeWidth={1.75} />,
    onSelect: () => copyText(isMailto ? href.replace(/^mailto:/i, "") : href, isMailto ? "已复制邮箱地址" : "已复制链接"),
  });
  if (trimmedLabel && trimmedLabel !== href) {
    items.push({
      label: "复制链接文字",
      icon: <Copy strokeWidth={1.75} />,
      onSelect: () => copyText(trimmedLabel, "已复制链接文字"),
    });
  }
  if (isHttp) {
    const md = `[${trimmedLabel || href}](${href})`;
    items.push({
      label: "复制 Markdown 链接",
      icon: <Copy strokeWidth={1.75} />,
      onSelect: () => copyText(md, "已复制 Markdown 链接"),
    });
  }
  return items;
}

/** 通用的本地文件/目录右键菜单项。 */
export function buildFilePathMenuItems(options: {
  path: string;
  cwd?: string;
  isDir?: boolean;
  line?: string | number;
  onOpen?: () => void;
}): ContextMenuEntry[] {
  const { path, cwd = "", isDir = false, line, onOpen } = options;
  const name = path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;
  const rel = toRelativePath(path, cwd);
  const desktop = isDesktopTauri();
  const items: ContextMenuEntry[] = [];

  if (onOpen) {
    items.push({
      label: isDir ? "打开文件夹" : "在编辑器中打开",
      icon: isDir ? <FolderOpen strokeWidth={1.75} /> : <File strokeWidth={1.75} />,
      onSelect: onOpen,
    });
  }
  if (desktop) {
    items.push({
      label: REVEAL_IN_FILE_MANAGER,
      icon: <FolderOpen strokeWidth={1.75} />,
      onSelect: () => revealInFileManager(path),
    });
    if (!isDir) {
      items.push({
        label: "使用系统默认应用打开",
        icon: <ExternalLink strokeWidth={1.75} />,
        onSelect: () => openInDefaultApp(path),
      });
    }
  }
  items.push({ type: "separator" });
  items.push({
    label: "复制完整路径",
    icon: <Copy strokeWidth={1.75} />,
    onSelect: () => copyText(path, "已复制路径"),
  });
  if (rel !== path) {
    items.push({
      label: "复制相对路径",
      icon: <Copy strokeWidth={1.75} />,
      onSelect: () => copyText(rel, "已复制相对路径"),
    });
  }
  if (line !== undefined && String(line).trim()) {
    const loc = `${rel !== path ? rel : path}:${line}`;
    items.push({
      label: "复制路径与行号",
      icon: <Copy strokeWidth={1.75} />,
      onSelect: () => copyText(loc, "已复制路径与行号"),
    });
  }
  items.push({
    label: isDir ? "复制文件夹名" : "复制文件名",
    icon: <Copy strokeWidth={1.75} />,
    onSelect: () => copyText(name, "已复制名称"),
  });
  return items;
}

/** 通用的图片右键菜单项。 */
export function buildImageMenuItems(options: {
  src: string;
  alt?: string;
  localPath?: string;
  rawSrc?: string;
}): ContextMenuEntry[] {
  const { src, alt = "", localPath, rawSrc } = options;
  const desktop = isDesktopTauri();
  const externalUrl = rawSrc && /^https?:\/\//i.test(rawSrc) ? rawSrc : /^https?:\/\//i.test(src) ? src : null;
  const items: ContextMenuEntry[] = [
    {
      label: "放大查看",
      icon: <Maximize2 strokeWidth={1.75} />,
      onSelect: () => previewContextImage(src, alt),
    },
    { type: "separator" },
    {
      label: "复制图片",
      icon: <Copy strokeWidth={1.75} />,
      onSelect: () => {
        void copyImageSrcToClipboard(src).catch(report);
      },
    },
  ];
  if (desktop) {
    items.push({
      label: "另存为…",
      icon: <ArrowDownCircle strokeWidth={1.75} />,
      onSelect: () => {
        void saveImageSrcToFile(src, localPath).catch(report);
      },
    });
  }
  if (localPath) {
    if (desktop) {
      items.push({
        label: REVEAL_IN_FILE_MANAGER,
        icon: <FolderOpen strokeWidth={1.75} />,
        onSelect: () => revealInFileManager(localPath),
      });
    }
    items.push({
      label: "复制文件路径",
      icon: <Copy strokeWidth={1.75} />,
      onSelect: () => copyText(localPath, "已复制文件路径"),
    });
  } else if (externalUrl) {
    items.push({
      label: "复制图片链接",
      icon: <Link strokeWidth={1.75} />,
      onSelect: () => copyText(externalUrl, "已复制图片链接"),
    });
    items.push({
      label: "在系统浏览器中打开图片",
      icon: <ExternalLink strokeWidth={1.75} />,
      onSelect: () => openExternalLink(externalUrl),
    });
  }
  return items;
}

function setNativeInputValue(target: HTMLInputElement | HTMLTextAreaElement, nextValue: string, caret: number) {
  const proto = target instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  if (setter) setter.call(target, nextValue);
  else target.value = nextValue;
  target.dispatchEvent(new Event("input", { bubbles: true }));
  try {
    target.setSelectionRange(caret, caret);
  } catch {
    // Some input types (e.g. number/email) do not support setSelectionRange.
  }
}

function replaceInputSelection(target: HTMLInputElement | HTMLTextAreaElement, replacement: string) {
  target.focus();
  const start = target.selectionStart ?? target.value.length;
  const end = target.selectionEnd ?? start;
  const next = `${target.value.slice(0, start)}${replacement}${target.value.slice(end)}`;
  setNativeInputValue(target, next, start + replacement.length);
}

/** 通用的 `<input>` / `<textarea>` 编辑右键菜单（支持 React 受控输入）。 */
export function buildEditableMenuItems(
  target: HTMLInputElement | HTMLTextAreaElement,
  extra?: ContextMenuEntry[],
): ContextMenuEntry[] {
  const readOnly = target.readOnly || target.disabled;
  const start = target.selectionStart ?? 0;
  const end = target.selectionEnd ?? 0;
  const selected = end > start ? target.value.slice(start, end) : "";
  const hasValue = target.value.length > 0;

  const items: ContextMenuEntry[] = [];
  if (!readOnly) {
    items.push({
      label: "剪切",
      icon: <PenLine strokeWidth={1.75} />,
      shortcut: `${MOD_KEY}X`,
      disabled: !selected,
      onSelect: () => {
        if (!selected) return;
        copyText(selected);
        replaceInputSelection(target, "");
      },
    });
  }
  items.push({
    label: "复制",
    icon: <Copy strokeWidth={1.75} />,
    shortcut: `${MOD_KEY}C`,
    disabled: !selected,
    onSelect: () => copyText(selected),
  });
  if (!readOnly) {
    items.push({
      label: "粘贴",
      icon: <Quote strokeWidth={1.75} />,
      shortcut: `${MOD_KEY}V`,
      onSelect: () => {
        void navigator.clipboard
          ?.readText()
          .then((text) => {
            if (text) replaceInputSelection(target, text);
          })
          .catch(report);
      },
    });
  }
  items.push({ type: "separator" });
  items.push({
    label: "全选",
    shortcut: `${MOD_KEY}A`,
    disabled: !hasValue,
    onSelect: () => {
      target.focus();
      target.select();
    },
  });
  if (extra?.length) {
    items.push({ type: "separator" }, ...extra);
  }
  return items;
}
