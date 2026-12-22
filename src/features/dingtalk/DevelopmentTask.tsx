import { useMutation, useQueryClient } from "@tanstack/react-query";
import { DINGTALK_INBOX_KEY, DINGTALK_STATUS_KEY, dingtalkInbox, dingtalkStatus, dingtalkTaskPrepare, type DingtalkRecord, type DingtalkStatusReport } from "../../lib/dingtalk";
import { useWorkspace } from "../../lib/store";
import { rememberWorktreeProjects } from "../../lib/worktree-projects";
import { SecondaryButton } from "../../shared/ui/controls";
import { Copy } from "../../shared/ui/icons";
import { toast } from "../../shared/ui/toast";
import { useWorkspaceTabs } from "../shell/use-workspace-tabs";
import { openDevelopmentSession, openTaskMr, taskInScope } from "./model/development";
import { taskRoots } from "./model/taskWorkspace";

export function DevelopmentTask({ record }: { record: DingtalkRecord }) {
  const desktop = useWorkspace(state => state.runtimeTarget === "desktop");
  const tabs = useWorkspaceTabs();
  const client = useQueryClient();
  const open = useMutation({
    retry: false,
    mutationFn: async (input: { historical?: boolean; branch?: string }) => {
      if (input.historical) {
        const [status, rows] = await Promise.all([dingtalkStatus(true), dingtalkInbox()]);
        const live = rows.find(row => row.id === record.id);
        if (!live?.devTask || !taskInScope(live, status) || live.devTask.sessionPath !== record.devTask?.sessionPath) throw new Error("历史会话或群绑定已变更");
        rememberWorktreeProjects([{ cwd: live.devTask.worktree, project: live.cwd }]);
        return tabs.openSession({ cwd: live.devTask.worktree, path: live.devTask.sessionPath });
      }
      const task = input.branch
        ? await dingtalkTaskPrepare(record.id, undefined, taskRoots(record), input.branch, true)
        : await dingtalkTaskPrepare(record.id, undefined, taskRoots(record));
      rememberWorktreeProjects(task.workspaces.flatMap(ws => ws.worktree ? [{ cwd: ws.worktree.cwd, project: ws.root }] : []));
      client.setQueryData<DingtalkRecord[]>(DINGTALK_INBOX_KEY, rows => rows?.map(row => row.id === record.id ? { ...row, taskSession: { cwd: task.cwd, sessionPath: task.sessionPath }, taskWorkspaces: task.workspaces, baseBranchPrompt: undefined, error: "" } : row));
      await openDevelopmentSession(record, task, tabs.openSession, () => client.getQueryData<DingtalkStatusReport>(DINGTALK_STATUS_KEY));
    },
    onError: error => toast.error("打开开发会话失败", { description: String(error) }),
    onSettled: () => { void client.invalidateQueries({ queryKey: DINGTALK_INBOX_KEY }); },
  });
  const task = record.devTask;
  const branchPrompt = desktop && !record.taskSession ? record.baseBranchPrompt : undefined;
  const branchCandidates = branchPrompt
    ? [...new Set([...(branchPrompt.candidates ?? []), ...(branchPrompt.defaultBranch ? [branchPrompt.defaultBranch] : []), ...(branchPrompt.requested ? [branchPrompt.requested] : [])].filter(Boolean))]
    : [];
  if (!desktop && !task?.mr) return null;
  return <div className="flex flex-col gap-2">
    {branchCandidates.length > 0 && <div className="flex flex-wrap items-center gap-1.5 rounded-md border border-line bg-fill-weak px-2.5 py-2 text-xs">
      <span className="text-ink-2">选择基线分支直接开工：</span>
      {branchCandidates.map((branch) => {
        const tag = branch === branchPrompt?.defaultBranch
          ? "（默认）"
          : branch === branchPrompt?.requested
            ? "（AI 建议）"
            : "";
        return <SecondaryButton
          key={branch}
          disabled={open.isPending}
          onClick={() => open.mutate({ branch })}
        >
          {open.isPending && open.variables?.branch === branch ? `正在基于 ${branch} 开工…` : `按 ${branch} 开工${tag}`}
        </SecondaryButton>;
      })}
    </div>}
    <div className="flex flex-wrap items-center gap-2">
      {desktop && <SecondaryButton disabled={open.isPending || ((record.status === "queued" || record.status === "running") && !record.taskSession)} onClick={() => open.mutate({})}>
        {open.isPending && !open.variables?.historical && !open.variables?.branch ? "正在打开…" : record.taskOriginId && record.status === "needs_you" ? "继续原开发会话" : record.taskSession ? "打开开发会话" : "交给 agent"}
      </SecondaryButton>}
      {desktop && task && <SecondaryButton disabled={open.isPending} onClick={() => open.mutate({ historical: true })}>历史工作树会话</SecondaryButton>}
      {task?.mr && <>
        <SecondaryButton onClick={() => openTaskMr(task)}>收件箱查看 MR !{task.mr.number}</SecondaryButton>
        <SecondaryButton onClick={() => { void navigator.clipboard.writeText(task.mr!.url).then(() => toast.success("已复制 MR 链接"), error => toast.error(String(error))); }}>
          <Copy className="size-3.5" />复制 MR 链接
        </SecondaryButton>
      </>}
      {open.isError && <p role="alert" className="break-words text-xs text-negative">{String(open.error)}</p>}
    </div>
  </div>;
}
