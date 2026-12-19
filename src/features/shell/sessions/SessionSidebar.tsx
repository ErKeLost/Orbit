import { owningProject, useWorktreeProjects } from "../../../lib/worktree-projects";
import { memo, useCallback, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";
import type { Session } from "../../../lib/protocol";
import { useWorkspace } from "../../../lib/store";
import { useRootScope } from "../../../lib/active-root";
import { normalizeProjectPath, sessionPathKey, useProjects } from "../../../lib/projects";
import { prefetchSession, primeProjection, renameSession, report } from "../../../lib/rpc";
import { mergeProjectSessions, useProjectSessions } from "../../../hooks/use-project-sessions";
import { useGitCurrentBranch } from "../../../lib/git";
import { useDragResize } from "../../../shared/hooks/useDragResize";
import { useLockOverscroll } from "../../../shared/hooks/useLockOverscroll";
import { CircleAlert, GitBranch, ListFilter, MessageSquare, Plus, Search } from "../../../shared/ui/icons";
import { Icon } from "../../../components/Icon";
import { sessionGlyph, sessionRelativeTime, sessionTitle, sessionWorktreeBase } from "../../../lib/session-visual";
import { useLinkedSessionActivity } from "../../inbox/model/linkedSessionActivity";
import { DevModeSlot, IS_MAC, MOD, ResizeHandle, TabVisitNav, TitleIconButton } from "../chrome";
import { useShell, type SidebarTab } from "../shellStore";
import { FileTree } from "../files/FileTree";
import { GitChangesPanel } from "../../source-control/ui/GitChangesPanel";
import { useSessionContextMenu } from "./SessionMenu";
import { useWorkspaceTabs } from "../use-workspace-tabs";
import { SessionRowActions } from "./SessionRowActions";
import { useArchivedSessionPaths } from "../../../lib/session-archive";
import { SessionTitleField } from "./SessionTitleField";
import { TerminalSpinner } from "../TerminalSpinner";

const SIDEBAR_MIN = 220;
const SIDEBAR_MAX = 420;

/** The repo-relative path the changes list matches against `selectedPath`. */
function relativeTo(cwd: string, path: string) {
  const root = cwd.replace(/\/+$/, "");
  return path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path;
}

function WorktreeBranch({ cwd }: { cwd: string }) {
  const branch = useGitCurrentBranch(cwd, false).data;
  return <span className="min-w-0 truncate" title={cwd}>{branch ? `独立工作树 · ${branch}` : "独立工作树"}</span>;
}

const SessionCard = memo(function SessionCard({
  session,
  active,
  working,
  needsInput,
  branch,
  worktree,
  timeLabel,
  linkedUpdate = false,
  onSelect,
  onContextMenu,
  renaming,
  onStartRename,
  onRename,
}: {
  session: Session;
  active: boolean;
  working: boolean;
  needsInput: boolean;
  branch: string | null;
  worktree: boolean;
  timeLabel: string;
  /** The linked Inbox item moved since this conversation's last turn. */
  linkedUpdate?: boolean;
  onSelect: (session: Session) => void;
  onContextMenu: (session: Session, event: ReactMouseEvent) => void;
  /** 这一行是否正在行内编辑标题（双击标题或右键菜单进入）。 */
  renaming: boolean;
  onStartRename: (path: string | null) => void;
  onRename: (session: Session, name: string) => void;
}) {
  const title = sessionTitle(session);
  const base = session.worktreeBase && sessionWorktreeBase(session.worktreeBase);
  const statusClass = needsInput ? "text-warning" : working ? "text-accent" : "text-ink-3";
  return (
    <li className="group relative">
      <div
        title={`${title}\n双击或按 F2 重命名`}
        data-session-card={session.path}
        onClick={() => onSelect(session)}
        onContextMenu={event => onContextMenu(session, event)}
        onPointerEnter={() => prefetchSession(session.path)}
        onPointerDown={(event) => {
          if (event.button === 0 && !active) void primeProjection(session.path);
        }}
        className={`relative flex w-full cursor-default select-none flex-col rounded-md border px-2.5 py-2 text-left ${
          needsInput
            ? "border-dashed border-line-strong bg-fill-strong text-ink-1"
            : active
              ? "border-transparent bg-selection text-ink-1"
              : "border-transparent text-ink-1 hover:bg-fill hover:text-ink-1"
        }`}
      >
        <div className="flex min-w-0 items-center gap-2">
          <div
            role="button"
            tabIndex={0}
            aria-current={active ? "true" : undefined}
            onKeyDown={(event) => {
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                onSelect(session);
              } else if (event.key === "F2") {
                event.preventDefault();
                onStartRename(session.path);
              }
            }}
            className="flex min-w-0 flex-1 items-center gap-2 rounded-sm outline-none focus-visible:ring-1 focus-visible:ring-accent/50"
          >
            <Icon name={sessionGlyph(session.icon)} className="size-3.5 shrink-0 text-ink-2" />
            {renaming ? (
              <SessionTitleField value={title} onCommit={name => onRename(session, name)} onCancel={() => onStartRename(null)} />
            ) : (
              <span
                className="line-clamp-1 min-w-0 flex-1 text-ui font-semibold leading-snug text-ink-1"
                onDoubleClick={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  onStartRename(session.path);
                }}
              >
                {title}
              </span>
            )}
          </div>
          <SessionRowActions path={renaming ? undefined : session.path}>
            <span className={`flex shrink-0 items-center gap-1 whitespace-nowrap text-2xs tabular-nums ${statusClass}`}>
              {linkedUpdate ? (
                <span title="关联的条目在这条会话之后有更新" aria-label="Linked work item updated" className="size-1.5 shrink-0 rounded-full bg-accent" />
              ) : null}
              {needsInput ? (
                <>
                  <CircleAlert className="size-3" strokeWidth={1.75} />
                  <span>需要处理</span>
                </>
              ) : working ? (
                <>
                  <TerminalSpinner className="text-accent" />
                  <span>Working...</span>
                </>
              ) : (
                <span>{timeLabel}</span>
              )}
            </span>
          </SessionRowActions>
        </div>
        <span className="relative mt-1 flex items-center gap-2">
          {session.worktree || base || branch || worktree ? (
            <span className="flex min-w-0 flex-1 items-center gap-1 text-2xs text-ink-3">
              <GitBranch className="size-3 shrink-0" strokeWidth={1.75} />
              {session.worktree ? (
                <span className="min-w-0 truncate" title={base ? `${session.worktree.branch} · ${base.tooltip}` : session.worktree.branch}>
                  {session.worktree.branch}{session.worktree.missing ? " · 已归档" : ""}
                </span>
              ) : base ? <span className="min-w-0 truncate" title={base.tooltip}>独立工作树 · {base.label}</span>
                : worktree ? <WorktreeBranch cwd={session.cwd} /> : <span className="min-w-0 truncate">{branch}</span>}
            </span>
          ) : (
            <span className="min-w-0 flex-1" />
          )}
        </span>
      </div>
    </li>
  );
});

