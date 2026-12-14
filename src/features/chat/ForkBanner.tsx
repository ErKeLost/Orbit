import { useQuery } from "@tanstack/react-query";
import { getSessionForkLineage } from "../../lib/fork";
import { report } from "../../lib/rpc";
import { useWorkspace } from "../../lib/store";
import { GitBranch, PanelRight } from "../../shared/ui/icons";
import { useWorkspaceTabs } from "../shell/use-workspace-tabs";

type Props = {
  sessionFile: string;
  paneId: string;
};

/**
 * 分叉会话顶部的血缘横幅（AGY `Forked from`）：
 * 展示来源会话标题、是否独立工作树，支持一键跳回父会话或左右分屏并排对比。
 */
export function ForkBanner({ sessionFile, paneId }: Props) {
  const runtimeTarget = useWorkspace((state) => state.runtimeTarget);
  const tabs = useWorkspaceTabs();
  const { data: lineage } = useQuery({
    queryKey: ["orbit", "fork-lineage", sessionFile],
    queryFn: () => getSessionForkLineage(sessionFile),
    enabled: runtimeTarget === "desktop" && Boolean(sessionFile),
    staleTime: 60_000,
  });

  if (!lineage) return null;

  const parentLabel = lineage.parentExists
    ? lineage.parentTitle || "原会话"
    : "已删除的会话";

  return (
    <div className="flex shrink-0 items-center justify-between gap-2 border-b border-line bg-surface-raised/70 px-3 py-1.5 font-sans text-xs text-ink-2">
      <div className="flex min-w-0 items-center gap-2">
        <GitBranch aria-hidden className="size-3.5 shrink-0 text-accent-ink" />
        <span className="shrink-0 text-ink-3">分叉自</span>
        {lineage.parentExists ? (
          <button
            type="button"
            onClick={() => void tabs.openSession({ path: lineage.parentSession, cwd: lineage.parentCwd }).catch(report)}
            className="truncate font-medium text-ink-1 underline-offset-2 hover:text-accent-ink hover:underline"
            title={`跳转到原会话：${lineage.parentSession}`}
          >
            {parentLabel}
          </button>
        ) : (
          <span className="truncate italic text-ink-3">{parentLabel}</span>
        )}
        {lineage.worktreeBranch ? (
          <span
            className="hidden rounded bg-accent/15 px-1.5 py-0.5 font-mono text-[10px] text-accent-ink sm:inline"
            title={lineage.worktreePath}
          >
            {lineage.worktreeBranch}
          </span>
        ) : null}
      </div>

      {lineage.parentExists ? (
        <button
          type="button"
          onClick={() => void tabs.openSessionInSplit(paneId, lineage.parentSession, lineage.parentCwd).catch(report)}
          className="inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-0.5 text-2xs text-ink-2 hover:bg-fill-strong hover:text-ink-1"
          title="左右分屏对比原会话与当前分叉"
        >
          <PanelRight aria-hidden className="size-3" />
          左右对比
        </button>
      ) : null}
    </div>
  );
}
