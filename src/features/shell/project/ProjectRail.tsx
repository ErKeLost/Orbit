import { owningProject } from "../../../lib/worktree-projects";
import { memo, useCallback, useEffect, useMemo, useState, type MouseEvent as ReactMouseEvent } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { useWorkspace, type Panel } from "../../../lib/store";
import type { Session } from "../../../lib/protocol";
import {
  activeProjects,
  archivedProjects,
  mergeProjects,
  normalizeProjectPath,
  projectExtraRoots,
  projectFromSelection,
  projectRoots,
  sortPinnedFirst,
  useProjects,
  type Project,
} from "../../../lib/projects";
import { desktopRuntime, forgetProject, prefetchSession, primeProjection, renameSession, report, setSessionRoots } from "../../../lib/rpc";
import { useWorkspaceTabs } from "../use-workspace-tabs";
import { useSessionContextMenu } from "../sessions/SessionMenu";
import { SessionRowActions } from "../sessions/SessionRowActions";
import { useRailSessions, type RailSession } from "../sessions/use-rail-sessions";
import { SessionTitleField } from "../sessions/SessionTitleField";
import { runRemoteHostOperation } from "../../../lib/remote-runtime";
import { sessionPathKey } from "../../../hooks/use-project-sessions";
import { groupSessionsByDay, useSessionDay } from "../sessions/session-day";
import { sessionGlyph, sessionRelativeTime, sessionTitle, sessionWorktreeBase } from "../../../lib/session-visual";
import { pathFolderName } from "../../../lib/projects";
import { Icon } from "../../../components/Icon";
import { ProjectDirectoryPicker } from "./ProjectDirectoryPicker";
import { installDesktopUpdate, requestUpdateRestart, useDesktopUpdate } from "../../../lib/desktop-update";
import { useDragResize } from "../../../shared/hooks/useDragResize";
import { useLockOverscroll } from "../../../shared/hooks/useLockOverscroll";
import { toast } from "../../../shared/ui/toast";
import { useInboxUnseenCount } from "../../inbox/model/inboxSeen";
import { useDingtalkWaiting } from "../../dingtalk/useDingtalkWaiting";
import { DingTalkMark } from "../../../shared/ui/DingTalkMark";
import { useLinkedSessionActivity } from "../../inbox/model/linkedSessionActivity";
import {
  Archive,
  ChartBreakoutSquare,
  ChevronDown,
  Inbox as InboxIcon,
  ArrowDownCircle,
  Loader,
  Plus,
  RefreshCw,
  Search,
  Settings,
  SmartPhone,
  Sparkles,
  GitBranch,
  Zap,
  type IconComponent,
} from "../../../shared/ui/icons";
import { currentShortcut, shortcutLabel } from "../../../lib/keybindings";
import { DevModeSlot, IS_MAC, MOD, ResizeHandle, TabVisitNav, TitleIconButton } from "../chrome";
import { TerminalSpinner } from "../TerminalSpinner";
import { SessionWorktreesDialog } from "../../chat/SessionWorktreesDialog";
import { ProjectContextMenu } from "./ProjectContextMenu";
import { SectionHeader } from "./SectionHeader";
import { ProjectsSection } from "./ProjectsSection";
import { isHomeWorkspace, useShell } from "../shellStore";
import { ProjectEditorDialog } from "./ProjectEditorDialog";
import { ConfirmDialog } from "../ConfirmDialog";
import { SettingsNav } from "../../settings/SettingsNav";

const RAIL_MIN = 200;
const RAIL_MAX = 360;

type RailActionProps = {
  label: string;
  icon: IconComponent;
  onClick?: () => void;
  active?: boolean;
  shortcut?: string;
  ariaLabel?: string;
  /** A dot for "there is something new in here" (the inbox). */
  badge?: boolean;
  /** 品牌图标（钉钉）：按它自己的颜色画，不跟着线条图标的透明度走。 */
  brand?: boolean;
};

