import { useCallback, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type MouseEvent as ReactMouseEvent } from "react";
import { useShallow } from "zustand/react/shallow";
import { useWorkspace } from "../../../lib/store";
import { useTitleTabDrop } from "../paneDrop";
import { Archive, Globe, Loader, PanelLeft, PanelRightToggle, Plus, Settings, Terminal, X } from "../../../shared/ui/icons";
import { IS_MAC, MOD, TitleIconButton } from "../chrome";
import { useWorkspaceTabs } from "../use-workspace-tabs";
import { HOME_WORKSPACE_ID, projectWorkspaceTabs, sessionBrowserTabs, useShell, type WorkspaceTab } from "../shellStore";
import { currentShortcut, shortcutLabel } from "../../../lib/keybindings";
import { useWorkspaceDiff } from "./useWorkspaceDiff";
import { compactTitle, sessionTitle } from "../../../lib/session-visual";
import { archiveSession, useArchivedSessionPaths } from "../../../lib/session-archive";
import { sessionPathKey } from "../../../hooks/use-project-sessions";
import { useRailSessions, type RailSession } from "../sessions/use-rail-sessions";
import { toast } from "../../../shared/ui/toast";
import { owningProject } from "../../../lib/worktree-projects";
import { connectionSnapshot, firstUserTitle, report, subscribeSnapshot } from "../../../lib/rpc";
import type { Snapshot } from "../../../lib/rpc";
import { MenuItem, MenuSeparator, PointMenu } from "../../../shared/ui/controls";

/** Tab label: the project's folder name, like Orbit's workspace tabs. */
function workspaceLabel(cwd: string, homeDir: string) {
  if (!cwd) return "工作区";
  if (homeDir && cwd === homeDir) return "主目录";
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
  onDismiss,
  onContextMenu,
  dropHint,
}: {
  tab: TitleTab;
  active: boolean;
  onOpen: () => void;
  onDismiss: () => void;
  onContextMenu: (event: ReactMouseEvent<HTMLElement>) => void;
  /** 面板正被拖到这个标签页的前/后（monocode 的插入提示）。 */
  dropHint?: "before" | "after";
}) {
  const homeDir = useWorkspace((state) => state.homeDir);
  const { label, loading, working } = useTabPresentation(tab, homeDir);
  const actionLabel = tab.sessionPath ? "归档聊天" : "关闭工作区";
  const ActionIcon = tab.sessionPath ? Archive : X;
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
        title={actionLabel}
        aria-label={actionLabel}
        onPointerDown={(event) => event.stopPropagation()}
        onClick={(event) => {
          event.stopPropagation();
          onDismiss();
        }}
        className={`absolute right-1.5 top-1/2 grid size-5 -translate-y-1/2 place-items-center rounded-keycap text-ink-3 hover:bg-fill-strong hover:text-ink-1 ${
          active ? "opacity-100" : "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100"
        }`}
      >
        <ActionIcon className="size-3" strokeWidth={1.75} />
      </button>
    </div>
  );
}

