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
 * 分叉会话顶部的血缘细条：
 * 轻量的单行细线栏，不抢正文视觉，支持一键跳回父会话或左右分屏对比。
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
    <div className="flex h-8 shrink-0 items-center justify-between gap-2 border-b border-stroke px-4 font-sans text-xs text-ink-3">
      <div className="flex min-w-0 items-center gap-1.5">
        <GitBranch aria-hidden className="size-3.5 shrink-0 text-ink-3" strokeWidth={1.75} />
        <span className="shrink-0">分叉自</span>
        {lineage.parentExists ? (
          <button
            type="button"
            onClick={() => void tabs.openSession({ path: lineage.parentSession, cwd: lineage.parentCwd }).catch(report)}
            className="truncate font-medium text-ink-2 underline-offset-2 transition-colors hover:text-ink-1 hover:underline"
            title={`跳转到原会话：${lineage.parentSession}`}
          >
            {parentLabel}
          </button>
        ) : (
          <span className="truncate text-ink-3">{parentLabel}</span>
        )}
        {lineage.worktreeBranch ? (
          <span
            className="hidden shrink-0 font-mono text-2xs text-ink-3 sm:inline"
            title={lineage.worktreePath}
          >
            · {lineage.worktreeBranch}
          </span>
        ) : null}
      </div>

      {lineage.parentExists ? (
        <button
          type="button"
          onClick={() => void tabs.openSessionInSplit(paneId, lineage.parentSession, lineage.parentCwd).catch(report)}
          className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-2 text-2xs text-ink-2 transition-colors hover:bg-fill-strong hover:text-ink-1"
          title="左右分屏对比原会话与当前分叉"
        >
          <PanelRight aria-hidden className="size-3" strokeWidth={1.75} />
          左右对比
        </button>
      ) : null}
    </div>
  );
}