/** Orbit `RailAction`. */
export function RailAction({ label, icon: Icon, onClick, active = false, shortcut, ariaLabel, badge = false, brand = false }: RailActionProps) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={!onClick}
      aria-label={ariaLabel ?? label}
      className={`rail-row relative flex h-8 w-full items-center gap-2 rounded-control border px-2 text-left transition-[background-color,border-color,color] duration-150 ${
        active
          ? "border-active-line bg-active font-medium text-ink-1"
          : "border-transparent text-ink-2 hover:bg-hover hover:text-ink-1"
      } disabled:cursor-default disabled:opacity-40`}
    >
      {brand ? <Icon className="size-4 shrink-0" /> : <Icon className={`size-4 shrink-0 transition-colors duration-150 ${active ? "text-ink-1" : "text-ink-3"}`} strokeWidth={1.75} />}
      <span className="min-w-0 flex-1 truncate text-ui leading-tight">{label}</span>
      {badge ? <span aria-hidden title="有新内容" className="size-1.5 shrink-0 rounded-full bg-accent" /> : null}
      {shortcut ? (
        <span aria-hidden className="rail-shortcut shrink-0 rounded-keycap bg-keycap px-1.5 py-0.5 text-[11px] font-medium leading-none text-ink-3">
          {shortcut}
        </span>
      ) : null}
    </button>
  );
}

/** 侧栏顶部的主操作：轻抬升纸面卡片按钮，安静清晰不抢画布焦点。 */
function RailNewSession({
  disabled,
  shortcut,
  onClick,
}: {
  disabled?: boolean;
  shortcut: string;
  onClick: () => void;
}) {
  const label = shortcut ? `新会话 (${shortcut})` : "新会话";
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={label}
      aria-label={label}
      className="rail-new-session rail-row relative mb-1.5 flex h-9 w-full items-center gap-2 rounded-lg border border-line bg-surface-card px-2.5 text-left text-ink-1 shadow-card transition-[background-color,border-color,box-shadow,transform] duration-150 hover:border-hover-line hover:shadow-card-hover active:translate-y-[0.5px] disabled:cursor-default disabled:opacity-40 disabled:active:translate-y-0"
    >
      <Plus className="size-4 shrink-0 text-ink-2" strokeWidth={1.85} />
      <span className="min-w-0 flex-1 truncate text-ui font-medium leading-tight">新会话</span>
      {shortcut ? (
        <span aria-hidden className="rail-shortcut shrink-0 rounded-keycap bg-keycap px-1.5 py-0.5 text-[11px] font-medium leading-none text-ink-3">
          {shortcut}
        </span>
      ) : null}
    </button>
  );
}

/**
 * 侧栏底部的更新入口，跟着更新阶段换文案：后台下载中显示进度，下载好变成
 * 「点击重启以更新」（重启请求交给 `UpdateReadyBanner`，有任务在跑会先确认），
 * 后台下载失败则退回一次性下载安装。
 */
function UpdateFooter() {
  const update = useDesktopUpdate((state) => state.update);
  const phase = useDesktopUpdate((state) => state.phase);
  const version = useDesktopUpdate((state) => state.version);
  const progress = useDesktopUpdate((state) => state.progress);
  if (!update) return null;
  const busy = phase === "downloading" || phase === "installing";
  const percent = progress === null ? null : Math.round(progress * 100);
  const label =
    phase === "ready" ? "点击重启以更新"
    : phase === "installing" ? "正在安装更新…"
    : phase === "downloading" ? (percent === null ? "正在下载更新…" : `正在下载更新 ${percent}%`)
    : phase === "failed" ? `重新下载 ${version}`
    : `更新到 ${version}`;
  const Icon = phase === "ready" ? RefreshCw : busy ? Loader : ArrowDownCircle;
  return (
    <div className="flex flex-col gap-1.5 p-2 pb-0">
      <button
        type="button"
        onClick={() => (phase === "ready" ? requestUpdateRestart() : void installDesktopUpdate())}
        disabled={busy}
        title={phase === "ready" ? `${version} 已下载好` : label}
        className={`flex w-full items-center gap-2 rounded-control px-2 py-2 text-left transition-colors duration-150 ${
          busy ? "bg-fill text-ink-2" : "bg-accent/15 text-ink-1 hover:bg-accent/22"
        } disabled:cursor-default disabled:opacity-70`}
      >
        <span className="grid size-[18px] shrink-0 place-items-center">
          <Icon className={`size-4 text-accent ${busy ? "animate-spin opacity-70" : ""}`} />
        </span>
        <span className="block min-w-0 flex-1 truncate text-xs font-medium leading-tight">{label}</span>
      </button>
    </div>
  );
}

