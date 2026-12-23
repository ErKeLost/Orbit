import { memo, useEffect, useMemo, useRef, useState } from "react";
import { normalizeProjectPath } from "../../lib/projects";
import { useWorkspace } from "../../lib/store";
import { useShell } from "../shell/shellStore";
import { FileTypeIcon } from "../shell/FileTypeIcon";
import { ChevronRight, ExternalLink, Eye, FileDiff } from "../../shared/ui/icons";
import { buildFilePathMenuItems, openContextMenu } from "../../shared/ui/contextMenu";
import { turnChangeTotals, turnFileChanges, turnFileKey } from "./turnChangeSummary";
import type { PiMessage, Tool } from "../../lib/protocol";
import { openTurnDiff } from "./turnDiffTab";

/** 列表里显示相对项目目录的路径（`src/App.tsx`），并拆分目录与文件名以便视觉层级区分。 */
function splitDisplayPath(path: string, cwd: string): { dir: string; name: string } {
  const root = normalizeProjectPath(cwd).replace(/\/+$/, "");
  const normalized = normalizeProjectPath(path);
  const rel = root && normalized.startsWith(`${root}/`) ? normalized.slice(root.length + 1) : path;
  const slash = rel.lastIndexOf("/");
  if (slash === -1) return { dir: "", name: rel };
  return { dir: rel.slice(0, slash + 1), name: rel.slice(slash + 1) };
}

/**
 * 这一轮改了什么（`N 个文件改动 +X −Y`）。
 *
 * 居中贴在输入框正上方，默认收成紧凑单行胶囊；点开时相对路径文件列表作为浮层贴在
 * 胶囊上方向上展开，盖在 transcript 上而不占布局高度——transcript 可视区、胶囊和
 * 输入框的位置都不动。点文件在右侧编辑面板打开「本轮改动」标签页；这一轮没碰文件就
 * 整块不渲染，不留空行。
 */
export const TurnChangesCard = memo(function TurnChangesCard({ items, tools }: {
  items: readonly { id?: string; message: PiMessage }[];
  tools: Record<string, Tool>;
}) {
  const cwd = useWorkspace((state) => state.cwd);
  const files = useMemo(() => turnFileChanges(items, tools), [items, tools]);
  const totals = useMemo(() => turnChangeTotals(files), [files]);
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!containerRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  if (!files.length) return null;
  const review = () => {
    const shell = useShell.getState();
    shell.setSessionSidebarOpen(true);
    shell.setSidebarTab("changes");
    shell.openWorkbenchPanel("inspector", { inspectorTab: "history" });
  };

  return (
    <div
      className="transcript-turn-changes @container mx-auto flex w-full max-w-3xl justify-center px-4 pb-1.5"
      data-turn-changes
      data-open={open ? "" : undefined}
    >
      {/* 胶囊保持居中紧凑尺寸，开/关两种状态下位置和大小不变；
          文件列表浮层按内容自适应宽度并钳在 100cqw 内，同心圆角（外 12px / 内 8px）。 */}
      <div ref={containerRef} className="relative w-fit max-w-full">
        {open ? (
          <ul className="absolute bottom-full left-1/2 z-30 mb-1.5 max-h-60 min-w-[min(320px,100cqw)] w-max max-w-[min(460px,100cqw)] -translate-x-1/2 overflow-y-auto overscroll-contain rounded-lg border border-line bg-surface-overlay/95 p-1 shadow-menu backdrop-blur-md">
            {files.map((file) => {
              const { dir, name } = splitDisplayPath(file.path, cwd);
              return (
                <li key={turnFileKey(file)}>
                  <button
                    type="button"
                    title={`在右侧打开 ${file.path} 的本轮改动`}
                    onClick={() => openTurnDiff(file)}
                    onContextMenu={(event) => {
                      openContextMenu(event, {
                        label: "本轮改动文件操作",
                        width: 224,
                        items: [
                          {
                            label: "查看本轮改动 (Diff)",
                            icon: <FileDiff strokeWidth={1.75} />,
                            onSelect: () => openTurnDiff(file),
                          },
                          { type: "separator" },
                          ...buildFilePathMenuItems({
                            path: file.path,
                            cwd,
                            onOpen: () => useShell.getState().openFile(file.path, { pin: true }),
                          }),
                        ],
                      });
                    }}
                    className="group flex h-8 w-full min-w-0 items-center gap-2 rounded-sm px-2 text-left transition-colors duration-120 hover:bg-hover"
                  >
                    <FileTypeIcon name={name} isDir={false} size={14} />
                    <span className="min-w-0 flex-1 truncate font-mono text-2xs">
                      {dir ? <span className="text-ink-3">{dir}</span> : null}
                      <span className="text-ink-1">{name}</span>
                    </span>
                    <span className="flex shrink-0 items-center gap-1.5 font-mono text-2xs tabular-nums">
                      <span className="text-diff-add-fg">+{file.additions}</span>
                      <span className="text-diff-del-fg">−{file.deletions}</span>
                    </span>
                    <ExternalLink
                      className="size-3 shrink-0 text-ink-3 opacity-0 transition-opacity duration-120 group-hover:opacity-100"
                      strokeWidth={1.75}
                    />
                  </button>
                </li>
              );
            })}
          </ul>
        ) : null}
        <div className="flex h-7 items-center overflow-hidden rounded-control border border-line bg-surface-card/90 backdrop-blur-sm">
          <button
            type="button"
            aria-expanded={open}
            title={open ? "收起文件列表" : "展开文件列表"}
            onClick={() => setOpen((value) => !value)}
            className={`group flex h-full min-w-0 items-center gap-1.5 px-2.5 text-left transition-colors duration-120 hover:bg-hover ${
              open ? "bg-active" : ""
            }`}
          >
            <FileDiff className="size-3.5 shrink-0 text-ink-3" strokeWidth={1.7} />
            <span className="shrink-0 font-sans text-xs font-medium text-ink-1">{files.length} 个文件改动</span>
            <span className="flex shrink-0 items-center gap-1 font-mono text-2xs tabular-nums">
              <span className="text-diff-add-fg">+{totals.additions}</span>
              <span className="text-diff-del-fg">−{totals.deletions}</span>
            </span>
            <ChevronRight
              className={`size-3 shrink-0 text-ink-3 transition-transform duration-150 ${
                open ? "rotate-90 text-ink-2" : "-rotate-90"
              }`}
              strokeWidth={1.75}
            />
          </button>
          <span aria-hidden className="h-3.5 w-px shrink-0 bg-line" />
          <button
            type="button"
            onClick={review}
            title="在源码管理的「变更」里查看"
            className="group flex h-full shrink-0 items-center gap-1 px-2.5 font-sans text-2xs font-medium text-ink-2 transition-colors duration-120 hover:bg-hover hover:text-ink-1"
          >
            <Eye className="size-3 shrink-0 text-ink-3 transition-colors duration-120 group-hover:text-ink-2" strokeWidth={1.75} />
            查看改动
          </button>
        </div>
      </div>
    </div>
  );
});