/** Window actions and the selected project's conversation tabs. */
export function TitleBar({ railsHidden }: { railsHidden: boolean }) {
  const terminalOpen = useShell((state) => state.terminalOpen);
  const inspectorOpen = useShell((state) => state.inspectorOpen);
  // The working tree has changes; dots the inspector toggle (monocode's
  // `rightPanelDot`, which reads the same number as the Changes panel).
  const changesDot = (useWorkspaceDiff()?.files.length ?? 0) > 0;
  const browserOpen = useShell((state) => state.browserOpen);
  // 浏览器列按会话分：按钮说的是**当前会话**的列。别的会话有页面不算，当前会话没有页面
  // 就没有列可收。收起时当前会话还有页面，就点个点提醒——那不是「没有页面」。
  const browserPages = useShell((state) => sessionBrowserTabs(state.browserTabs, state.activeWorkspaceId).length);
  const browserShown = browserOpen && browserPages > 0;

  const allWorkspaces = useShell((state) => state.workspaces);
  const activeWorkspaceId = useShell((state) => state.activeWorkspaceId);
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
      if (!seen.has(key)) items.push({ id: `session:${key}`, entry, sessionPath: entry.session.path, connectionId: connectionByPath.get(key), cwd: entry.session.cwd });
    }
    return items;
  }, [allWorkspaces, projectCwd, railSessions, liveSessions, archived]);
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
  const openProjectTabs = menuTab ? titleTabs.filter(tab => tab.workspace && tab.workspace.id !== HOME_WORKSPACE_ID
    && sessionPathKey(owningProject(tab.cwd)) === sessionPathKey(owningProject(menuTab.cwd))) : [];

  const dismissTab = (tab: TitleTab) => {
    if (tab.sessionPath) {
      try {
        archiveSession(tab.sessionPath);
        toast.success("聊天已归档");
      } catch (error) {
        report(error);
      }
    } else if (tab.workspace) void tabs.close(tab.workspace.id).catch(report);
  };

  const closeWorkspaceTabs = async (id: string, rightOnly: boolean) => {
    const index = openProjectTabs.findIndex(tab => tab.id === id);
    if (index < 0) return;
    setMenu(null);
    const others = rightOnly ? openProjectTabs.slice(index + 1) : openProjectTabs.filter(tab => tab.id !== id);
    for (const tab of others) await tabs.close(tab.workspace!.id);
    await tabs.show(openProjectTabs[index].workspace!.id);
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
            onDismiss={() => dismissTab(tab)}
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
        <TitleIconButton
          label={
            inspectorOpen
              ? changesDot
                ? "收起检视栏 (⌘⇧E，有未提交变更)"
                : "收起检视栏 (⌘⇧E)"
              : changesDot
                ? "打开文件 / 历史检视栏 (⌘⇧E，有未提交变更)"
                : "打开文件 / 历史检视栏 (⌘⇧E)"
          }
          active={inspectorOpen}
          onClick={() => useShell.getState().setInspectorOpen(!inspectorOpen)}
        >
          <span className="relative grid">
            <PanelRightToggle className="size-3.5" strokeWidth={1.75} />
            {changesDot ? (
              <span aria-hidden className="absolute -top-[2px] -right-[2px] size-1.5 rounded-full bg-accent" />
            ) : null}
          </span>
        </TitleIconButton>
        <TitleIconButton
          label={terminalOpen ? "收起终端 (⌘J)" : "打开终端 (⌘J)"}
          active={terminalOpen}
          onClick={() => useShell.getState().setTerminalOpen(!terminalOpen)}
        >
          <Terminal className="size-3.5" strokeWidth={1.75} />
        </TitleIconButton>
        <TitleIconButton
          label={browserShown ? "收起浏览器" : "打开浏览器"}
          active={browserShown}
          onClick={() => {
            // The browser is its own column (third column), not a pane: a page
            // needs width, and it must outlive the panes it was opened from.
            const shell = useShell.getState();
            // This button toggles the column for the session in front. Collapsing
            // it keeps the pages alive so reopening restores them.
            if (browserShown) {
              shell.setBrowserOpen(false);
              return;
            }
            // Collapsed with this session's pages still in it: bring the column
            // back rather than opening a new, empty tab in front of them.
            if (browserPages > 0) {
              shell.setBrowserOpen(true);
              return;
            }
            shell.openBrowser("");
          }}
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
        <PointMenu x={menu.x} y={menu.y} label="工作区操作" onClose={() => setMenu(null)}>
          <MenuItem onClick={() => { setMenu(null); void tabs.create(menuTab.cwd).catch(report); }}>新建会话</MenuItem>
          <MenuSeparator />
          {menuTab.workspace && menuTab.workspace.id !== HOME_WORKSPACE_ID ? (
            <>
              <MenuItem disabled={openProjectTabs.length < 2} onClick={() => void closeWorkspaceTabs(menuTab.id, false).catch(report)}>关闭其他工作区</MenuItem>
              <MenuItem disabled={openProjectTabs.at(-1) === menuTab} onClick={() => void closeWorkspaceTabs(menuTab.id, true).catch(report)}>关闭右侧工作区</MenuItem>
              {menuTab.sessionPath ? <MenuItem onClick={() => { setMenu(null); void tabs.close(menuTab.workspace!.id).catch(report); }}>关闭工作区</MenuItem> : null}
            </>
          ) : null}
          <MenuItem danger={!menuTab.sessionPath} onClick={() => { setMenu(null); dismissTab(menuTab); }}>{menuTab.sessionPath ? "归档聊天" : "关闭工作区"}</MenuItem>
        </PointMenu>
      ) : null}
    </header>
  );
}