/** 已归档项目：折叠在底部，展开后可逐个恢复（monocode 的 Archive 精简版）。 */
function ArchivedFooter({ projects }: { projects: Project[] }) {
  const { update } = useProjects();
  const [open, setOpen] = useState(false);
  if (projects.length === 0) return null;
  return (
    <div className="shrink-0 px-2 pb-1">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(value => !value)}
        className={`flex h-7 w-full items-center gap-1 rounded-control px-2 text-left transition-colors duration-150 ${open ? "bg-active text-ink-1" : "hover:bg-hover"}`}
      >
        <Archive className="size-3.5 shrink-0 text-ink-3" strokeWidth={1.75} />
        <span className="min-w-0 flex-1 truncate text-xs text-ink-3">已归档</span>
      </button>
      {open ? (
        <div className="mt-0.5 flex flex-col gap-px">
          {projects.map(project => (
            <div key={project.path} className="group flex h-7 items-center gap-1.5 rounded-control px-2 transition-colors duration-150 hover:bg-hover">
              <span className="min-w-0 flex-1 truncate text-xs text-ink-2" title={project.path}>{project.name}</span>
              <button
                type="button"
                title="恢复项目"
                onClick={() => update({ ...project, archivedAt: undefined })}
                className="shrink-0 rounded-keycap px-1.5 py-0.5 text-2xs text-ink-3 transition-colors duration-120 hover:bg-hover-strong hover:text-ink-1"
              >
                恢复
              </button>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/** 加号菜单里那一项：会话落在主目录，不属于任何注册项目。 */
const LOOSE_LABEL = "不在文件夹里工作";

function sameScope(a: string, b: string) {
  return Boolean(a) && Boolean(b) && normalizeProjectPath(a) === normalizeProjectPath(b);
}

/** 项目栏里的会话行：标题和工作树起始版本，右侧是运行状态或相对时间。 */
const RailSessionCard = memo(function RailSessionCard({
  session,
  project,
  projectLabel,
  active,
  running,
  linkedUpdate,
  renaming,
  onSelect,
  onContextMenu,
  onStartRename,
  onRename,
}: {
  session: Session;
  project: string;
  projectLabel: string;
  active: boolean;
  running: boolean;
  linkedUpdate: boolean;
  /** 这一行是否正在行内编辑标题（右键菜单或双击标题进入）。 */
  renaming?: boolean;
  onSelect: (session: Session, project: string) => void;
  onContextMenu: (session: Session, event: ReactMouseEvent) => void;
  onStartRename: (path: string) => void;
  onRename: (session: Session, name: string) => void;
}) {
  const title = sessionTitle(session);
  const base = session.worktreeBase && sessionWorktreeBase(session.worktreeBase);
  return (
    <div
      title={`${title}\n${projectLabel}`}
      data-session-card={session.path}
      onClick={() => onSelect(session, project)}
      onContextMenu={event => onContextMenu(session, event)}
      onPointerEnter={() => prefetchSession(session.path)}
      onPointerDown={(event) => {
        if (event.button === 0 && !active) void primeProjection(session.path);
      }}
      className={`group flex h-8 w-full cursor-default select-none items-center gap-2 rounded-control border px-2 text-left transition-[background-color,border-color,color] duration-150 ${
        active
          ? "border-active-line bg-active font-medium text-ink-1"
          : "border-transparent text-ink-2 hover:bg-hover hover:text-ink-1"
      }`}
    >
      <div
        role="button"
        tabIndex={0}
        aria-current={active ? "true" : undefined}
        onKeyDown={event => {
          if ((event.key === "Enter" || event.key === " ") && !renaming) {
            event.preventDefault();
            onSelect(session, project);
          } else if (event.key === "F2" && !renaming) {
            event.preventDefault();
            onStartRename(session.path);
          }
        }}
        className="flex h-full min-w-0 flex-1 items-center gap-2 rounded-sm outline-none focus-visible:ring-1 focus-visible:ring-accent/50"
      >
        {/* 图标列定宽：标题的左沿必须是一条线，否则一列扫下去全是毛边。 */}
        <span className="grid w-4 shrink-0 place-items-center">
          <Icon name={sessionGlyph(session.icon)} className={`size-3.5 ${active || running ? "text-ink-1" : "text-ink-3 group-hover:text-ink-2"}`} />
        </span>
        <span className="flex min-w-0 flex-1 items-center gap-1.5">
          {renaming ? (
            <SessionTitleField value={title} onCommit={name => onRename(session, name)} onCancel={() => onStartRename("")} className="text-ui" />
          ) : (
            <>
              <span
                className={`min-w-0 truncate text-ui leading-tight ${active || running ? "font-medium text-ink-1" : ""}`}
                onDoubleClick={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  onStartRename(session.path);
                }}
              >
                {title}
              </span>
              {session.worktree || base ? (
                <span
                  title={session.worktree ? (base ? `${session.worktree.branch} · ${base.tooltip}${session.worktree.missing ? "（已归档）" : ""}` : session.worktree.branch) : base?.tooltip}
                  className={`flex max-w-[44%] shrink-0 items-center gap-1 rounded-keycap bg-keycap px-1.5 py-0.5 font-mono text-2xs leading-none ${session.worktree?.missing ? "text-ink-3/70 line-through" : "text-ink-3"}`}
                >
                  <GitBranch aria-hidden="true" className="size-3 shrink-0" strokeWidth={1.75} />
                  <span className="min-w-0 truncate">{session.worktree?.branch ?? base?.label}</span>
                </span>
              ) : null}
            </>
          )}
        </span>
      </div>
      <SessionRowActions path={renaming ? undefined : session.path}>
        <span className="flex items-center justify-end gap-1 whitespace-nowrap text-2xs leading-none tabular-nums text-ink-3">
          {linkedUpdate ? <span aria-label="关联条目有新动态" title="关联条目有新动态" className="size-1.5 shrink-0 rounded-full bg-accent" /> : null}
          {running ? (
            <TerminalSpinner className="text-accent" />
          ) : (
            sessionRelativeTime(session.modified)
          )}
        </span>
      </SessionRowActions>
    </div>
  );
});

export const NAV: { id: Panel; label: string; icon: IconComponent; brand?: boolean }[] = [
  { id: "inbox", label: "收件箱", icon: InboxIcon },
  { id: "automations", label: "自动化", icon: Zap },
  { id: "artifacts", label: "产物", icon: ChartBreakoutSquare },
  // 笔记、语音入口暂从侧栏隐藏（面板与快捷键保留）。
  // { id: "notes", label: "笔记", icon: File },
  // { id: "voice", label: "语音", icon: Voice },
  // 独立桌面操控模块：不走项目 Pi 会话，开启后收起主窗口，由原生透明悬浮的 Orbit Logo 伴随操控电脑。
  { id: "desktop-companion", label: "桌面操控", icon: Sparkles },
  // 钉钉桥接：群里 @ 你 → 在群绑定的项目里起草回复 → 这里确认。
  { id: "dingtalk", label: "钉钉", icon: DingTalkMark, brand: true },
  // 抖音入口暂时从项目栏隐藏。
  // { id: "douyin", label: "抖音", icon: DouyinMark, brand: true },
  // 「技能与命令」和「常用工具」从侧栏撤下；面板保留，仍可从设置里进。
  { id: "mobile-access", label: "移动端", icon: SmartPhone },
];

export const ProjectRail = memo(function ProjectRail({ visible, onSearch }: { visible: boolean; onSearch: () => void }) {
  const panel = useWorkspace((state) => state.panel);
  const { cwd, owners, projectCwd, homeDir, liveSessions, sessionRoots, railSessions, listedPaths, openSession } = useRailSessions();
  const workspaceMode = useWorkspace((state) => state.workspaceMode);
  const currentSessionFile = useWorkspace((state) => state.state?.sessionFile);
  const { projects, update, remove, reorder } = useProjects();
  const width = useShell((state) => state.projectRailWidth);
  const setWidth = useShell((state) => state.setProjectRailWidth);
  const setProjectRailOpen = useShell((state) => state.setProjectRailOpen);
  const [busyProject, setBusyProject] = useState("");
  // 项目栏的会话行同样支持行内改名；和会话侧栏一样，同一时刻只允许一行在编辑。
  const [renamingPath, setRenamingPath] = useState("");
  const tabs = useWorkspaceTabs();
  const [picker, setPicker] = useState(false);
  // 会话区块的展开状态：和其它 shell 偏好一样存 localStorage，重启后保持。
  const [sessionsOpen, setSessionsOpen] = useState(() => {
    try { return localStorage.getItem("orbit.shell.railSessions") !== "false"; } catch { return true; }
  });
  useEffect(() => {
    const openList = () => {
      try { localStorage.setItem("orbit.shell.railSessions", "true"); } catch { /* storage unavailable */ }
      setSessionsOpen(true);
    };
    window.addEventListener("orbit-voice-session", openList);
    return () => window.removeEventListener("orbit-voice-session", openList);
  }, []);
  const runtimeTarget = useWorkspace((state) => state.runtimeTarget);
  const inboxUnseen = useInboxUnseenCount();
  const dingtalkWaiting = useDingtalkWaiting();
  const { updates: linkedUpdates } = useLinkedSessionActivity();
  const [menu, setMenu] = useState<{ project: Project; x: number; y: number } | null>(null);
  const [worktreeProject, setWorktreeProject] = useState<Project | null>(null);
  const [editing, setEditing] = useState<Project | null>(null);
  const [removing, setRemoving] = useState<Project | null>(null);
  const lockOverscroll = useLockOverscroll<HTMLDivElement>();
  const settingsOpen = panel === "settings";
  const resize = useDragResize({
    min: RAIL_MIN,
    max: () => RAIL_MAX,
    defaultWidth: 240,
    initial: width,
    onCommit: setWidth,
  });

  const visibleProjects = useMemo(
    () =>
      sortPinnedFirst(
        activeProjects(mergeProjects(projects, projectCwd && workspaceMode === "project" ? [projectCwd] : [])),
      ),
    [projectCwd, projects, workspaceMode],
  );
  const hidden = useMemo(() => archivedProjects(projects), [projects]);
  /** 正在跑会话的项目：项目行尾带一颗转圈，切走之前就知道它还活着。 */
  const runningPaths = useMemo(
    () => liveSessions.filter((session) => session.running).map((session) => owningProject(session.cwd, owners)),
    [liveSessions, owners],
  );
  const { openMenu: openSessionMenu, menuNode: sessionMenuNode } = useSessionContextMenu({
    onOpen: openSession,
    onRename: session => setRenamingPath(session.path),
    canDelete: session => listedPaths.has(sessionPathKey(session.path)),
  });
  // 行上的 path 来自 Rust 的列表，`running` / `active` 对照的是 Pi 写的 `state.sessionFile`，
  // 两边分隔符可能不同，查找统一走比较键。
  const runningSessions = useMemo(() => new Set(liveSessions.filter(session => session.running).map(session => sessionPathKey(session.path))), [liveSessions]);
  const activeSessionKey = currentSessionFile ? sessionPathKey(currentSessionFile) : "";

  /**
   * 当前就在主目录时，无目录会话就是这一列，不再单独顶上一块。
   * 切到项目后，它们整块留在项目会话上面，不跟着日期分组混进去。
   */
  const looseSessions = useMemo(
    () => (homeDir ? railSessions.filter((entry) => sameScope(entry.project, homeDir)) : []),
    [homeDir, railSessions],
  );
  // 主目录会话只在上面「无项目对话」那一段里出现，不再混进项目会话的日期分组；
  // 切到项目里也不会整块消失（以前它们挂在「会话」顶上，一换项目就找不到了）。
  const projectSessions = useMemo(
    () => railSessions.filter((entry) => !homeDir || !sameScope(entry.project, homeDir)),
    [homeDir, railSessions],
  );
  /**
   * 项目会话按最近活动分组。29 条排成一列、每条都一样重，读起来就是一堵墙；
   * 分成四段之后，每一段自己就有了边界，找东西靠位置而不是靠逐行读。
   */
  const today = useSessionDay();
  const sessionAgeSections = useMemo(() => groupSessionsByDay(projectSessions, today), [projectSessions, today]);

  /** 会话所属范围的展示名。无目录会话不是注册项目。路径比较统一走比较键：cwd 里的分隔符可能和注册的不一致。 */
  const projectLabels = useMemo(() => new Map(sessionRoots.map(path => [
    path,
    sameScope(path, homeDir)
      ? LOOSE_LABEL
      : visibleProjects.find(project => sameScope(project.path, path))?.name ?? pathFolderName(path),
  ])), [sessionRoots, visibleProjects, homeDir]);

  const commitRailRename = useCallback((session: Session, name: string) => {
    setRenamingPath("");
    if (name.trim() === sessionTitle(session)) return;
    void renameSession(session.path, name).catch(report);
  }, []);

  const renderSession = ({ session, project }: RailSession) => (
    <RailSessionCard
      key={sessionPathKey(session.path)}
      session={session}
      project={project}
      projectLabel={projectLabels.get(project) ?? project}
      active={Boolean(activeSessionKey) && sessionPathKey(session.path) === activeSessionKey}
      running={runningSessions.has(sessionPathKey(session.path))}
      linkedUpdate={linkedUpdates.has(session.path)}
      renaming={renamingPath === session.path}
      onSelect={openSession}
      onContextMenu={openSessionMenu}
      onStartRename={setRenamingPath}
      onRename={commitRailRename}
    />
  );

  async function chooseHome() {
    if (!homeDir) {
      report("还没有找到主目录");
      return;
    }
    useWorkspace.getState().set({ panel: "chat" });
    setBusyProject(homeDir);
    try {
      await tabs.openScope(homeDir, "home");
    } catch (error) {
      report(error);
    } finally {
      setBusyProject("");
    }
  }

  async function chooseProject(path: string) {
    useWorkspace.getState().set({ panel: "chat" });
    setBusyProject(path);
    try {
      // 优先带出这个项目上次的会话（header 上的会话是挂项目的），没有才开新会话首页。
      await tabs.selectProject(path, "project");
    } catch (error) {
      report(error);
    } finally {
      setBusyProject("");
    }
  }

  async function addProjects() {
    if (!desktopRuntime()) {
      report("请在电脑端选择文件夹");
      return;
    }
    // 一次可以勾多个目录：第一个是项目主目录，其余作为**同一个**项目的附加 root，
    // 不是多个项目。项目里已有的 roots 会被并进来（去重、主目录永远第一位）。
    const selected = await open({ directory: true, multiple: true, title: "打开项目（可多选，第一个为主目录）", defaultPath: cwd || undefined });
    if (!selected) return;
    const picked = (Array.isArray(selected) ? selected : [selected]).map((path) => normalizeProjectPath(path));
    // 第一个是主目录，其余并成同一个项目的附加 root；`update` 是 upsert，所以
    // 已经注册过的目录不会变成第二条项目。
    const project = projectFromSelection(projects, picked);
    if (!project) return;
    update(project);
    if (projectRoots(project).length > 1) toast.success(`已打开 ${project.name}`, { description: `${projectRoots(project).length} 个目录` });
    await chooseProject(project.path);
  }

  async function removeSelected() {
    if (!removing) return;
    const target = removing;
    const fallback = projects.find((project) => project.path !== target.path);
    setBusyProject(target.path);
    try {
      // On a phone the registry lives on the desktop, so the removal has to go
      // there; the local store is a mirror and will be replaced by the desktop's
      // next publication anyway.
      if (runtimeTarget === "mobile") {
        await runRemoteHostOperation({ name: "project.forget", path: target.path });
        setRemoving(null);
        toast.success("已在电脑上移除项目", { description: "磁盘文件不会被删除" });
        return;
      }
      await forgetProject(target.path);
      // Close any shell workspaces belonging to this project (including managed worktrees).
      const shellState = useShell.getState();
      const targetKey = normalizeProjectPath(target.path);
      const staleIds = shellState.workspaces
        .filter((w) => !isHomeWorkspace(w) && normalizeProjectPath(owningProject(w.cwd)) === targetKey)
        .map((w) => w.id);
      if (staleIds.length) shellState.closeWorkspaces(staleIds);
      remove(target.path);
      setRemoving(null);
      if (normalizeProjectPath(target.path) === normalizeProjectPath(projectCwd)) {
        // 落回另一个项目也走标签页系统：`connect()` 会直接改全局投影，正在显示的（已移除项目的）
        // 标签页就被改到别的范围里，下次 show 会拿它的连接 id 去那个目录重起进程。
        if (fallback) await tabs.selectProject(fallback.path, "project");
        else if (homeDir) await tabs.openScope(homeDir, "home");
      }
      toast.success("已移除项目", { description: "磁盘文件不会被删除" });
    } catch (error) {
      report(error);
    } finally {
      setBusyProject("");
    }
  }

  const visibleNav = NAV.filter((item) => !(runtimeTarget === "mobile" && (item.id === "mobile-access" || item.id === "desktop-companion")));

  return (
    <nav
      ref={resize.setPaneRef}
      aria-label="项目"
      className={`sidebar-glass relative shrink-0 flex-col ${visible ? "flex" : "hidden"}`}
    >
      <div className="flex h-10 shrink-0 select-none items-center pr-2" data-tauri-drag-region="deep">
        {IS_MAC ? <div className="w-[78px] shrink-0" /> : null}
        <DevModeSlot />
        <TabVisitNav onTogglePanel={settingsOpen ? undefined : () => setProjectRailOpen(false)} panelActive />
        {!settingsOpen ? (
          <TitleIconButton label={`搜索 (${MOD}K)`} active={panel === "search"} onClick={onSearch}>
            <Search className="size-3.5" strokeWidth={1.75} />
          </TitleIconButton>
        ) : null}
      </div>

      {settingsOpen ? (
        <SettingsNav />
      ) : (
        <>
          <div className="flex shrink-0 flex-col gap-0.5 px-2 pb-2 pt-1">
            {/* 侧栏不再有顶部的项目标题行：项目切换统一走下面的「项目」段。 */}
            <RailNewSession
              disabled={!cwd}
              shortcut={shortcutLabel(currentShortcut("Session: New"))}
              onClick={() => {
                if (!cwd) return;
                useWorkspace.getState().set({ panel: "chat" });
                void tabs.create(projectCwd || cwd).catch(report);
              }}
            />
            {visibleNav.map((item) => (
              <RailAction
                key={item.id}
                label={item.label}
                icon={item.icon}
                brand={item.brand}
                badge={(item.id === "inbox" && inboxUnseen > 0) || (item.id === "dingtalk" && dingtalkWaiting > 0)}
                active={panel === item.id}
                onClick={() => useWorkspace.getState().set({ panel: panel === item.id ? "chat" : item.id })}
              />
            ))}
          </div>

          <div ref={lockOverscroll} className="sidebar-scroll flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-none pb-2">
            {/* 无项目对话：和「项目」并列的一种范围，所以标题也用同一个 SectionHeader
                （同样的字号、同样的上边距）。它本身不是一行可点的东西：加号在主目录开
                新会话，回来的路是点下面列出来的某条会话。 */}
            {homeDir ? (
              <section aria-label="无项目对话" className="mb-2 shrink-0">
                <SectionHeader
                  label="无项目对话"
                  onNewSession={() => {
                    useWorkspace.getState().set({ panel: "chat" });
                    void tabs.create(homeDir).catch(report);
                  }}
                />
                {looseSessions.length ? (
                  <div className="flex flex-col gap-px px-2">
                    {looseSessions.map(renderSession)}
                  </div>
                ) : null}
              </section>
            ) : null}
            {/* 项目段：切项目的唯一入口。 */}
            <ProjectsSection
              projects={visibleProjects}
              currentPath={workspaceMode === "project" ? projectCwd : undefined}
              busyPath={busyProject}
              runningPaths={runningPaths}
              onSelect={(path) => void chooseProject(path)}
              onOpenMenu={(project, x, y) => setMenu({ project, x, y })}
              onReorder={reorder}
              onAdd={
                runtimeTarget === "mobile"
                  ? () => setPicker(true)
                  : desktopRuntime()
                    ? () => void addProjects().catch(report)
                    : undefined
              }
              onHome={homeDir ? () => void chooseHome() : undefined}
            />

            {railSessions.length > 0 ? (
              <div className="mb-2 shrink-0">
                <button
                  type="button"
                  aria-expanded={sessionsOpen}
                  aria-label={sessionsOpen ? "收起会话列表" : "展开会话列表"}
                  onClick={() => {
                    try { localStorage.setItem("orbit.shell.railSessions", String(!sessionsOpen)); } catch { /* storage unavailable */ }
                    setSessionsOpen((value) => !value);
                  }}
                  className="flex h-7 w-full items-center gap-1 px-3 pb-1.5 text-left text-ink-3 transition-colors duration-150 hover:text-ink-2"
                >
                  <ChevronDown
                    className={`size-3 shrink-0 text-ink-3 transition-transform ${sessionsOpen ? "" : "-rotate-90"}`}
                    strokeWidth={1.75}
                  />
                  <span className="min-w-0 flex-1 truncate px-0.5 text-2xs leading-5 text-ink-3">会话</span>
                </button>
                {sessionsOpen ? (
                  <div className="flex flex-col pb-1">
                    {sessionAgeSections.map((group, index) => (
                      <section key={group.id} aria-label={group.label}>
                        {/* 分组标题：11px、40% 灰，只做分隔不做主角。第一个分组紧贴
                            「会话」，那圈 pt-4 在这里只是一道空档，收掉。 */}
                        <h3
                          className={`flex items-center gap-2 px-3 pb-1 text-2xs font-medium text-ink-3 ${
                            index === 0 ? "pt-0.5" : "pt-4"
                          }`}
                        >
                          <span className="min-w-0 truncate">{group.label}</span>
                        </h3>
                        <div className="flex flex-col gap-px px-2">
                          {group.items.map(renderSession)}
                        </div>
                      </section>
                    ))}
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>

          <UpdateFooter />
          <ArchivedFooter projects={hidden} />
          <div className="flex shrink-0 flex-col gap-px p-2">
            <RailAction
              label="设置"
              icon={Settings}
              shortcut={`${MOD},`}
              ariaLabel={`设置 (${MOD},)`}
              onClick={() => useWorkspace.getState().set({ panel: "settings", settingsPage: "general" })}
            />
          </div>
        </>
      )}

      {menu ? (
        <ProjectContextMenu
          project={menu.project}
          x={menu.x}
          y={menu.y}
          onWorktrees={runtimeTarget === "desktop" ? setWorktreeProject : undefined}
          onEdit={setEditing}
          onRemove={setRemoving}
          onClose={() => setMenu(null)}
        />
      ) : null}
      {worktreeProject ? <SessionWorktreesDialog cwd={worktreeProject.path} ownerProject={worktreeProject.path} initialBase="HEAD" onClose={() => setWorktreeProject(null)} /> : null}
      {sessionMenuNode}
      {editing ? (
        <ProjectEditorDialog
          project={editing}
          homeDir={homeDir}
          onClose={() => setEditing(null)}
          onSave={async (project) => {
            update(project);
            // 改的正是当前项目：会话里的附加 root 立刻跟上，不用等下次切换。
            if (workspaceMode === "project" && cwd === project.path) await setSessionRoots(projectExtraRoots(project));
            toast.success("项目已更新", { description: `${projectRoots(project).length} 个目录` });
          }}
        />
      ) : null}
      {removing ? (
        <ConfirmDialog
          title="移除项目"
          confirmLabel="移除"
          danger
          onCancel={() => setRemoving(null)}
          onConfirm={() => void removeSelected()}
        >
          <p className="text-ui font-medium text-ink-1">{removing.name}</p>
          <code className="mt-1 block break-all font-mono text-2xs text-ink-3">{removing.path}</code>
          <p className="mt-3 text-xs leading-relaxed text-ink-2">只会从侧栏移除，不会删除磁盘文件。</p>
        </ConfirmDialog>
      ) : null}
      {picker ? <ProjectDirectoryPicker open onClose={() => setPicker(false)} /> : null}
      <ResizeHandle label="调整项目栏宽度" dragging={resize.dragging} onPointerDown={resize.onPointerDown} onDoubleClick={resize.onDoubleClick} />
    </nav>
  );
});
