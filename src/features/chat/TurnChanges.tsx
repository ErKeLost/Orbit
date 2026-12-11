import { memo, useMemo, useState } from "react";
import { normalizeProjectPath } from "../../lib/projects";
import { useWorkspace } from "../../lib/store";
import { useShell } from "../shell/shellStore";
import { ChevronRight, ExternalLink, Eye, FileDiff } from "../../shared/ui/icons";
import { turnChangeTotals, turnFileChanges, turnFileKey } from "./turnChangeSummary";
import { openTurnDiff } from "./turnDiffTab";

/** 列表里显示相对项目目录的路径（`src/App.tsx`），不在项目下的照旧全路径。 */
function displayPath(path: string, cwd: string) {
  const root = normalizeProjectPath(cwd).replace(/\/+$/, "");
  const normalized = normalizeProjectPath(path);
  return root && normalized.startsWith(`${root}/`) ? normalized.slice(root.length + 1) : path;
}

/**
 * 一轮结束时，「改了什么」的汇总卡（Codex 那种：N files changed +X −Y）。
 *
 * 放在会话末尾而不是每个工具卡里：工具卡回答「这次调用做了什么」，这张卡回答
 * 「这一轮一共动了什么」。默认只有标题一行——十几个文件的列表在会话里太占地；
 * 点标题才列出文件，行有 hover 样式，点一行是在右边编辑面板里开这个文件的
 * 「本轮改动」标签页（`TurnDiffView`），不在卡片里展开 diff。
 */
export const TurnChangesCard = memo(function TurnChangesCard({ running }: { running: boolean }) {
  const messages = useWorkspace((state) => state.transcript.messages);
  const tools = useWorkspace((state) => state.transcript.tools);
  const cwd = useWorkspace((state) => state.cwd);
  const files = useMemo(() => turnFileChanges(messages, tools), [messages, tools]);
  const totals = useMemo(() => turnChangeTotals(files), [files]);
  // 展开状态跟着「哪一轮」走：下一轮开始后卡片换成新的内容，列表重新收起。
  const turn = messages.findLastIndex((item) => item.message?.role === "user");
  const [expanded, setExpanded] = useState({ turn: -1, open: false });
  const open = expanded.turn === turn && expanded.open;

  if (!files.length) return null;
  const review = () => {
    const shell = useShell.getState();
    shell.setSessionSidebarOpen(true);
    shell.setSidebarTab("changes");
    shell.openWorkbenchPanel("inspector", { inspectorTab: "history" });
  };

  return (
    <div className="transcript-turn-changes mx-auto w-full min-w-0 px-1 pb-1" data-turn-changes data-open={open ? "" : undefined}>
      <div className="overflow-hidden rounded-lg border border-line bg-fill-weak">
        <div className="flex min-h-9 items-center">
          <button
            type="button"
            aria-expanded={open}
            title={open ? "收起文件列表" : "展开文件列表"}
            onClick={() => setExpanded({ turn, open: !open })}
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
