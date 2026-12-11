import { memo, useCallback, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type MouseEvent as ReactMouseEvent } from "react";
import { useShallow } from "zustand/react/shallow";
import { normalizeProjectPath } from "../../../lib/projects";
import { useWorkspace } from "../../../lib/store";
import { useTitleTabDrop } from "../paneDrop";
import { ChartBreakoutSquare, Globe, Loader, PanelLeft, PanelRightToggle, Plus, Settings, Terminal, X } from "../../../shared/ui/icons";
import { IS_MAC, MOD, TitleIconButton } from "../chrome";
import { useWorkspaceTabs } from "../use-workspace-tabs";
import { HOME_WORKSPACE_ID, isWorkbenchPanelVisible, projectWorkspaceTabs, sessionBrowserTabs, useShell, type WorkspaceTab } from "../shellStore";
import { currentShortcut, shortcutLabel } from "../../../lib/keybindings";
import { useWorkspaceDiff } from "./useWorkspaceDiff";
import { compactTitle, sessionTitle } from "../../../lib/session-visual";
import { useArchivedSessionPaths } from "../../../lib/session-archive";
import { sessionPathKey } from "../../../hooks/use-project-sessions";
import { useRailSessions, type RailSession } from "../sessions/use-rail-sessions";
import { connectionSnapshot, firstUserTitle, report, subscribeSnapshot } from "../../../lib/rpc";
import type { Snapshot } from "../../../lib/rpc";
import { MenuItem, MenuSeparator, PointMenu } from "../../../shared/ui/controls";
import { Users } from "lucide-react";
import { AgentAvatarStack } from "../../team/ui/AgentFace";
import { useTeamStore } from "../../team/teamStore";
import { useActiveTeamRoom } from "../../team/useActiveTeamRoom";

/** Tab label: the project's folder name, like Orbit's workspace tabs. */
function workspaceLabel(cwd: string, homeDir: string) {
  if (!cwd) return "工作区";
  if (homeDir && normalizeProjectPath(cwd) === normalizeProjectPath(homeDir)) return "主目录";
  return cwd.split(/[\\/]/).filter(Boolean).at(-1) ?? cwd;
}

function sessionName(snapshot: Snapshot | null) {
  const status = snapshot?.statuses["gui-session-name"];
  if (status) {
    try {
      const name: unknown = JSON.parse(status)?.name;
      if (typeof name === "string" && name.trim()) return name;
    } catch { /* An incomplete status may arrive before get_state. */ }
  }
  return snapshot?.state?.sessionName?.trim() || (snapshot && firstUserTitle(snapshot.transcript));
}

type TitleTab = {
  id: string;
  workspace?: WorkspaceTab;
  entry?: RailSession;
  sessionPath?: string;
  connectionId?: string;
  cwd: string;
};

function useTabPresentation(tab: TitleTab, homeDir: string) {
  const connectionId = tab.connectionId ?? "";
  const select = useShallow((snapshot: Snapshot | null) => {
    const name = tab.entry ? sessionTitle(tab.entry.session) : sessionName(snapshot) || tab.workspace?.title?.trim();
    return {
      label: compactTitle(name, workspaceLabel(tab.cwd, homeDir), 40),
      loading: snapshot?.connection === "connecting" && !name,
      working: Boolean(snapshot?.transcript.running || snapshot?.transcript.compacting),
    };
  });
  const read = () => select(connectionSnapshot(connectionId));
  return useSyncExternalStore(
    useCallback((listener: () => void) => subscribeSnapshot(connectionId, listener), [connectionId]),
    read,
    read,
  );
}

