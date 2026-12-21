import { useState, type KeyboardEvent, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { confirm } from "@tauri-apps/plugin-dialog";
import { invoke } from "../../lib/native";
import { useWorkspace } from "../../lib/store";
import { owningProject, rememberWorktreeProjects } from "../../lib/worktree-projects";
import { notifyGitChanged } from "../../platform/tauri/fs";
import { Modal } from "../../shared/ui/Modal";
import { Button, Input, Segmented } from "../../shared/ui/controls";
import { Check, Folder, GitBranch, GitMerge, Search, Trash } from "../../shared/ui/icons";
import { toast } from "../../shared/ui/toast";
import { workspaceTabs } from "../shell/use-workspace-tabs";
import { WorktreeRemoveButton } from "./WorktreeRemoveButton";

type SessionWorktree = {
  missing?: boolean;
  hasSession?: boolean;
  branchExists?: boolean;
  dirtyCount?: number;
  ignoredCount?: number;
  aheadCount?: number;
  currentBranch?: string;
  id: string;
  project: string;
  cwd: string;
  branch: string;
  base: string;
  baseRef?: string;
  sessionPath: string;
};

type MergeWorktreeResult = {
  mergedBranch: string;
  targetBranch: string;
  strategy: string;
  commits: number;
  summary: string;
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

/* ------------------------------------------------------------------ pieces */

/** 分区标题：左边标题 + 计数，右边一行提示。 */
function SectionHeading({ title, count, hint, htmlFor }: { title: string; count?: number; hint?: string; htmlFor?: string }) {
  return (
    <div className="flex min-w-0 items-baseline justify-between gap-x-3 gap-y-1">
      <h3 id={htmlFor} className="flex items-baseline gap-2 text-ui font-medium text-ink-1">
        {title}
        {count !== undefined ? <span className="font-mono text-2xs text-ink-3">{count}</span> : null}
      </h3>
      {hint ? <span className="min-w-0 truncate text-2xs text-ink-3">{hint}</span> : null}
    </div>
  );
}

/** 状态小标签：等宽、浅底、按语义着色。 */
function StatusBadge({ tone = "neutral", children }: { tone?: "neutral" | "accent" | "warning"; children: ReactNode }) {
  const tones = {
    neutral: "bg-fill-strong text-ink-2",
    accent: "bg-accent/15 text-accent-ink",
    warning: "bg-warning/15 text-warning",
  };
  return <span className={`shrink-0 rounded-md px-1.5 py-0.5 font-mono text-2xs leading-4 ${tones[tone]}`}>{children}</span>;
}

function FieldLabel({ children }: { children: ReactNode }) {
  return <h3 className="text-ui font-medium text-ink-1">{children}</h3>;
}

/* ------------------------------------------------------- 起始版本选择器 */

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
      <button
        key={revision}
        type="button"
        role="option"
        aria-pressed={selected}
        aria-selected={selected}
        disabled={disabled}
        title={revision}
        onClick={() => onSelect(revision)}
        className="group/option flex min-h-8 w-full min-w-0 items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs text-ink-1 aria-selected:bg-selection enabled:hover:bg-fill-strong focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent disabled:opacity-50"
      >
        <span className="min-w-0 flex-1 truncate font-mono" dir="ltr">{label}</span>
        {detail ? <span className="shrink-0 text-2xs text-ink-3">{detail}</span> : null}
        <Check
          aria-hidden="true"
          className={`size-3.5 shrink-0 text-ink-2 ${selected ? "" : "opacity-0 group-hover/option:opacity-40"}`}
          strokeWidth={1.75}
        />
      </button>
    );
  }

  return (
    <div className="min-w-0">
      <SectionHeading title="起始版本" hint={undefined} />
      <div className="mt-2 flex min-w-0 items-center justify-between gap-3">
        <span className="min-w-0 truncate text-xs text-ink-3">新工作树从这个提交分出来；之后随时可以合回。</span>
        <span className="flex shrink-0 items-baseline gap-1.5 text-2xs text-ink-3" title={base}>
          已选
          <code className="max-w-48 truncate font-mono text-xs text-ink-1" dir="ltr">{refLabel(base)}</code>
        </span>
      </div>
      <div className="mt-2 overflow-hidden rounded-lg border border-line bg-fill-weak/40">
        <label className="relative block border-b border-line">
          <Search aria-hidden="true" className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-ink-3" strokeWidth={1.75} />
          <Input
            type="search"
            aria-label="搜索起始版本"
            placeholder="搜索分支、标签，或输入提交 SHA"
            value={query}
            disabled={disabled}
            onChange={event => setQuery(event.target.value)}
            onKeyDown={selectOnEnter}
            className="h-9 rounded-none border-0 bg-transparent pl-9 pr-3 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent"
          />
        </label>
        <div className="border-b border-line px-2 py-1.5">
          <Segmented label="起始版本类型" value={filter} options={REF_FILTERS} onChange={setFilter} />
        </div>
        <div role="listbox" aria-label="起始版本" className="max-h-56 overflow-y-auto overscroll-contain p-1">
          {catalog.isPending ? <p role="status" className="px-2.5 py-2 text-xs text-ink-3">正在读取分支和标签…</p> : null}
          {catalog.isError ? (
            <div className="flex flex-wrap items-center justify-between gap-2 px-2.5 py-1.5">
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
                {!filter ? <p className="px-2.5 pt-2 pb-1 text-2xs text-ink-3">{group.label}</p> : null}
                {refs.map(ref => option(ref, refLabel(ref)))}
              </div>
            );
          })}
          {manual ? option(term, term, "使用输入的版本") : null}
          {catalog.isSuccess && !head && matches.length === 0 && !manual ? (
            <p role="status" className="px-2.5 py-2 text-xs text-ink-2">
              {term || filter ? "没有匹配的分支或标签" : "没有可选的分支或标签。新仓库需要先提交一次。"}
            </p>
          ) : null}
        </div>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------ 选项行 */