function SessionsList({ cwd, query }: { cwd: string; query: string }) {
  const liveSessions = useWorkspace((state) => state.liveSessions);
  // Rows whose linked Inbox item moved get the same accent dot monocode's sidebar shows.
  const { updates: linkedUpdates } = useLinkedSessionActivity();
  const currentFile = useWorkspace((state) => state.state?.sessionFile);
  const dialogs = useWorkspace((state) => state.dialogs.length);
  const projects = useProjects((state) => state.projects);
  const sessions = useProjectSessions(cwd);
  const archivedPaths = useArchivedSessionPaths();
  const branch = useGitCurrentBranch(cwd, false).data;
  const owners = useWorktreeProjects();
  const merged = useMemo(() => mergeProjectSessions(cwd, sessions.data ?? [], liveSessions, archivedPaths, owners), [cwd, sessions.data, liveSessions, archivedPaths, owners]);
  const cwdNorm = normalizeProjectPath(cwd);
  const projectName = projects.find((project) => normalizeProjectPath(project.path) === cwdNorm)?.name ?? cwd.split(/[\\/]/).filter(Boolean).at(-1) ?? "";
  const branchLabel = branch ? `${projectName}/${branch}` : projectName;
  const visible = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return needle ? merged.sessions.filter((session) => sessionTitle(session).toLowerCase().includes(needle)) : merged.sessions;
  }, [merged.sessions, query]);

  const tabs = useWorkspaceTabs();
  const openSession = useCallback((session: Session) => void tabs.openSession(session).catch(report), [tabs]);
  const running = useMemo(() => new Set(liveSessions.filter(item => item.running).map(item => sessionPathKey(item.path))), [liveSessions]);
  const listedKeys = useMemo(() => new Set([...merged.listedPaths].map(sessionPathKey)), [merged.listedPaths]);
  const currentKey = currentFile ? sessionPathKey(currentFile) : "";

  // 行内改标题：同一时刻只允许一行在编辑，切走就当作取消。
  const [renamingPath, setRenamingPath] = useState<string | null>(null);
  const commitRename = useCallback((session: Session, name: string) => {
    setRenamingPath(null);
    if (name.trim() === sessionTitle(session)) return;
    void renameSession(session.path, name, useWorkspace.getState().liveSessions.find((item) => sessionPathKey(item.path) === sessionPathKey(session.path))?.connectionId).catch(report);
  }, []);

  const { openMenu, menuNode } = useSessionContextMenu({
    onOpen: openSession,
    onRename: (session) => setRenamingPath(session.path),
    canDelete: (session) => listedKeys.has(sessionPathKey(session.path)),
  });

  if (sessions.isPending && !merged.sessions.length) return null;
  if (sessions.isError && !merged.sessions.length) return <p className="px-3 py-2 text-xs text-ink-3">无法读取会话</p>;
  if (!visible.length) {
    return query.trim() ? (
      <p className="px-3 py-2 text-xs text-ink-3">没有匹配的会话</p>
    ) : (
      <div className="flex flex-col items-center gap-2 px-6 py-12 text-center">
        <MessageSquare className="size-5 text-ink-3" strokeWidth={1.5} />
        <p className="text-xs text-ink-3">还没有会话</p>
      </div>
    );
  }
  return (
    <>
      <ul data-session-list className="flex flex-col gap-0.5 p-1.5 pb-10">
        {visible.map((session) => {
          const sKey = sessionPathKey(session.path);
          const active = Boolean(currentKey && sKey === currentKey);
          return (
            <SessionCard
              key={session.path}
              session={session}
              active={active}
              working={running.has(sKey)}
              needsInput={active && dialogs > 0}
              branch={branchLabel}
              worktree={Boolean(session.worktree) || normalizeProjectPath(owningProject(session.cwd, owners)) !== normalizeProjectPath(session.cwd)}
              timeLabel={sessionRelativeTime(session.modified)}
              linkedUpdate={linkedUpdates.has(session.path)}
              onSelect={openSession}
              onContextMenu={openMenu}
              renaming={renamingPath === session.path}
              onStartRename={setRenamingPath}
              onRename={commitRename}
            />
          );
        })}
      </ul>
      {menuNode}
    </>
  );
}