function WorkspaceTabItem({
  tab,
  active,
  onOpen,
  onClose,
  onContextMenu,
  dropHint,
}: {
  tab: TitleTab;
  active: boolean;
  onOpen: () => void;
  onClose: () => void;
  onContextMenu: (event: ReactMouseEvent<HTMLElement>) => void;
  /** 面板正被拖到这个标签页的前/后（monocode 的插入提示）。 */
  dropHint?: "before" | "after";
}) {
  const homeDir = useWorkspace((state) => state.homeDir);
  const { label, loading, working } = useTabPresentation(tab, homeDir);
  return (
    <div
      data-title-tab-id={tab.workspace?.id === HOME_WORKSPACE_ID ? undefined : tab.workspace?.id}
      data-title-session-path={tab.sessionPath}
      data-tauri-drag-region="false"
      onContextMenu={(event) => {
        event.preventDefault();
        onContextMenu(event);
      }}
      className="group relative z-10 flex h-8 w-52 min-w-28 shrink items-stretch"
    >
      {dropHint ? (
        <span
          aria-hidden
          data-pane-tab-drop-hint
          className={`pointer-events-none absolute inset-y-1 z-50 w-0.5 rounded-full bg-accent shadow-[0_0_8px_var(--color-accent)] ${dropHint === "before" ? "left-0" : "right-0"}`}
        />
      ) : null}
      <button
        type="button"
        role="tab"
        data-tauri-drag-region="false"
        aria-selected={active}
        title={working ? `${label} · 运行中` : label}
        onClick={onOpen}
        className={`relative flex h-full min-w-0 flex-1 cursor-default items-center gap-1.5 rounded-t-control border-x border-t px-2.5 pr-7 text-left text-ui ${
          active
            ? "border-line bg-surface-canvas text-ink-1"
            : "border-transparent text-ink-3 hover:bg-fill hover:text-ink-2"
        }`}
      >
        {working ? (
          <>
            <Loader className="size-3 shrink-0 animate-spin text-accent" strokeWidth={2} />
            <span className="sr-only">运行中</span>
          </>
        ) : null}
        <span className="min-w-0 flex-1 truncate">{loading ? <span aria-hidden className="block h-3 w-20 animate-pulse rounded bg-fill-strong" /> : label}</span>
      </button>
      <button
        type="button"
        data-no-drag
        data-tauri-drag-region="false"
        title="关闭标签页"
        aria-label="关闭标签页"
        onPointerDown={(event) => event.stopPropagation()}
        onClick={(event) => {
          event.stopPropagation();
          onClose();
        }}
        className={`absolute right-1.5 top-1/2 grid size-5 -translate-y-1/2 place-items-center rounded-keycap text-ink-3 hover:bg-fill-strong hover:text-ink-1 ${
          active ? "opacity-100" : "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100"
        }`}
      >
        <X className="size-3" strokeWidth={1.75} />
      </button>
    </div>
  );
}

/** Window actions and the selected project's conversation tabs.
 * memo：`WorkArea` 为画拖拽落点重渲时，这里只有一个布尔 prop，没变就不重画整条标签栏。 */
