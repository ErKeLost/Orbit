import { useState, type KeyboardEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { invoke } from "../../lib/native";
import { useWorkspace } from "../../lib/store";
import { rememberWorktreeProjects } from "../../lib/worktree-projects";
import { Modal } from "../../shared/ui/Modal";
import { Button, Input, Segmented } from "../../shared/ui/controls";
import { Check, Folder, GitBranch, Search } from "../../shared/ui/icons";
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

type WorktreeRefs = { hasHead: boolean; refs: string[] };

const REF_GROUPS = [
  { label: "本地分支", prefix: "refs/heads/", filter: "本地" },
  { label: "远端跟踪分支", prefix: "refs/remotes/", filter: "远端" },
  { label: "标签", prefix: "refs/tags/", filter: "标签" },
];
const REF_FILTERS = [{ value: "", label: "全部" }, ...REF_GROUPS.map(group => ({ value: group.prefix, label: group.filter }))];

function refLabel(ref: string) {
  return ref.replace(/^refs\/(heads|remotes|tags)\//, "");
}

function canFetchRevision(ref: string) {
  return !ref.startsWith("refs/tags/") && !/^[a-f\d]{7,64}$/i.test(ref);
}

function BaseRevisionPicker({ cwd, base, disabled, onSelect }: { cwd: string; base: string; disabled: boolean; onSelect: (revision: string) => void }) {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState("");
  const catalog = useQuery({
    queryKey: ["git", "session-worktree-refs", cwd],
    queryFn: () => invoke<WorktreeRefs>("list_session_worktree_refs", { cwd }),
    retry: false,
  });
  const term = query.trim();
  const needle = term.toLowerCase();
  const matches = (catalog.data?.refs ?? []).filter(ref => ref.startsWith(filter) && ref.toLowerCase().includes(needle));
  const head = !filter && catalog.data?.hasHead !== false && "head 当前提交".includes(needle);
  const exact = matches.filter(ref => ref === term || refLabel(ref) === term);
  const manual = !filter && term && !exact.length && term !== "HEAD";

  function selectOnEnter(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
    event.preventDefault();
    if (!term) return;
    const revision = exact[0] ?? (term === "HEAD" && head ? "HEAD" : matches[0] ?? (manual ? term : undefined));
    if (revision && exact.length <= 1) onSelect(revision);
  }

  function option(revision: string, label: string, detail?: string) {
    const selected = revision === base;
    return (
      <button key={revision} type="button" disabled={disabled} aria-pressed={selected} title={revision}
        onClick={() => onSelect(revision)}
        className="flex min-h-8 w-full min-w-0 items-center gap-2 rounded-md px-2 py-1 text-left text-xs text-ink-1 aria-pressed:bg-selection enabled:hover:bg-fill-strong focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent disabled:opacity-50">
        <span className="min-w-0 flex-1 truncate font-mono">{label}</span>
        {detail ? <span className="shrink-0 text-2xs text-ink-3">{detail}</span> : null}
        {selected ? <Check aria-hidden="true" className="size-4 shrink-0 text-ink-2" strokeWidth={1.75} /> : null}
      </button>
    );
  }

  return (
    <div className="min-w-0">
      <div className="mb-2 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <h3 className="text-ui font-medium text-ink-1">起始版本</h3>
        <div className="flex min-w-0 items-baseline gap-2 text-xs text-ink-3" title={base}>
          <span className="shrink-0">已选</span>
          <code className="truncate text-ink-1">{refLabel(base)}</code>
        </div>
      </div>
      <div className="overflow-hidden rounded-lg border border-line bg-background-base/40">
        <label className="relative block border-b border-line">
          <Search aria-hidden="true" className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-ink-3" strokeWidth={1.75} />
          <Input type="search" aria-label="搜索起始版本" placeholder="搜索分支、标签，或输入提交 SHA" value={query} disabled={disabled}
            onChange={event => setQuery(event.target.value)} onKeyDown={selectOnEnter}
            className="h-9 rounded-none border-0 pl-9 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent" />
        </label>
        <div className="border-b border-line px-2 py-1.5">
          <Segmented label="起始版本类型" value={filter} options={REF_FILTERS} onChange={setFilter} />
        </div>
        <div className="max-h-40 overflow-y-auto overscroll-contain px-1 py-1">
          {catalog.isPending ? <p role="status" className="px-2 py-2 text-xs text-ink-3">正在读取分支和标签…</p> : null}
          {catalog.isError ? (
            <div className="flex flex-wrap items-center justify-between gap-2 px-2 py-1">
              <p role="alert" className="min-w-0 break-words text-xs text-negative">{String(catalog.error)}</p>
              <Button variant="outline" disabled={disabled || catalog.isFetching} onClick={() => void catalog.refetch()}>重试</Button>
            </div>
          ) : null}
          {head ? option("HEAD", "HEAD", "当前提交") : null}
          {REF_GROUPS.map(group => {
            const refs = matches.filter(ref => ref.startsWith(group.prefix));
            if (!refs.length) return null;
            return (
              <div key={group.prefix} role="group" aria-label={group.label}>
                {!filter ? <p className="px-2 pt-2 pb-1 text-2xs text-ink-3">{group.label}</p> : null}
                {refs.map(ref => option(ref, refLabel(ref)))}
              </div>
            );
          })}
          {manual ? option(term, term, "使用输入的版本") : null}
          {catalog.isSuccess && !head && matches.length === 0 && !manual ? (
            <p role="status" className="px-2 py-2 text-xs text-ink-2">{term || filter ? "没有匹配的分支或标签" : "没有可选的分支或标签。新仓库需要先提交一次。"}</p>
          ) : null}
        </div>
      </div>
    </div>
  );
}

export function SessionWorktreesDialog({ cwd, ownerProject, initialBase, onClose }: { cwd: string; ownerProject?: string; initialBase: string; onClose: () => void }) {
  const sessionCwd = useWorkspace(state => state.cwd);
  const project = ownerProject ?? (sessionCwd || cwd);
  const [includeChanges, setIncludeChanges] = useState(false);
  const [fetchLatest, setFetchLatest] = useState(false);
  const client = useQueryClient();
  const [base, setBase] = useState(initialBase.trim() || "HEAD");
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
      const tree = record ?? await invoke<SessionWorktree>("create_session_worktree", { cwd, project, base, includeChanges, fetchLatest });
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

  const working = Boolean(pending);
  const fetchAllowed = canFetchRevision(base);
  return <Modal title="独立工作树会话" size="md" fitViewport className="bg-background-base" onClose={() => { if (!working) onClose(); }}>
    <div className="flex flex-col gap-4 p-4 text-ui">
      <div className="flex min-w-0 items-center gap-2 rounded-lg bg-fill px-3 py-2 text-xs text-ink-2" title={cwd}>
        <Folder aria-hidden="true" className="size-4 shrink-0 text-ink-3" strokeWidth={1.75} />
        <span className="shrink-0">项目目录</span>
        <code className="min-w-0 truncate">{cwd}</code>
      </div>
      <form className="flex flex-col gap-4" onSubmit={event => { event.preventDefault(); void start(); }}>
        <BaseRevisionPicker cwd={cwd} base={base} disabled={working} onSelect={revision => {
          setBase(revision);
          if (!canFetchRevision(revision)) setFetchLatest(false);
        }} />
        <div className="grid gap-3">
          <label className="flex items-start gap-2 text-xs text-ink-1">
            <input type="checkbox" className="mt-0.5 size-3.5 shrink-0 accent-accent" checked={includeChanges} disabled={working} onChange={event => setIncludeChanges(event.target.checked)} />
            <span className="grid gap-1">
              复制当前目录的未提交改动
              <span className="leading-relaxed text-ink-2">已修改文件和未被 Git 忽略的新文件会复制为未暂存改动。</span>
            </span>
          </label>
          <label className="flex items-start gap-2 text-xs text-ink-1 has-disabled:text-ink-3">
            <input type="checkbox" className="mt-0.5 size-3.5 shrink-0 accent-accent" checked={fetchLatest} disabled={working || !fetchAllowed} onChange={event => setFetchLatest(event.target.checked)} />
            <span className="grid gap-1">
              使用起始分支的最新远端提交
              <span className="leading-relaxed text-ink-2">适用于本地分支或远端跟踪分支。</span>
            </span>
          </label>
        </div>
        {error ? <p role="alert" className="whitespace-pre-wrap break-words text-xs text-negative">{error}</p> : null}
        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-line pt-3">
          <Button variant="ghost" className="h-8" disabled={working} onClick={onClose}>取消</Button>
          <Button type="submit" variant="default" className="h-8" disabled={working}>{pending === "create" ? "正在创建…" : "新建独立会话"}</Button>
        </div>
      </form>
      {inventory.data?.length ? <section className="min-w-0 border-t border-line pt-3">
        <h3 className="text-xs font-medium text-ink-2">已有工作树</h3>
        <ul className="mt-2 grid gap-1">
          {inventory.data.map(tree => <li key={tree.id} className="flex min-w-0 items-center gap-2">
            <button type="button" className="flex min-w-0 flex-1 items-center gap-2 rounded-lg px-2 py-2 text-left enabled:hover:bg-fill disabled:opacity-50" title={tree.cwd} disabled={working} onClick={() => void start(tree)}>
              <GitBranch aria-hidden="true" className="size-4 shrink-0 text-ink-3" strokeWidth={1.75} />
              <span className="min-w-0 flex-1">
                <span className="block truncate font-mono text-xs">{tree.branch}</span>
                {tree.missing ? <span className="block text-xs text-accent-ink">从保留的分支恢复工作树</span> : null}
                {tree.hasSession === false ? <span className="block text-xs text-ink-3">历史已删除，在此工作树开始新会话</span> : null}
                <span className="block truncate text-xs text-ink-3">{tree.cwd}</span>
              </span>
            </button>
            {!tree.missing ? <WorktreeRemoveButton project={tree.project} id={tree.id} branch={tree.branch} onRemoved={() => {
              void inventory.refetch();
              void client.invalidateQueries({ queryKey: ["pi", "sessions", tree.project] });
            }} /> : null}
          </li>)}
        </ul>
      </section> : null}
      {inventory.error ? <p role="alert" className="whitespace-pre-wrap break-words text-xs text-negative">{String(inventory.error)}</p> : null}
    </div>
  </Modal>;
}
