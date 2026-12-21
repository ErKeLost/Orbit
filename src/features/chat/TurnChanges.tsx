import { memo, useMemo, useState } from "react";
import { normalizeProjectPath } from "../../lib/projects";
import { useWorkspace } from "../../lib/store";
import { useShell } from "../shell/shellStore";
import { ChevronRight, ExternalLink, Eye, FileDiff } from "../../shared/ui/icons";
import { buildFilePathMenuItems, openContextMenu } from "../../shared/ui/contextMenu";
import { turnChangeTotals, turnFileChanges, turnFileKey } from "./turnChangeSummary";
import type { PiMessage, Tool } from "../../lib/protocol";
import { openTurnDiff } from "./turnDiffTab";

/** 列表里显示相对项目目录的路径（`src/App.tsx`），不在项目下的照旧全路径。 */
function displayPath(path: string, cwd: string) {
  const root = normalizeProjectPath(cwd).replace(/\/+$/, "");
  const normalized = normalizeProjectPath(path);
  return root && normalized.startsWith(`${root}/`) ? normalized.slice(root.length + 1) : path;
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

  if (!files.length) return null;
  const review = () => {
    const shell = useShell.getState();
    shell.setSessionSidebarOpen(true);
    shell.setSidebarTab("changes");
    shell.openWorkbenchPanel("inspector", { inspectorTab: "history" });
  };

  return (
    <div
      className="transcript-turn-changes @container mx-auto flex w-full max-w-4xl justify-center px-1.5 pb-1.5"
      data-turn-changes
      data-open={open ? "" : undefined}
    >
      {/* 胶囊的尺寸在开/关两种状态下完全不变；文件列表是相对它定位的浮层，
          宽度用 100cqw 钳在 transcript 列内，窄屏不溢出。 */}
      <div className="relative w-fit max-w-full">
        {open ? (
          <ul className="absolute bottom-full left-1/2 z-30 mb-1 max-h-52 w-[420px] max-w-[100cqw] -translate-x-1/2 overflow-y-auto overscroll-contain rounded-lg border border-line bg-background-base/95 shadow-lg backdrop-blur-sm">
            {files.map((file) => (
              <li key={turnFileKey(file)} className="border-b border-line/70 last:border-b-0">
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
                  className="group flex min-h-7 w-full min-w-0 items-center gap-2 px-2.5 text-left transition-colors duration-150 hover:bg-fill-strong"
                >
                  <span className="min-w-0 flex-1 truncate font-mono text-2xs text-ink-2 transition-colors duration-150 group-hover:text-ink-1">
                    {displayPath(file.path, cwd)}
                  </span>
                  <span className="shrink-0 font-mono text-2xs tabular-nums text-diff-add-fg">+{file.additions}</span>
                  <span className="shrink-0 font-mono text-2xs tabular-nums text-diff-del-fg">−{file.deletions}</span>
                  <ExternalLink
                    className="size-3 shrink-0 text-ink-3 opacity-0 transition-opacity duration-150 group-hover:opacity-100"
                    strokeWidth={1.75}
                  />
                </button>
              </li>
            ))}
          </ul>
        ) : null}
        <div className="flex h-7 items-center overflow-hidden rounded-lg border border-line bg-fill-weak backdrop-blur-sm">
          <button
            type="button"
            aria-expanded={open}
            title={open ? "收起文件列表" : "展开文件列表"}
            onClick={() => setOpen((value) => !value)}
            className={`group flex h-7 min-w-0 items-center gap-1.5 px-2.5 text-left transition-colors duration-150 hover:bg-fill-strong ${
              open ? "flex-1" : ""
            }`}
          >
            <FileDiff className="size-3 shrink-0 text-ink-3" strokeWidth={1.75} />
            <span className="shrink-0 font-sans text-xs text-ink-1">{files.length} 个文件改动</span>
            <span className="shrink-0 font-sans text-xs tabular-nums text-diff-add-fg">+{totals.additions}</span>
            <span className="shrink-0 font-sans text-xs tabular-nums text-diff-del-fg">−{totals.deletions}</span>
            <ChevronRight
              className={`size-3 shrink-0 text-ink-3 transition-transform duration-150 ${open ? "ml-auto rotate-90" : "-rotate-90"}`}
              strokeWidth={1.75}
            />
          </button>
          <span aria-hidden className="h-3.5 w-px shrink-0 bg-line" />
          <button
            type="button"
            onClick={review}
            title="在源码管理的「变更」里查看"
            className="flex h-7 shrink-0 items-center gap-1 px-2 font-sans text-2xs text-ink-3 transition-colors duration-150 hover:bg-fill-strong hover:text-ink-1"
          >
            <Eye className="size-3" strokeWidth={1.75} />
            查看改动
          </button>
        </div>
      </div>
    </div>
  );
});