export const TitleBar = memo(function TitleBar({ railsHidden }: { railsHidden: boolean }) {
  const terminalOpen = useShell((state) => isWorkbenchPanelVisible(state, "terminal"));
  const inspectorOpen = useShell((state) => isWorkbenchPanelVisible(state, "inspector"));
  const artifactOpen = useShell((state) => isWorkbenchPanelVisible(state, "artifact"));
  // The working tree has changes; dots the inspector toggle (monocode's
  // `rightPanelDot`, which reads the same number as the Changes panel).
  const changesDot = (useWorkspaceDiff()?.files.length ?? 0) > 0;
  // 浏览器面板按会话过滤标签页：收起时当前会话还有页面，就点个点提醒。
  const browserPages = useShell((state) => sessionBrowserTabs(state.browserTabs, state.activeWorkspaceId).length);
  const browserShown = useShell((state) => isWorkbenchPanelVisible(state, "browser"));

  const allWorkspaces = useShell((state) => state.workspaces);
  const closedTitleSessions = useShell((state) => state.closedTitleSessions);
  const activeWorkspaceId = useShell((state) => state.activeWorkspaceId);
  const activeTeamRoom = useActiveTeamRoom();
  const teamMembers = useTeamStore((state) => state.members);
  const { projectCwd, railSessions, liveSessions, openSession } = useRailSessions();
  const archived = useArchivedSessionPaths();
  const focusedPath = useWorkspace(state => state.state?.sessionFile);
  const focusedConnection = useWorkspace(state => state.connectionId);
  const titleTabs = useMemo(() => {
    const byPath = new Map(railSessions.map(entry => [sessionPathKey(entry.session.path), entry]));
    const liveByConnection = new Map(liveSessions.map(session => [session.connectionId, session.path]));
    const connectionByPath = new Map(liveSessions.map(session => [sessionPathKey(session.path), session.connectionId]));
    const projectTabs = new Set(projectWorkspaceTabs(allWorkspaces, projectCwd));
    const items: TitleTab[] = [];
    const seen = new Set<string>();
    for (const workspace of allWorkspaces) {
      const sessionPath = liveByConnection.get(workspace.connectionId) ?? workspace.sessionPath;
      const key = sessionPath ? sessionPathKey(sessionPath) : "";
      const entry = byPath.get(key);
      if ((!entry && !projectTabs.has(workspace)) || archived.has(key) || seen.has(key)) continue;
      if (key) seen.add(key);
      items.push({ id: key ? `session:${key}` : workspace.id, workspace, entry, sessionPath: entry?.session.path ?? sessionPath, connectionId: workspace.connectionId, cwd: workspace.cwd });
    }
    // Saved sessions can be displayed without creating a workspace or starting Pi.
    for (const [key, entry] of byPath) {
      if (!seen.has(key) && !closedTitleSessions.has(key)) items.push({ id: `session:${key}`, entry, sessionPath: entry.session.path, connectionId: connectionByPath.get(key), cwd: entry.session.cwd });
    }
    return items;
  }, [allWorkspaces, projectCwd, railSessions, liveSessions, archived, closedTitleSessions]);
  const activeWorkspace = allWorkspaces.find(workspace => workspace.id === activeWorkspaceId);
  const activeConnection = activeWorkspace?.sessions[activeWorkspace.activePane]?.connectionId || activeWorkspace?.connectionId;
  const activePath = focusedPath && activeConnection === focusedConnection ? sessionPathKey(focusedPath) : "";
  const selectedTab = (activePath && titleTabs.find(tab => tab.sessionPath && sessionPathKey(tab.sessionPath) === activePath))
    || titleTabs.find(tab => tab.workspace?.id === activeWorkspaceId);
  const activePosition = selectedTab ? titleTabs.indexOf(selectedTab) : -1;
  const stripRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const strip = stripRef.current;
    const activeTab = strip?.querySelector('[aria-selected="true"]')?.parentElement;
    if (!strip || !activeTab) return;
    const stripRect = strip.getBoundingClientRect();
    const tabRect = activeTab.getBoundingClientRect();
    if (tabRect.left < stripRect.left) strip.scrollLeft += tabRect.left - stripRect.left;
    else if (tabRect.right > stripRect.right) strip.scrollLeft += tabRect.right - stripRect.right;
  }, [selectedTab?.id, activePosition]);
  const tabs = useWorkspaceTabs();
  const paneToTabDrop = useTitleTabDrop();
  const [menu, setMenu] = useState<{ id: string; x: number; y: number } | null>(null);
  const menuTab = menu && titleTabs.find(tab => tab.id === menu.id);
  // 标题栏里能看到的标签页都算，包括还没起进程、只是保存过的会话。
  const menuIndex = menuTab ? titleTabs.indexOf(menuTab) : -1;

  const closeTab = (tab: TitleTab) => tabs.closeTitleTab(tab.workspace?.id, tab.sessionPath);

  const closeOtherTabs = async (keep: TitleTab, rightOnly: boolean) => {
    const index = titleTabs.indexOf(keep);
    if (index < 0) return;
    setMenu(null);
    const others = rightOnly ? titleTabs.slice(index + 1) : titleTabs.filter(tab => tab !== keep);
    const closingSelected = Boolean(selectedTab && others.includes(selectedTab));
    for (const tab of others) await closeTab(tab);
    if (!closingSelected) return;
    // 当前页被关掉了：切到保留的那一页。
    if (keep.workspace && keep.workspace.id !== HOME_WORKSPACE_ID) await tabs.show(keep.workspace.id);
    else if (keep.entry) openSession(keep.entry.session, keep.entry.project);
  };

  return (
    <header className="tab-strip relative flex h-10 shrink-0 select-none items-end bg-surface-sunken" data-tauri-drag-region="deep" data-window-controls-pad>
      {railsHidden ? (
        <>
          {IS_MAC ? <div className="w-[78px] shrink-0" /> : null}
          <div className="flex shrink-0 items-center self-center px-1.5">
            <TitleIconButton
              label={`切换侧栏 (${MOD}B)`}
              onClick={() => useShell.getState().setProjectRailOpen(true)}
            >
              <PanelLeft className="size-3.5" strokeWidth={1.75} />
            </TitleIconButton>
          </div>
        </>
      ) : null}
      {/* Workspace tabs: Orbit's title strip. Each tab is a whole pane tree
          with its own pi process; dragging a pane's grip onto the strip detaches
          it into a workspace of its own (`onDetachPane`). */}
      <div
        ref={stripRef}
        data-title-tab-strip
        role="tablist"
        aria-label="工作区"
        className="scrollbar-none flex h-full min-w-0 flex-1 items-end gap-0.5 overflow-x-auto overscroll-none pl-1.5 pr-1"
      >
        {titleTabs.map(tab => (
          <WorkspaceTabItem
            key={tab.id}
            tab={tab}
            active={tab === selectedTab}
            onOpen={() => {
              if (tab === selectedTab) return;
              if (tab.entry && (!tab.workspace || tab.workspace.id === HOME_WORKSPACE_ID)) openSession(tab.entry.session, tab.entry.project);
              else if (tab.workspace) void tabs.show(tab.workspace.id).catch(report);
            }}
            onClose={() => void closeTab(tab).catch(report)}
            onContextMenu={(event) => setMenu({ id: tab.id, x: event.clientX, y: event.clientY })}
            dropHint={paneToTabDrop && paneToTabDrop.targetTabId === tab.workspace?.id ? paneToTabDrop.position : undefined}
          />
        ))}
        <button
          type="button"
          data-no-drag
          data-tauri-drag-region="false"
          title={`新建会话 (${shortcutLabel(currentShortcut("Session: New"))})`}
          aria-label="新建会话"
          onClick={() => void tabs.create()}
          className="mb-1 grid size-7 shrink-0 place-items-center rounded-control text-ink-3 hover:bg-fill-strong hover:text-ink-1"
        >
          <Plus className="size-3.5" strokeWidth={1.75} />
        </button>
      </div>
      <div className="flex shrink-0 items-center gap-0.5 self-center px-2" data-tauri-drag-region="false">
        {activeTeamRoom ? (
          <button
            type="button"
            data-no-drag
            data-tauri-drag-region="false"
            title="查看团队成员面板"
            onClick={() => {
              const shell = useShell.getState();
              if (shell.inspectorOpen && shell.inspectorTab === "members") {
                shell.closeWorkbenchPanel("inspector");
              } else {
                shell.openWorkbenchPanel("inspector", { inspectorTab: "members" });
              }
            }}
            className="mr-1 inline-flex h-6.5 items-center gap-1.5 rounded-control border border-line bg-fill-weak px-2 text-xs font-medium text-ink-1 transition-colors hover:border-line-strong hover:bg-fill"
          >
            <AgentAvatarStack
              seeds={activeTeamRoom.participants
                .map((p) => teamMembers.find((m) => m.id === p.memberId)?.avatarSeed)
                .filter((s): s is string => Boolean(s))}
              size={14}
              max={3}
            />
            <span>团队</span>
          </button>
        ) : (
          <button
            type="button"
            data-no-drag
            data-tauri-drag-region="false"
            title="为当前会话开启多成员团队协同模式（当前会话原地担任群主理人）"
            onClick={() =>
              useTeamStore.getState().setInviteModal({
                open: true,
                upgradeWorkspaceId: activeWorkspaceId,
              })
            }
            className="mr-1 inline-flex h-6.5 items-center gap-1 rounded-md px-2 text-xs text-ink-3 transition-colors hover:bg-fill-strong hover:text-ink-1"
          >
            <Users className="size-3.5" strokeWidth={1.75} />
            <span>开启团队</span>
          </button>
        )}
        {artifactOpen ? (
          <TitleIconButton
            label="关闭产物面板"
            active
            onClick={() => useShell.getState().toggleWorkbenchPanel("artifact")}
          >
            <ChartBreakoutSquare className="size-3.5" strokeWidth={1.75} />
          </TitleIconButton>
        ) : null}
        <TitleIconButton
          label={
            inspectorOpen
              ? changesDot
                ? `收起检视栏 (${shortcutLabel(currentShortcut("Panel: Toggle Inspector"))}，有未提交变更)`
                : `收起检视栏 (${shortcutLabel(currentShortcut("Panel: Toggle Inspector"))})`
              : changesDot
                ? `打开文件 / 历史检视栏 (${shortcutLabel(currentShortcut("Panel: Toggle Inspector"))}，有未提交变更)`
                : `打开文件 / 历史检视栏 (${shortcutLabel(currentShortcut("Panel: Toggle Inspector"))})`
          }
          active={inspectorOpen}
          onClick={() => useShell.getState().toggleWorkbenchPanel("inspector")}
        >
          <span className="relative grid">
            <PanelRightToggle className="size-3.5" strokeWidth={1.75} />
            {changesDot ? (
              <span aria-hidden className="absolute -top-[2px] -right-[2px] size-1.5 rounded-full bg-accent" />
            ) : null}
          </span>
        </TitleIconButton>
        <TitleIconButton
          label={
            terminalOpen
              ? `收起终端 (${shortcutLabel(currentShortcut("Terminal: Toggle"))})`
              : `打开终端 (${shortcutLabel(currentShortcut("Terminal: Toggle"))})`
          }
          active={terminalOpen}
          onClick={() => useShell.getState().toggleWorkbenchPanel("terminal")}
        >
          <Terminal className="size-3.5" strokeWidth={1.75} />
        </TitleIconButton>
        <TitleIconButton
          label={browserShown ? "收起浏览器" : "打开浏览器"}
          active={browserShown}
          onClick={() => useShell.getState().toggleWorkbenchPanel("browser")}
        >
          <span className="relative grid">
            <Globe className="size-3.5" strokeWidth={1.75} />
            {!browserShown && browserPages > 0 ? (
              <span aria-hidden className="absolute -top-[2px] -right-[2px] size-1.5 rounded-full bg-accent" />
            ) : null}
          </span>
        </TitleIconButton>
        {railsHidden ? (
          <TitleIconButton
            label={`设置 (${MOD},)`}
            onClick={() => useWorkspace.getState().set({ panel: "settings", settingsPage: "general" })}
          >
            <Settings className="size-3.5" strokeWidth={1.75} />
          </TitleIconButton>
        ) : null}
      </div>
      {menu && menuTab ? (
        <PointMenu x={menu.x} y={menu.y} label="标签页操作" onClose={() => setMenu(null)}>
          <MenuItem onClick={() => { setMenu(null); void tabs.create(menuTab.cwd).catch(report); }}>新建会话</MenuItem>
          <MenuItem
            onClick={() => {
              const wsId = menuTab.workspace?.id ?? activeWorkspaceId;
              setMenu(null);
              useTeamStore.getState().setInviteModal({ open: true, upgradeWorkspaceId: wsId });
            }}
          >
            开启团队模式…
          </MenuItem>
          <MenuSeparator />
          <MenuItem disabled={titleTabs.length < 2} onClick={() => void closeOtherTabs(menuTab, false).catch(report)}>关闭其他标签页</MenuItem>
          <MenuItem disabled={menuIndex >= titleTabs.length - 1} onClick={() => void closeOtherTabs(menuTab, true).catch(report)}>关闭右侧标签页</MenuItem>
          <MenuItem onClick={() => { setMenu(null); void closeTab(menuTab).catch(report); }}>关闭标签页</MenuItem>
        </PointMenu>
      ) : null}
    </header>
  );
});
