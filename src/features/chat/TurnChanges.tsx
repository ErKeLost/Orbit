import { memo, useMemo, useState } from "react";
import { useWorkspace } from "../../lib/store";
import { useShell } from "../shell/shellStore";
import { CodeChange } from "../../components/LazyCodeChange";
import { ChevronRight, Eye, FileDiff } from "../../shared/ui/icons";
import { turnChangeTotals, turnFileChanges, turnFileKey } from "./turnChangeSummary";

/**
 * 一轮结束时，「改了什么」的汇总卡（Codex 那种：N files changed +X −Y，一行一个
 * 文件，带 +/− 和展开箭头）。
 *
 * 放在会话末尾而不是每个工具卡里：工具卡回答「这次调用做了什么」，这张卡回答
 * 「这一轮一共动了什么」。展开某一行拿到的是那次改动自己的 diff——和源码管理面板
 * 同一个 `UnifiedDiffView`，不另画一套。
 */
export const TurnChangesCard = memo(function TurnChangesCard({ running }: { running: boolean }) {
  const messages = useWorkspace((state) => state.transcript.messages);
  const tools = useWorkspace((state) => state.transcript.tools);
  const files = useMemo(() => turnFileChanges(messages, tools), [messages, tools]);
  const totals = useMemo(() => turnChangeTotals(files), [files]);
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set());
  const allOpen = files.length > 0 && files.every((file) => open.has(turnFileKey(file)));

  if (!files.length) return null;
  const review = () => {
    const shell = useShell.getState();
    shell.setSessionSidebarOpen(true);
    shell.setSidebarTab("changes");
    shell.openWorkbenchPanel("inspector", { inspectorTab: "history" });
  };

  return (
    <div className="transcript-turn-changes mx-auto w-full min-w-0 px-1 pb-1" data-turn-changes>
      <div className="overflow-hidden rounded-lg border border-line bg-fill-weak">
        <div className="flex min-h-9 items-center gap-2 border-b border-line px-2.5">
          <FileDiff className="size-3.5 shrink-0 text-ink-3" strokeWidth={1.75} />
          <span className="font-sans text-sm text-ink-1">
            {files.length} 个文件改动
          </span>
          <span className="font-sans text-sm tabular-nums text-diff-add-fg">+{totals.additions}</span>
          <span className="font-sans text-sm tabular-nums text-diff-del-fg">−{totals.deletions}</span>
          {running ? <span className="font-sans text-2xs text-ink-3">本轮仍在进行</span> : null}
          <div className="ml-auto flex shrink-0 items-center gap-1">
            <button
              type="button"
              onClick={() => setOpen(allOpen ? new Set() : new Set(files.map(turnFileKey)))}
              className="rounded-md px-1.5 py-1 font-sans text-xs text-ink-3 transition-colors duration-150 hover:bg-fill-strong hover:text-ink-1"
            >
              {allOpen ? "收起全部" : "展开全部"}
            </button>
            <button
              type="button"
              onClick={review}
              title="在源码管理的「变更」里查看"
              className="flex items-center gap-1 rounded-md px-1.5 py-1 font-sans text-xs text-ink-3 transition-colors duration-150 hover:bg-fill-strong hover:text-ink-1"
            >
              <Eye className="size-3.5" strokeWidth={1.75} />
              查看改动
            </button>
          </div>
        </div>
        <ul className="max-h-[420px] overflow-y-auto overscroll-contain">
          {files.map((file) => {
            const key = turnFileKey(file);
            const expanded = open.has(key);
            return (
              <li key={key} className="border-b border-line last:border-b-0">
                <button
                  type="button"
                  aria-expanded={expanded}
                  onClick={() =>
                    setOpen((current) => {
                      const next = new Set(current);
                      if (next.has(key)) next.delete(key);
                      else next.add(key);
                      return next;
                    })
                  }
                  className="group flex min-h-9 w-full min-w-0 items-center gap-2 px-2.5 text-left transition-colors duration-150 hover:bg-fill-strong"
                >
                  <ChevronRight
                    className={`size-3.5 shrink-0 text-ink-3 transition-transform duration-150 ${expanded ? "rotate-90" : ""}`}
                    strokeWidth={1.75}
                  />
                  <span className="min-w-0 flex-1 truncate font-mono text-xs text-ink-2" title={file.path}>
                    {file.path}
                  </span>
                  <span className="shrink-0 font-mono text-xs tabular-nums text-diff-add-fg">+{file.additions}</span>
                  <span className="shrink-0 font-mono text-xs tabular-nums text-diff-del-fg">−{file.deletions}</span>
                </button>
                {expanded ? (
                  <div className="min-w-0 border-t border-line">
                    {file.changes.map((change, index) => (
                      <CodeChange key={`${file.path}-${index}`} change={change} compact />
                    ))}
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      </div>
    </div>
  );
});