function SessionResults({ project, visible }: { project: string; visible: boolean }) {
  const [query, setQuery] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);
  const lockOverscroll = useLockOverscroll<HTMLDivElement>();
  return (
    <>
      {visible && project ? (
        <div className="flex h-9 shrink-0 items-center gap-1 border-b border-stroke px-2">
          <div className="relative flex h-7 min-w-0 flex-1 items-center">
            <Search className="pointer-events-none absolute left-2 size-3 shrink-0 opacity-50" />
            <input
              ref={searchRef}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="搜索会话…"
              aria-label="搜索会话"
              className="h-full w-full min-w-0 rounded-md bg-transparent py-0 pl-7 pr-2 text-xs text-ink-1 outline-none placeholder:text-ink-3"
            />
          </div>
          <button
            type="button"
            title="筛选会话"
            aria-label="筛选会话"
            onClick={() => searchRef.current?.focus()}
            className="relative grid size-6 place-items-center rounded-md text-ink-3 hover:bg-fill-strong hover:text-ink-1"
          >
            <ListFilter className="size-3" strokeWidth={1.75} />
          </button>
        </div>
      ) : null}
      <div ref={lockOverscroll} className={`sidebar-scroll sidebar-session-scroll min-h-0 flex-1 overflow-y-auto overscroll-none ${visible ? "" : "hidden"}`}>
        {project ? <SessionsList cwd={project} query={query} /> : <p className="px-3 py-2 text-xs text-ink-3">没有项目文件夹</p>}
      </div>
    </>
  );
}

function WorkspaceTabs({ tab, onPick }: { tab: SidebarTab; onPick: (tab: SidebarTab) => void }) {
  const items: { id: SidebarTab; label: string }[] = [
    { id: "sessions", label: "会话" },
    { id: "files", label: "文件" },
    { id: "changes", label: "变更" },
  ];
  return (
    <div role="tablist" aria-label="Workspace" className="flex h-9 shrink-0 items-center gap-px border-b border-stroke px-2">
      {items.map((item) => {
        const active = tab === item.id;
        return (
          <div key={item.id} className="workspace-tab relative flex min-w-0 flex-1 items-stretch">
            <button
              type="button"
              role="tab"
              aria-selected={active}
              data-tauri-drag-region="false"
              onClick={() => onPick(item.id)}
              className={`flex h-6 min-w-0 flex-1 items-center justify-center self-center rounded-md px-2 text-xs leading-none ${
                active ? "bg-selection text-ink-1" : "text-ink-3"
              }`}
            >
              <span className="block truncate leading-label">{item.label}</span>
            </button>
          </div>
        );
      })}
    </div>
  );
}