function OptionRow({ checked, disabled, onToggle, title, description }: { checked: boolean; disabled?: boolean; onToggle: (next: boolean) => void; title: string; description: string }) {
  return (
    <label className={`flex items-start gap-2.5 rounded-lg px-1 py-0.5 ${disabled ? "text-ink-3" : "cursor-pointer text-ink-1"}`}>
      <input type="checkbox" className="mt-1 size-3.5 shrink-0 accent-accent" checked={checked} disabled={disabled} onChange={event => onToggle(event.target.checked)} />
      <span className="grid gap-0.5">
        <span className="text-ui font-medium">{title}</span>
        <span className="text-xs leading-relaxed text-ink-3">{description}</span>
      </span>
    </label>
  );
}

/* -------------------------------------------------------- 已有工作树 */

function WorktreeRow({ tree, disabled, mergeMenuOpen, onToggleMerge, onMerge, onOpen, onPurge, onBusyChange, refresh }: {
  tree: SessionWorktree;
  disabled: boolean;
  mergeMenuOpen: boolean;
  onToggleMerge: () => void;
  onMerge: (strategy: "merge" | "squash" | "apply_patch") => void;
  onOpen: () => void;
  onPurge: () => void;
  onBusyChange: (busy: boolean) => void;
  refresh: () => void;
}) {
  const branchName = tree.currentBranch || tree.branch;
  const ahead = tree.aheadCount ?? 0;
  const dirty = tree.dirtyCount ?? 0;
  const canMerge = !tree.missing && (ahead > 0 || dirty > 0);
  return (
    <li className="rounded-lg border border-line bg-fill-weak/40 transition-colors hover:bg-fill">
      <div className="flex min-w-0 items-center gap-1 px-1.5 py-1.5">
        <button
          type="button"
          className="flex min-w-0 flex-1 items-start gap-2.5 rounded-md px-1.5 py-1 text-left enabled:hover:bg-fill-strong disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-accent"
          title={tree.cwd}
          disabled={disabled || (tree.missing && tree.branchExists === false)}
          onClick={onOpen}
        >
          <GitBranch aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-ink-3" strokeWidth={1.75} />
          <span className="min-w-0 flex-1">
            <span className="flex min-w-0 flex-wrap items-center gap-1.5">
              <span className="truncate font-mono text-xs font-medium text-ink-1" dir="ltr">{branchName}</span>
              {ahead > 0 ? <StatusBadge tone="accent">↑ {ahead}</StatusBadge> : null}
              {dirty > 0 ? <StatusBadge tone="warning">{dirty} 项未提交</StatusBadge> : null}
              {tree.missing ? <StatusBadge>{tree.branchExists === false ? "分支已删除" : "已归档 · 点击恢复"}</StatusBadge> : null}
            </span>
            <span className="mt-0.5 block truncate text-2xs text-ink-3" dir="ltr">
              {tree.baseRef ? `基线 ${refLabel(tree.baseRef)}` : null}
              {tree.baseRef && tree.cwd ? " · " : ""}
              {tree.hasSession === false ? "历史已删，将新建会话 · " : ""}
              {tree.cwd}
            </span>
          </span>
        </button>
        <div className="flex shrink-0 items-center gap-0.5">
          {canMerge ? (
            <button
              type="button"
              disabled={disabled}
              aria-expanded={mergeMenuOpen}
              onClick={onToggleMerge}
              className="inline-flex h-7 items-center gap-1 rounded-md px-2 text-xs text-accent-ink hover:bg-fill-strong focus-visible:outline-2 focus-visible:outline-accent disabled:opacity-50"
              title="将工作树改动合回主目录"
            >
              <GitMerge className="size-3.5" strokeWidth={1.75} />
              合回
            </button>
          ) : null}
          {!tree.missing ? (
            <WorktreeRemoveButton
              project={tree.project}
              id={tree.id}
              branch={branchName}
              cwd={tree.cwd}
              disabled={disabled}
              onBusyChange={onBusyChange}
              onRemoved={refresh}
            />
          ) : null}
          <button
            type="button"
            disabled={disabled}
            aria-label={`彻底删除工作树 ${branchName}`}
            title="彻底删除工作树、分支与记录"
            onClick={onPurge}
            className="grid size-7 place-items-center rounded-md text-ink-3 hover:bg-negative/15 hover:text-negative focus-visible:outline-2 focus-visible:outline-accent disabled:opacity-50"
          >
            <Trash className="size-3.5" strokeWidth={1.75} />
          </button>
        </div>
      </div>
      {mergeMenuOpen ? (
        <div className="mx-3 mb-2 flex flex-wrap items-center gap-1.5 border-t border-line pt-2 text-xs">
          <span className="text-2xs text-ink-3">合回方式</span>
          {ahead > 0 && dirty === 0 ? (
            <>
              <Button variant="outline" className="h-6 px-2 text-2xs" disabled={disabled} onClick={() => onMerge("merge")}>合并提交（Merge）</Button>
              <Button variant="outline" className="h-6 px-2 text-2xs" disabled={disabled} onClick={() => onMerge("squash")}>压缩提交（Squash）</Button>
            </>
          ) : null}
          <Button variant="outline" className="h-6 px-2 text-2xs" disabled={disabled} onClick={() => onMerge("apply_patch")}>应用改动到主目录</Button>
        </div>
      ) : null}
    </li>
  );
}

