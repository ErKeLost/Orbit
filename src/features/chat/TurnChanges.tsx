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
 * 这一轮改了什么（Codex 那种：N files changed +X −Y）。
 *
 * 它是**这条 assistant 消息的一部分**，挂在正文和脚注下面——不是会话末尾另起一块，
 * 也不是浮层。运行中就在，行数随改动实时增长（「本轮仍在进行」），结束后定格；
 * 这一轮没碰文件就整块不渲染，不留空行。
 *
 * 默认只有标题一行：十几个文件的列表在会话里太占地。点标题列出文件（相对项目路径），
 * 点一行在右边编辑面板里开这个文件的「本轮改动」标签页，不在卡片里展开 diff。
 */
export const TurnChangesCard = memo(function TurnChangesCard({ items, tools, running }: { items: readonly { message: PiMessage }[]; tools: Record<string, Tool>; running: boolean }) {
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
    <div className="transcript-turn-changes w-full min-w-0 px-4 pb-1" data-turn-changes data-open={open ? "" : undefined}>
      <div className="overflow-hidden rounded-lg border border-line bg-fill-weak">
        <div className="flex min-h-9 items-center">
          <button
            type="button"
            aria-expanded={open}
            title={open ? "收起文件列表" : "展开文件列表"}
            onClick={() => setOpen((value) => !value)}
            className="group flex min-h-9 min-w-0 flex-1 items-center gap-2 px-2.5 text-left transition-colors duration-150 hover:bg-fill-strong"
          >
            <FileDiff className="size-3.5 shrink-0 text-ink-3" strokeWidth={1.75} />
            <span className="shrink-0 font-sans text-sm text-ink-1">{files.length} 个文件改动</span>
            <span className="shrink-0 font-sans text-sm tabular-nums text-diff-add-fg">+{totals.additions}</span>
            <span className="shrink-0 font-sans text-sm tabular-nums text-diff-del-fg">−{totals.deletions}</span>
            {running ? <span className="truncate font-sans text-2xs text-ink-3">本轮仍在进行</span> : null}
            <ChevronRight
              className={`ml-auto size-3.5 shrink-0 text-ink-3 transition-transform duration-150 ${open ? "rotate-90" : ""}`}
              strokeWidth={1.75}
            />
          </button>
          <button
            type="button"
            onClick={review}
            title="在源码管理的「变更」里查看"
            className="mr-1 flex shrink-0 items-center gap-1 rounded-md px-1.5 py-1 font-sans text-xs text-ink-3 transition-colors duration-150 hover:bg-fill-strong hover:text-ink-1"
          >
            <Eye className="size-3.5" strokeWidth={1.75} />
            查看改动
          </button>
        </div>
        {open ? (
          <ul className="max-h-[420px] overflow-y-auto overscroll-contain border-t border-line">
            {files.map((file) => (
              <li key={turnFileKey(file)} className="border-b border-line last:border-b-0">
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
                  className="group flex min-h-9 w-full min-w-0 items-center gap-2 px-2.5 text-left transition-colors duration-150 hover:bg-fill-strong"
                >
                  <span className="min-w-0 flex-1 truncate pl-5 font-mono text-xs text-ink-2 transition-colors duration-150 group-hover:text-ink-1">
                    {displayPath(file.path, cwd)}
                  </span>
                  <span className="shrink-0 font-mono text-xs tabular-nums text-diff-add-fg">+{file.additions}</span>
                  <span className="shrink-0 font-mono text-xs tabular-nums text-diff-del-fg">−{file.deletions}</span>
                  <ExternalLink
                    className="size-3 shrink-0 text-ink-3 opacity-0 transition-opacity duration-150 group-hover:opacity-100"
                    strokeWidth={1.75}
                  />
                </button>
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    </div>
  );
});
