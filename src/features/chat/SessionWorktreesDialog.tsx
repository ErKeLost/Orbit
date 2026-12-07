import { rememberWorktreeProjects } from "../../lib/worktree-projects";
import { useId, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useGitBranches } from "../../lib/git";
import { invoke } from "../../lib/native";
import { useWorkspace } from "../../lib/store";
import { Modal } from "../../shared/ui/Modal";
import { Button, Input } from "../../shared/ui/controls";
import { workspaceTabs } from "../shell/use-workspace-tabs";
import { WorktreeRemoveButton } from "./WorktreeRemoveButton";

type SessionWorktree = {
  missing?: boolean;
  hasSession?: boolean;
  id: string;
  project: string;
  cwd: string;
  branch: string;
  base: string;
  sessionPath: string;
};

export function SessionWorktreesDialog({ cwd, ownerProject, initialBase, onClose }: { cwd: string; ownerProject?: string; initialBase: string; onClose: () => void }) {
  const sessionCwd = useWorkspace(state => state.cwd);
  const project = ownerProject ?? (sessionCwd || cwd);
  const branchListId = useId();
  const branches = useGitBranches(cwd);
  const [includeChanges, setIncludeChanges] = useState(false);
  const [fetchLatest, setFetchLatest] = useState(false);
  const client = useQueryClient();
  const [base, setBase] = useState(initialBase);
  const [pending, setPending] = useState("");
  const [error, setError] = useState("");
  const inventory = useQuery({
    queryKey: ["git", "session-worktrees", project],
    queryFn: () => invoke<SessionWorktree[]>("list_session_worktrees", { project }),
    staleTime: 0,
  });

  async function start(record?: SessionWorktree) {
    if (pending) return;
    setPending(record?.id || "create");
    setError("");
    try {
      const tree = record ?? await invoke<SessionWorktree>("create_session_worktree", { cwd, project, base: base.trim() || "HEAD", includeChanges, fetchLatest });
      rememberWorktreeProjects([tree]);
      if (!record) {
        await Promise.all([
          inventory.refetch(),
          client.invalidateQueries({ queryKey: ["pi", "sessions", tree.project] }),
        ]);
      }
      if (record?.missing) {
        await invoke("restore_session_worktree", { project: record.project, id: record.id });
        await inventory.refetch();
      }
      if (record?.hasSession === false) await workspaceTabs.create(tree.cwd);
      else await workspaceTabs.openSession({ cwd: tree.cwd, path: tree.sessionPath });
      onClose();
    } catch (reason) {
      setError(String(reason instanceof Error ? reason.message : reason));
    } finally {
      setPending("");
    }
  }

  return <Modal title="独立工作树会话" size="sm" fitViewport onClose={() => { if (!pending) onClose(); }}>
    <div className="flex flex-col gap-4 p-4 text-ui">
      <form className="flex flex-col gap-2" onSubmit={event => { event.preventDefault(); void start(); }}>
        <label className="flex flex-col gap-1">起始分支、标签或提交
          <Input list={branchListId} value={base} placeholder="HEAD" disabled={Boolean(pending)} onChange={event => setBase(event.target.value)} />
        </label>
        <datalist id={branchListId}>
          <option value="HEAD" />
          {branches.data?.branches.map(ref => <option key={`${ref.remote ?? "local"}:${ref.name}`} value={ref.remote ? `${ref.remote}/${ref.name}` : ref.name} />)}
        </datalist>
        <label className="flex items-center gap-2 text-xs text-ink-2">
          <input type="checkbox" checked={includeChanges} disabled={Boolean(pending)} onChange={event => setIncludeChanges(event.target.checked)} />
          复制当前目录的未提交改动
        </label>
        <p className="text-xs text-ink-3">会话使用独立分支和目录。勾选后，已修改的文件和未被 Git 忽略的新文件会复制为未暂存改动。</p>
        <label className="flex items-center gap-2 text-xs text-ink-2">
          <input type="checkbox" checked={fetchLatest} disabled={Boolean(pending)} onChange={event => setFetchLatest(event.target.checked)} />
          使用起始分支的最新远端提交
        </label>
        <Button type="submit" className="primary self-start" disabled={Boolean(pending)}>{pending === "create" ? "正在创建…" : "新建独立会话"}</Button>
      </form>
      {inventory.data?.length ? <ul className="flex flex-col gap-1 border-t border-stroke pt-2">
        {inventory.data.map(tree => <li key={tree.id} className="flex items-center gap-2">
          <button className="flex min-w-0 flex-1 flex-col rounded-md px-2 py-1.5 text-left hover:bg-fill" title={tree.cwd} disabled={Boolean(pending)} onClick={() => void start(tree)}>
            <span className="w-full truncate">{tree.branch}</span>
            {tree.missing ? <span className="text-xs text-accent">从保留的分支恢复工作树</span> : null}
            {tree.hasSession === false ? <span className="text-xs text-ink-3">历史已删除，在此工作树开始新会话</span> : null}
            <span className="w-full truncate text-xs text-ink-3">{tree.cwd}</span>
          </button>
          {!tree.missing ? <WorktreeRemoveButton project={tree.project} id={tree.id} branch={tree.branch} onRemoved={() => { void inventory.refetch(); void client.invalidateQueries({ queryKey: ["pi", "sessions", tree.project] }); }} /> : null}
        </li>)}
      </ul> : null}
      {error || inventory.error ? <p role="alert" className="whitespace-pre-wrap break-words text-xs text-negative">{error || String(inventory.error)}</p> : null}
    </div>
  </Modal>;
}