/* ---------------------------------------------------------------- dialog */

export function SessionWorktreesDialog({ cwd, ownerProject, initialBase, onClose }: { cwd: string; ownerProject?: string; initialBase: string; onClose: () => void }) {
  const sessionCwd = useWorkspace(state => state.cwd);
  const project = owningProject(ownerProject ?? (sessionCwd || cwd));
  const [includeChanges, setIncludeChanges] = useState(false);
  const [fetchLatest, setFetchLatest] = useState(false);
  const client = useQueryClient();
  const [base, setBase] = useState(initialBase.trim() || "HEAD");
  const [pending, setPending] = useState("");
  const [mergeOpenId, setMergeOpenId] = useState<string | null>(null);
  const [error, setError] = useState("");
  const inventory = useQuery({
    queryKey: ["git", "session-worktrees", project],
    queryFn: () => invoke<SessionWorktree[]>("list_session_worktrees", { project }),
    staleTime: 0,
  });

  async function refreshProjectState(ownerPath: string) {
    await Promise.all([
      inventory.refetch(),
      client.invalidateQueries({ queryKey: ["pi", "sessions", ownerPath] }),
      client.invalidateQueries({ queryKey: ["git", "branches", ownerPath] }),
      client.invalidateQueries({ queryKey: ["git", "diff-stats", ownerPath] }),
      client.invalidateQueries({ queryKey: ["git", "changed-files", ownerPath] }),
    ]);
    notifyGitChanged(ownerPath);
  }

  async function start(record?: SessionWorktree) {
    if (pending) return;
    setPending(record?.id || "create");
    setError("");
    try {
      const tree = record ?? await invoke<SessionWorktree>("create_session_worktree", { cwd, project, base, includeChanges, fetchLatest });
      rememberWorktreeProjects([tree]);
      if (!record) {
        await refreshProjectState(tree.project);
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

  async function mergeTree(tree: SessionWorktree, strategy: "merge" | "squash" | "apply_patch") {
    if (pending) return;
    setPending(`merge:${tree.id}`);
    setMergeOpenId(null);
    setError("");
    try {
      const res = await invoke<MergeWorktreeResult>("merge_session_worktree", {
        project: tree.project,
        id: tree.id,
        strategy,
      });
      toast.success("已合回主目录", { description: res.summary });
      await refreshProjectState(tree.project);
    } catch (reason) {
      setError(String(reason instanceof Error ? reason.message : reason));
    } finally {
      setPending("");
    }
  }

  async function purgeTree(tree: SessionWorktree) {
    if (pending) return;
    const branchLabel = tree.currentBranch || tree.branch;
    const accepted = await confirm(
      `彻底删除工作树「${branchLabel}」？这会移除工作树目录、本地分支及管理记录（对话历史文件保留）。`,
      { title: "彻底删除工作树", kind: "warning", okLabel: "彻底删除", cancelLabel: "取消" },
    );
    if (!accepted) return;
    setPending(`purge:${tree.id}`);
    setError("");
    try {
      window.dispatchEvent(new CustomEvent("orbit:close-worktree-terminals", { detail: { cwd: tree.cwd } }));
      await new Promise(resolve => setTimeout(resolve, 60));
      try {
        await invoke("purge_session_worktree", { project: tree.project, id: tree.id, force: false, deleteBranch: true });
      } catch (firstErr) {
        const msg = String(firstErr instanceof Error ? firstErr.message : firstErr);
        if (msg.includes("强制彻底删除")) {
          const forceAccepted = await confirm(`${msg}\n\n确认强制丢弃未提交/未合并的改动并删除该分支？`, {
            title: "强制彻底删除工作树", kind: "warning", okLabel: "强制删除", cancelLabel: "取消",
          });
          if (!forceAccepted) return;
          await invoke("purge_session_worktree", { project: tree.project, id: tree.id, force: true, deleteBranch: true });
        } else {
          throw firstErr;
        }
      }
      toast.success("已彻底删除工作树", { description: branchLabel });
      await refreshProjectState(tree.project);
    } catch (reason) {
      setError(String(reason instanceof Error ? reason.message : reason));
    } finally {
      setPending("");
    }
  }

  const working = Boolean(pending);
  const fetchAllowed = canFetchRevision(base);
  const trees = inventory.data ?? [];
  return (
    <Modal
      title="独立工作树会话"
      description="在独立工作树里开会话：主目录不受影响，做完再合回。"
      size="md"
      fitViewport
      className="bg-background-base"
      onClose={() => { if (!working) onClose(); }}
    >
      <form
        className="flex min-h-full flex-col"
        onSubmit={event => { event.preventDefault(); void start(); }}
      >
        {/* 主体：随内容滚动 */}
        <div className="flex flex-col gap-5 px-5 pt-1 pb-5">
          {/* 所属项目 */}
          <section className="min-w-0">
            <FieldLabel>所属项目</FieldLabel>
            <div className="mt-2 flex min-w-0 items-center gap-2 rounded-lg border border-line bg-fill-weak/40 px-3 py-2 text-xs" title={project}>
              <Folder aria-hidden="true" className="size-4 shrink-0 text-ink-3" strokeWidth={1.75} />
              <code className="min-w-0 flex-1 truncate font-mono text-ink-1" dir="ltr">{project}</code>
            </div>
          </section>

          {/* 起始版本 */}
          <section className="min-w-0">
            <BaseRevisionPicker
              cwd={cwd}
              base={base}
              disabled={working}
              onSelect={revision => {
                setBase(revision);
                if (!canFetchRevision(revision)) setFetchLatest(false);
              }}
            />
          </section>

          {/* 选项 */}
          <section className="grid gap-1">
            <OptionRow
              checked={includeChanges}
              disabled={working}
              onToggle={setIncludeChanges}
              title="复制当前目录的未提交改动"
              description="已修改文件和未被 Git 忽略的新文件会复制为未暂存改动。"
            />
            <OptionRow
              checked={fetchLatest}
              disabled={working || !fetchAllowed}
              onToggle={setFetchLatest}
              title="使用起始分支的最新远端提交"
              description="适用于本地分支或远端跟踪分支；标签和提交 SHA 不可用。"
            />
          </section>

          {error ? (
            <p role="alert" className="rounded-lg border border-negative/40 bg-negative/10 px-3 py-2 text-xs whitespace-pre-wrap break-words text-negative">{error}</p>
          ) : null}

          {/* 已有工作树 */}
          {trees.length ? (
            <section className="min-w-0 border-t border-line pt-4">
              <SectionHeading title="已有工作树" count={trees.length} hint="点击打开 · 支持合回、归档与彻底删除" />
              <ul className="mt-3 grid gap-2">
                {trees.map(tree => (
                  <WorktreeRow
                    key={tree.id}
                    tree={tree}
                    disabled={working}
                    mergeMenuOpen={mergeOpenId === tree.id}
                    onToggleMerge={() => setMergeOpenId(mergeOpenId === tree.id ? null : tree.id)}
                    onOpen={() => void start(tree)}
                    onMerge={strategy => void mergeTree(tree, strategy)}
                    onPurge={() => void purgeTree(tree)}
                    onBusyChange={busy => setPending(busy ? `remove:${tree.id}` : "")}
                    refresh={() => void refreshProjectState(tree.project)}
                  />
                ))}
              </ul>
            </section>
          ) : null}
          {inventory.error ? <p role="alert" className="text-xs whitespace-pre-wrap break-words text-negative">{String(inventory.error)}</p> : null}
          {inventory.isPending ? <p role="status" className="text-2xs text-ink-3">正在读取已有工作树…</p> : null}
        </div>

        {/* 页脚：固定在卡片底部 */}
        <div className="sticky bottom-0 mt-auto flex items-center justify-end gap-2 border-t border-line bg-background-base/95 px-5 py-3 backdrop-blur-md">
          <Button variant="ghost" disabled={working} onClick={onClose}>取消</Button>
          <Button type="submit" variant="default" disabled={working}>
            {pending === "create" ? "正在创建…" : "新建独立会话"}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
