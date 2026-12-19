import { useEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { gitCheckout, gitCreateBranch, gitCurrentBranchKey, useGitBranches, useGitCurrentBranch, type GitBranchEntry } from "../../lib/git";
import { notifyGitChanged } from "../../platform/tauri/fs";
import { isSessionBusy, useWorkspace, useWorkspaceStore } from "../../lib/store";
import { isManagedWorktree, owningProject } from "../../lib/worktree-projects";
import { SessionWorktreesDialog } from "./SessionWorktreesDialog";
import { Popover } from "../../shared/ui/Popover";
import { useLockOverscroll } from "../../shared/hooks/useLockOverscroll";
import { Check, GitBranch, Loader, Plus, Search } from "../../shared/ui/icons";

/**
 * Composer 底部工具栏里的分支入口（Orbit `GitPickerTrigger` + `BranchPicker`）。
 *
 * 按钮显示当前 checkout 的分支名，点开是带搜索的分支列表：回车/点击切分支，
 * 输入一个不存在的名字就新建分支。切完刷新 branches / diff-stats /
 * changed-files 三条查询，文件栏与变更数随之更新。
 *
 * 运行中仍可查看和搜索分支，只有空闲时才能 checkout 或新建分支。
 *
 * `scope` 是当前目录的显示名，用来让读屏和悬停说明这是哪个目录的分支。
 */
export function BranchPicker({ cwd, scope }: { cwd: string; scope?: string }) {
  const workspace = useWorkspaceStore();
  const queryClient = useQueryClient();
  const locked = useWorkspace(isSessionBusy);
  const { data: current } = useGitCurrentBranch(cwd);
  const previousBranch = useRef(current);
  const [open, setOpen] = useState(false);
  const [worktreeBase, setWorktreeBase] = useState<string | null>(null);
  const desktop = useWorkspace(state => state.runtimeTarget === "desktop");
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const activeRef = useRef<HTMLButtonElement>(null);
  const lockOverscroll = useLockOverscroll<HTMLDivElement>();
  const { data: branches, refetch: refetchBranches } = useGitBranches(cwd, open);
  const rows = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return (branches?.branches ?? []).filter((branch) => {
      if (!needle && branch.managedWorktree && !branch.current) return false;
      return !needle || branch.name.toLowerCase().includes(needle);
    });
  }, [branches, query]);
  const createName = query.trim();
  const canCreate = !locked && Boolean(createName) && !rows.some((row) => row.name === createName);

  useEffect(() => {
    if (open) activeRef.current?.scrollIntoView({ block: "nearest" });
  }, [active, open]);

  useEffect(() => {
    if (open && !busy && previousBranch.current !== current) void refetchBranches();
    previousBranch.current = current;
  }, [busy, current, open, refetchBranches]);

  const refresh = () => Promise.all([
    queryClient.invalidateQueries({ queryKey: ["git", "branches", cwd] }),
    queryClient.invalidateQueries({ queryKey: ["git", "diff-stats", cwd] }),
    queryClient.invalidateQueries({ queryKey: ["git", "changed-files", cwd] }),
  ]);

  const run = async (action: () => Promise<string>) => {
    if (busy || isSessionBusy(workspace.getState())) return;
    setBusy(true);
    setError(null);
    try {
      const nextBranch = await action();
      const key = gitCurrentBranchKey(cwd);
      await queryClient.cancelQueries({ queryKey: key });
      queryClient.setQueryData(key, nextBranch);
      notifyGitChanged(cwd);
      setOpen(false);
      setQuery("");
      await refresh();
    } catch (reason) {
      setError(String(reason instanceof Error ? reason.message : reason));
    } finally {
      setBusy(false);
    }
  };

  const isCurrent = (branch: GitBranchEntry) => branch.remote == null && branch.name === current;
  const pick = (branch: GitBranchEntry) => {
    if (branch.checkedOutAt) return;
    if (isCurrent(branch)) {
      setOpen(false);
      return;
    }
    void run(() => gitCheckout(cwd, branch.name, branch.remote));
  };

  if (!current) return null;
  return (
    <div ref={root} className="relative flex min-w-0 shrink">
      <button
        type="button"
        title={scope ? `${scope} · ${current}` : current}
        aria-label={scope ? `${scope} 分支 ${current}` : `分支 ${current}`}
        aria-expanded={open}
        aria-haspopup="dialog"
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => setOpen((value) => !value)}
        className="flex h-6 min-w-0 max-w-56 items-center gap-1.5 rounded-md px-1.5 text-xs text-ink-2 hover:bg-fill-strong hover:text-ink-1 active:scale-[0.97] aria-expanded:bg-fill-strong aria-expanded:text-ink-1"
      >
        <GitBranch className="size-3.5 shrink-0" />
        <span className="relative min-w-0 flex-1 truncate">{current}</span>
      </button>
      {open ? (
        <Popover anchor={root} side="top" width={300} minHeight={180} maxHeight={360} onDismiss={() => setOpen(false)} role="dialog" aria-label={scope ? `分支 · ${scope}` : "分支"} className="flex flex-col overflow-hidden">
          <label className="flex shrink-0 items-center gap-2 border-b border-stroke px-3 py-2.5 text-ink-3">
            <Search className="size-3.5 shrink-0" strokeWidth={1.75} />
            <input
              autoFocus
              value={query}
              disabled={busy}
              placeholder={locked ? "Search branches" : "Search or create a branch"}
              onChange={(event) => {
                setQuery(event.target.value);
                setActive(0);
              }}
              onKeyDown={(event) => {
                if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                  event.preventDefault();
                  if (!locked) setActive((index) => Math.max(0, Math.min(rows.length - 1, index + (event.key === "ArrowDown" ? 1 : -1))));
                } else if (event.key === "Enter") {
                  event.preventDefault();
                  const row = rows[active];
                  if (row) pick(row);
                  else if (canCreate) void run(() => gitCreateBranch(cwd, createName));
                }
              }}
              className="min-w-0 flex-1 bg-transparent font-sans text-ui text-ink-1 outline-none placeholder:text-ink-3 disabled:opacity-60"
            />
            {busy ? <Loader className="size-3.5 shrink-0 animate-spin" /> : null}
          </label>
          {locked ? <p role="status" className="shrink-0 border-b border-stroke px-3 py-2 text-2xs text-ink-3">会话运行中，暂不可切换或新建分支</p> : null}
          <div ref={lockOverscroll} className="min-h-0 flex-1 overflow-y-auto overscroll-none px-1.5 py-1.5">
            {!branches ? <div className="px-2 py-3 text-xs text-ink-3">正在读取分支…</div> : null}
            {rows.map((row, index) => {
              const highlighted = index === active;
              const selected = isCurrent(row);
              const lockedElsewhere = Boolean(row.checkedOutAt);
              return (
                <button
                  key={`${row.remote ?? "local"}:${row.name}`}
                  ref={highlighted ? activeRef : undefined}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  disabled={busy || lockedElsewhere || (locked && !selected)}
                  title={lockedElsewhere ? `已在工作树 ${row.checkedOutAt} 中检出` : row.name}
                  onMouseDown={(event) => event.preventDefault()}
                  onMouseEnter={() => { if (!locked && !lockedElsewhere) setActive(index); }}
                  onClick={() => pick(row)}
                  className={`flex h-8 w-full items-center gap-2 rounded-lg px-2 text-left text-ui disabled:cursor-not-allowed disabled:opacity-60 ${
                    (!locked && !lockedElsewhere && highlighted) || selected ? "bg-selection text-ink-1" : "text-ink-1 enabled:hover:bg-fill"
                  }`}
                >
                  {selected ? <Check className="size-3.5 shrink-0" strokeWidth={1.75} /> : <GitBranch className="size-3.5 shrink-0 text-ink-3" strokeWidth={1.75} />}
                  <span className={`min-w-0 flex-1 truncate ${selected ? "font-medium" : ""}`}>{row.name}</span>
                  {lockedElsewhere ? <span className="shrink-0 rounded bg-fill px-1.5 py-0.5 text-2xs text-ink-3">工作树占用</span> : null}
                  {!lockedElsewhere && row.remote ? <span className="shrink-0 rounded bg-fill px-1.5 py-0.5 text-2xs text-ink-3">{row.remote}</span> : null}
                </button>
              );
            })}
            {branches && rows.length === 0 && !canCreate ? <p className="px-2.5 py-5 text-center text-xs text-ink-3">没有匹配的分支</p> : null}
          </div>
          {desktop ? (
            <button type="button" disabled={busy} onClick={() => {
              setWorktreeBase(query.trim() || "HEAD");
              setOpen(false);
            }} className="shrink-0 border-t border-stroke px-3 py-2 text-left text-ui text-ink-2 hover:bg-fill-strong">
              独立工作树会话…
            </button>
          ) : null}
          {error ? <p className="max-h-16 shrink-0 overflow-y-auto whitespace-pre-wrap border-t border-stroke px-2.5 py-2 text-2xs leading-4 text-negative/90">{error}</p> : null}
          {canCreate ? (
            <div className="shrink-0 border-t border-stroke p-1 px-1.5">
              <button
                type="button"
                disabled={busy}
                onClick={() => void run(() => gitCreateBranch(cwd, createName))}
                className="flex h-7.5 w-full items-center gap-2.5 rounded-lg px-2.5 text-left text-ui text-ink-2 hover:bg-fill-strong hover:text-ink-1 disabled:opacity-60"
              >
                <Plus className="size-4 shrink-0" strokeWidth={1.75} />
                <span className="min-w-0 truncate">创建分支 {createName}</span>
              </button>
            </div>
          ) : null}
        </Popover>
      ) : null}
      {worktreeBase !== null ? <SessionWorktreesDialog cwd={cwd} ownerProject={isManagedWorktree(cwd) ? owningProject(cwd) : undefined} initialBase={worktreeBase} onClose={() => setWorktreeBase(null)} /> : null}
    </div>
  );
}