export function SessionSidebar({ visible, railVisible, onSearch }: { visible: boolean; railVisible: boolean; onSearch: () => void }) {
  const cwd = useWorkspace((state) => state.cwd);
  const online = useWorkspace((state) => state.connection === "online");
  const homeDir = useWorkspace((state) => state.homeDir);
  const workspaceMode = useWorkspace((state) => state.workspaceMode);
  const tab = useShell((state) => state.sidebarTab);
  const setTab = useShell((state) => state.setSidebarTab);
  const openFile = useShell((state) => state.openFile);
  const width = useShell((state) => state.sessionSidebarWidth);
  const setWidth = useShell((state) => state.setSessionSidebarWidth);
  const setProjectRailOpen = useShell((state) => state.setProjectRailOpen);
  const [selected, setSelected] = useState<{ path: string; kind: "staged" | "unstaged" } | null>(null);
  const project = workspaceMode === "project" && cwd && (!homeDir || normalizeProjectPath(cwd) !== normalizeProjectPath(homeDir)) ? cwd : "";
  // 侧栏的文件 / 变更也跟着工作区选中的那颗 root 走，和右栏检视栏保持一致。
  const { active: root } = useRootScope(project);
  const owner = useWorktreeProjects(owners => owningProject(project, owners));
  const resize = useDragResize({ min: SIDEBAR_MIN, max: () => SIDEBAR_MAX, defaultWidth: 272, initial: width, onCommit: setWidth });
  const tabs = useWorkspaceTabs();

  const newSession = () => {
    useWorkspace.getState().set({ panel: "chat" });
    void tabs.create().catch(report);
  };

  return (
    <aside ref={resize.setPaneRef} className={`body-glass relative h-full min-h-0 shrink-0 flex-col border-r border-stroke ${visible ? "flex" : "hidden"}`}>
      {!railVisible ? (
        <div className="flex h-10 shrink-0 select-none items-center border-b border-stroke pr-1.5" data-tauri-drag-region="deep">
          {IS_MAC ? <div className="w-[78px] shrink-0" /> : null}
          <DevModeSlot />
          <TabVisitNav onTogglePanel={() => setProjectRailOpen(true)} />
        </div>
      ) : null}
      <div className="flex h-10 shrink-0 select-none items-center gap-1 border-b border-stroke pl-3 pr-1.5" data-tauri-drag-region="deep">
        <div className="flex min-w-0 flex-1 items-center">
          <span className="min-w-0 truncate text-sm font-medium leading-tight">工作区</span>
        </div>
        <div className="flex shrink-0 items-center gap-0.5" data-tauri-drag-region="false">
          <TitleIconButton label={`搜索 (${MOD}K)`} onClick={onSearch}>
            <Search className="size-3.5" strokeWidth={1.75} />
          </TitleIconButton>
          <TitleIconButton label={`新会话 (${MOD}N)`} disabled={!online} onClick={newSession}>
            <Plus className="size-3.5" strokeWidth={1.75} />
          </TitleIconButton>
        </div>
      </div>
      <WorkspaceTabs tab={tab} onPick={setTab} />

      <div className={`flex min-h-0 flex-1 flex-col overflow-hidden ${tab === "files" ? "" : "hidden"}`}>
        {root ? <FileTree key={root} cwd={root} visible={visible && tab === "files"} /> : <p className="px-3 py-2 text-xs text-ink-3">没有项目文件夹</p>}
      </div>

      <div className={`flex min-h-0 flex-1 flex-col overflow-hidden ${tab === "changes" ? "" : "hidden"}`}>
        {project ? (
          <GitChangesPanel
            cwd={root}
            enabled={visible && tab === "changes" && online}
            selectedPath={selected?.path}
            selectedKind={selected?.kind}
            onOpenFile={(path, kind, pin) => {
              // A plain click opens the diff as its own tab; a double click opens
              // the editable file instead.
              if (pin) openFile(path, { pin: true });
              else {
                setSelected({ path: relativeTo(root, path), kind });
                openFile(path, { pin: true, diff: kind });
              }
            }}
            onOpenAllChanges={(kind) => {
              setSelected(null);
              openFile(`changes:${kind}`, {
                pin: true,
                diff: kind,
                changes: true,
                name: kind === "staged" ? "已暂存的变更" : "未暂存的变更",
              });
            }}
          />
        ) : (
          <p className="px-3 py-2 text-xs text-ink-3">没有项目文件夹</p>
        )}
      </div>

      <SessionResults key={owner} project={owner} visible={tab === "sessions"} />
      <ResizeHandle label="调整侧栏宽度" dragging={resize.dragging} onPointerDown={resize.onPointerDown} onDoubleClick={resize.onDoubleClick} />
    </aside>
  );
}
