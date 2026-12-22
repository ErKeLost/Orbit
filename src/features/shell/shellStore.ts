import { owningProject } from "../../lib/worktree-projects";
import { readLocalState, writeLocalState } from "../../lib/local-state";
import { persistState } from "../../lib/persistent";
import { CAPTION_HEIGHT, captionControls } from "../../lib/platform";
import { create } from "zustand";
import { normalizeProjectPath } from "../../lib/projects";
import {
  firstLeafId,
  leaf,
  leafIds,
  placeNewPane,
  removePane,
  resetSplitRatioVisible,
  setSplitRatio as setSplitRatioLayout,
  setSplitRatioVisible,
  siblingLeafId,
  type LayoutNode,
  type PaneEdge,
} from "./paneLayout";
import {
  activeIndex,
  CHAT_PANE_ID,
  detachFile,
  fileName,
  findFile,
  HOME_WORKSPACE_ID,
  insertTab,
  isBrowserPath,
  isHomeWorkspace,
  isWorkbenchLeafId,
  moveUnifiedLayout,
  newHomeWorkspace,
  newWorkspaceId,
  normalizeFileTabPath,
  parseWorkbenchLayout,
  projectWorkspaceTabs,
  newWorkspaceTab,
  nextEditorPaneId,
  nextSessionPaneId,
  sessionBrowserTabs,
  STAGE_PANE_ID,
  WORKBENCH_LEAF_WEIGHTS,
  WORKBENCH_PANELS,
  workbenchPanelId,
  workbenchPanelKind,
  workspaceForScope,
  type CollapsedRailMode,
  type DockPosition,
  type BrowserPipState,
  type BrowserTabInfo,
  type OpenFile,
  type SidebarTab,
  type SubagentTabInfo,
  type TerminalTabInfo,
  type WorkbenchPanelKind,
  type WorkspaceTab,
} from "./shellModel";

export {
  CHAT_PANE_ID,
  HOME_WORKSPACE_ID,
  isHomeWorkspace,
  isWorkbenchLeafId,
  isWorkbenchPanelId,
  projectWorkspaceTabs,
  browserTabPaths,
  sessionBrowserTabs,
  STAGE_PANE_ID,
  WORKBENCH_LEAF_WEIGHTS,
  WORKBENCH_PANELS,
  workbenchPanelId,
  workbenchPanelKind,
  newHomeWorkspace,
  newWorkspaceTab,
} from "./shellModel";

/** 右侧检视栏的分段：文件树 / 提交历史。 */
export type InspectorTab = "explorer" | "history";

export type {
  BrowserPipState,
  CollapsedRailMode,
  DockPosition,
  OpenFile,
  PaneState,
  SidebarTab,
  SubagentTabInfo,
  TerminalTabInfo,
  WorkbenchPanelId,
  WorkbenchPanelKind,
  WorkspaceTab,
} from "./shellModel";

/**
 * Layout state for the Orbit-style shell. Pi state (connections,
 * transcripts, sessions) stays in `lib/store`; this owns the workspace tabs,
 * each with its own pane tree and its own file tabs.
 *
 * The tree is Orbit's (`features/workspace/model/layout.ts`): leaves are
 * "chat" (a session pane) or editor panes ("editor:1", …). A workspace is
 * Orbit's `WorkspaceTab` minus the tab strip's own persistence concerns:
 * one pi connection, one tree.
 */
const PROJECT_RAIL_KEY = "orbit.shell.projectRail";
const SESSION_SIDEBAR_KEY = "orbit.shell.sessionSidebar";
const SIDEBAR_TAB_KEY = "orbit.shell.sidebarTab";
const PROJECT_RAIL_WIDTH_KEY = "orbit.shell.projectRailWidth";
const SESSION_SIDEBAR_WIDTH_KEY = "orbit.shell.sessionSidebarWidth";
const INSPECTOR_OPEN_KEY = "orbit.shell.inspector";
const INSPECTOR_TAB_KEY = "orbit.shell.inspectorTab";
const INSPECTOR_WIDTH_KEY = "orbit.shell.inspectorWidth";
const ARTIFACT_PREVIEW_WIDTH_KEY = "orbit.shell.artifactPreviewWidth";
const WORKBENCH_LAYOUT_KEY = "orbit.shell.workbenchLayout.v1";
export const ARTIFACT_PREVIEW_DEFAULT_WIDTH = 460;
const CLOSED_TITLE_SESSIONS_KEY = "orbit.closedTitleSessions.v1";
const CLOSED_TITLE_SESSIONS_LIMIT = 2000;

/** 用户在标题栏主动关掉的会话；从本地和原生存储里读回来，重开后不再整排冒出来。 */
function readClosedTitleSessions(): Set<string> {
  const raw = readLocalState(CLOSED_TITLE_SESSIONS_KEY);
  if (!raw) return new Set<string>();
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set<string>();
    return new Set(
      parsed
        .filter((item): item is string => typeof item === "string" && item.length > 0)
        .map((item) => normalizeProjectPath(item)),
    );
  } catch {
    return new Set<string>();
  }
}

function persistClosedTitleSessions(paths: ReadonlySet<string>) {
  const items = [...paths];
  // 只留最近关掉的这些，避免无限增长。
  const bounded = items.length > CLOSED_TITLE_SESSIONS_LIMIT ? items.slice(-CLOSED_TITLE_SESSIONS_LIMIT) : items;
  const serialized = JSON.stringify(bounded);
  writeLocalState(CLOSED_TITLE_SESSIONS_KEY, serialized);
  persistState(CLOSED_TITLE_SESSIONS_KEY, serialized);
}

function readRaw(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function readBool(key: string, fallback: boolean) {
  try {
    const raw = localStorage.getItem(key);
    return raw == null ? fallback : raw === "true";
  } catch {
    return fallback;
  }
}

function readNumber(key: string, fallback: number) {
  try {
    const value = Number(localStorage.getItem(key));
    return Number.isFinite(value) && value > 0 ? value : fallback;
  } catch {
    return fallback;
  }
}

function write(key: string, value: string) {
  try { localStorage.setItem(key, value); } catch { /* storage unavailable */ }
}

const BROWSER_PIP_RECT_KEY = "orbit.browser.pip";

/** 画中画上次停在哪。没有就落在右下角。 */
function readPipRect(): { x: number; y: number; width: number; height: number } {
  const fallback = { x: 0, y: 0, width: 460, height: 340 };
  try {
    const raw = localStorage.getItem(BROWSER_PIP_RECT_KEY);
    if (!raw) return fallback;
    const value = JSON.parse(raw) as Partial<typeof fallback>;
    if (![value.x, value.y, value.width, value.height].every((part) => typeof part === "number" && Number.isFinite(part))) {
      return fallback;
    }
    return {
      x: value.x!,
      y: value.y!,
      width: Math.max(240, value.width!),
      height: Math.max(180, value.height!),
    };
  } catch {
    return fallback;
  }
}

function writePipRect(rect: { x: number; y: number; width: number; height: number }) {
  try { localStorage.setItem(BROWSER_PIP_RECT_KEY, JSON.stringify(rect)); } catch { /* storage unavailable */ }
}

/** 窗口有多大。没有窗口的地方（服务端、单测）给一个够用的默认值。 */
function viewport() {
  if (typeof window === "undefined") return { width: 1280, height: 800 };
  return { width: window.innerWidth, height: window.innerHeight };
}

type ShellState = {
  workspaces: WorkspaceTab[];
  /**
   * History entries the user closed in the title bar. Persisted (localStorage +
   * the native durable store) so a reload or a WebView storage sweep does not
   * bring the closed tabs back; `setTitleSessionsClosed` writes a batch at once.
   */
  closedTitleSessions: ReadonlySet<string>;
  setTitleSessionClosed: (path: string, closed: boolean) => void;
  setTitleSessionsClosed: (paths: Iterable<string>, closed: boolean) => void;
  /** 启动时原生耐久存储恢复完之后重读一次（`restorePersistentState` 是异步的）。 */
  reloadClosedTitleSessions: () => void;
  activeWorkspaceId: string;
  /**
   * 每个项目（cwd）最后一次激活的会话标签页。header 上的会话是挂项目的：
   * 在项目栏切项目时用它把那个项目上次的会话原样带回来，而不是每次开一个新的。
   */
  activeByProject: Record<string, string>;
  /**
   * 最近激活过的标签页（新的在前，含首页）。壳层按它决定切走后哪些标签页的面板还保持
   * 挂载（`WorkArea` 保留最近几个），切回去时不用重挂会话面。
   */
  recentWorkspaces: string[];
  /** Panes that just appeared from a split, keyed by pane id (transient). */
  entering: Record<string, PaneEdge>;
  /**
   * Bumped by every `openFile`, so a surface narrower than the desktop can
   * bring the file forward.
   *
   * The phone has no pane grid: it shows one file at a time and needs to know
   * that the user just asked for one, even when that file was already open
   * behind the conversation. Watching the open files alone cannot tell those
   * two apart.
   */
  fileOpenSeq: number;
  projectRailOpen: boolean;
  sessionSidebarOpen: boolean;
  /** monocode 风格的 ⌘P 快速打开浮层（转到文件 / `>` 命令）。 */
  quickOpen: boolean;
  setQuickOpen: (open: boolean) => void;
  sidebarTab: SidebarTab;
  /**
   * 统一工作台布局树：承载主舞台（`stage`，随会话 Tab 切换内部会话/编辑器网格）
   * 与四个可自由拖拽停靠的外围面板（`panel:inspector`、`panel:terminal`、
   * `panel:browser`、`panel:artifact`）。收起的面板保留在树里不丢位置，再次
   * 打开会回到原处。
   */
  workbenchLayout: LayoutNode;
  openWorkbenchPanel: (
    kind: WorkbenchPanelKind,
    options?: { inspectorTab?: InspectorTab; artifactId?: string; url?: string },
  ) => void;
  closeWorkbenchPanel: (kind: WorkbenchPanelKind) => void;
  toggleWorkbenchPanel: (kind: WorkbenchPanelKind) => void;
  dockWorkbenchPanel: (kind: WorkbenchPanelKind, edge: PaneEdge) => void;
  setWorkbenchSplitRatio: (splitId: string, visibleIndex: number, boundary: number) => void;
  resetWorkbenchSplitRatio: (splitId: string, visibleIndex: number) => void;
  /**
   * 右侧检视栏。和浏览器列一样属于窗口而不是某个工作区：切标签、切 pane
   * 都带着它留下，因为它看的是**这个项目**，不是某次会话。
   */
  inspectorOpen: boolean;
  inspectorTab: InspectorTab;
  inspectorWidth: number;
  artifactPreviewWidth: number;
  setArtifactPreviewWidth: (width: number) => void;
  /** 右栏正在读的那份产物；非空时右栏让位给它（对话里的卡片点过来）。 */
  inspectorArtifact: string | null;
  setInspectorOpen: (open: boolean) => void;
  setInspectorTab: (tab: InspectorTab) => void;
  setInspectorWidth: (width: number) => void;
  setInspectorArtifact: (id: string | null) => void;
  terminalPosition: DockPosition;
  terminalSize: number;
  terminalOpen: boolean;
  setTerminalSize: (size: number) => void;
  setTerminalOpen: (open: boolean) => void;
  setTerminalPosition: (position: DockPosition) => void;
  /**
   * Browser Use's第三栏 (`docs/BROWSER_USE.md`). A shell-level column, not a
   * pane: the web view behind a page outlives any pane and any single run — the
   * page must not disappear when the user splits or closes a pane, or opens
   * settings. Tabs live here rather than in a workspace's pane list for the same
   * reason: a page that a link opened must survive the pane it was opened from.
   *
   * What the column *shows* is per session tab. `browserTabs` is every page in
   * the window, each with the session tab (`session`) whose column it sits in;
   * the dock renders the tab in front and hides the rest with their views alive.
   * A page opened in one conversation is that conversation's business — it must
   * not follow the reader into another session (or another project) either.
   */
  browserTabs: BrowserTabInfo[];
  /** The page in front in each session tab's column: session tab id → tab path. */
  browserActiveBySession: Record<string, string>;
  /**
   * The column is not collapsed. Window-level on purpose: hiding the column is
   * something the person did to the window, and it stays hidden while they look
   * at another session's pages (the title bar's globe says so). Whether there is
   * anything to show is the session's: a tab with no pages has no column.
   */
  browserOpen: boolean;
  browserAutoReveal: boolean;
  browserWidth: number;
  setBrowserOpen: (open: boolean) => void;
  setBrowserWidth: (width: number) => void;
  /** Bring a page to the front of its own session's column. */
  setBrowserActive: (path: string | null) => void;
  /**
   * 画中画：浮在窗口上的那一页。
   *
   * 它不是第二份页面，而是**同一个原生视图换了个矩形**（`browser_view.rs`
   * 的 `set_position`/`set_size`）——所以浮起来的页面照样能滚动、能选中、
   * 能登录，agent 的通道也照样能驱动它。
   *
   * 同一时刻只有一页在浮：视图只有一个，位置也只有一个。
   */
  browserPip: BrowserPipState | null;
  /** 把某一页弹成画中画；已经是画中画的那一页再点一次就收回列里。 */
  toggleBrowserPip: (path: string) => void;
  /** 把画中画收回浏览器列（页面还在，只是回到了列里）。 */
  dockBrowserPip: () => void;
  /** 拖动或缩放画中画。 */
  moveBrowserPip: (patch: Partial<Pick<BrowserPipState, "x" | "y" | "width" | "height">>) => void;
  collapsedRailMode: CollapsedRailMode;
  setCollapsedRailMode: (mode: CollapsedRailMode) => void;
  projectRailWidth: number;
  sessionSidebarWidth: number;
  setProjectRailOpen: (open: boolean) => void;
  setSessionSidebarOpen: (open: boolean) => void;
  setSidebarTab: (tab: SidebarTab) => void;
  setProjectRailWidth: (width: number) => void;
  setSessionSidebarWidth: (width: number) => void;
  /** Patch one workspace's own fields (sessionPath/title/binding) in place. */
  updateWorkspace: (id: string, patch: Partial<Pick<WorkspaceTab, "sessionPath" | "title" | "cwd" | "connectionId">>) => void;
  /** Switch the visible workspace; the caller activates its pi connection. */
  activateWorkspace: (id: string) => void;
  newWorkspace: (cwd?: string, connectionId?: string, options?: { background?: boolean; sessionPath?: string; title?: string }) => WorkspaceTab;
  closeWorkspace: (id: string) => void;
  /** 一次关掉一批标签页：只切一次面，不会逐个激活相邻会话、拉起多余的 pi 进程。 */
  closeWorkspaces: (ids: readonly string[]) => void;
  /** 写某个会话自己的终端列表（`terminalTabs` / `activeTerminalId`）。 */
  setWorkspaceTerminals: (workspaceId: string, terminalTabs: TerminalTabInfo[], activeTerminalId: string | null) => void;
  /** 首页工作区发出第一条消息或承接历史会话后，把它升格成一个真正的会话标签页。返回新标签的 id。 */
  promoteHomeWorkspace: (meta?: { sessionPath?: string; title?: string }) => string | null;
  /** Split a session pane and open a new session in it (Orbit ⌘D / ⌘⇧D). */
  splitSessionPane: (paneId: string, dir: "right" | "down") => string | null;
  bindSessionConnection: (workspaceId: string, paneId: string, connectionId: string) => void;
  /** Move a pane out into a workspace of its own (Orbit `onDetachPane`).
   *  给出 targetTabId/position 时插到那个工作区标签页的前后（monocode 的
   *  标题栏插入行为），否则加在当前标签页后面。 */
  detachPaneToWorkspace: (paneId: string, targetTabId?: string, position?: "before" | "after") => WorkspaceTab | null;
  bindWorkspaceConnection: (id: string, connectionId: string) => void;
  setWorkspaceCwd: (id: string, cwd: string) => void;
  focusPane: (paneId: string) => void;
  /** Open a file in the focused editor pane, splitting one off when there is none.
   * `diff` opens the tab as a working-tree diff instead of an editable file;
   * `changes`/`commit` open the review tabs (synthetic paths, no real file). */
  openFile: (path: string, options?: { pin?: boolean; pane?: string; diff?: "staged" | "unstaged"; isDir?: boolean; changes?: true; commit?: { sha: string; shortSha: string; subject: string }; name?: string; turn?: string; subagent?: SubagentTabInfo }) => void;
  /** Open a browser tab (a real web view) for a session, and return its tab path. */
  openBrowser: (url: string, options?: { path?: string; /** The session tab whose column gets the page; the tab in front when unnamed. */ session?: string; /** The Pi session the page was opened under, when the opener knows it. */ scope?: string }) => string;
  closeBrowserTabs: (path: string, mode: "current" | "others" | "right" | "all") => void;
  reorderBrowserTabs: (paths: string[]) => void;
  /**
   * Open an http(s) link from inside the app.
   *
   * A link in the transcript belongs beside the conversation, not in the user's
   * own browser: this focuses the page this session already has (and navigates
   * it, the way a browser would) or opens one for the session on the right. It
   * never grows a second `browser:` page per click, and never lands on another
   * session's page.
   */
  openLink: (url: string) => string;
  /** The page a browser tab is showing, as the tab strip's label and the page itself report it. */
  updateBrowser: (path: string, patch: { url?: string; title?: string; audioMuted?: boolean }) => void;
  /**
   * Take a run's tab over, page and all (`browser:handoff`).
   *
   * A run that dead-ends on a sign-in wall or a checkout cannot finish the job,
   * and closing its tab would take the only page that can — the one it just
   * loaded — with it, dropping the window back to whatever was in front before.
   * This is that page staying instead: the tab stops being the run's (a link
   * lands in it, the user types in it) and becomes the column's own.
   */
  adoptBrowser: (path: string, url?: string) => void;
  releaseBrowser: (path: string) => void;
  /**
   * Put pages back in their session's column once that session is known here:
   * a page restored from the host only knows its Pi session (`scope`), and it
   * joins whichever tab opens that session. Also fills in the scope of a page the
   * user opened before the session reported its id, so a reload can find it too.
   */
  attachBrowserScopes: (sessionIdOf: (connectionId: string) => string | undefined) => void;
  pinFile: (path: string, pane?: string) => void;
  closeFile: (path: string, pane?: string) => void;
  focusFile: (path: string | null, pane?: string) => void;
  reorderFiles: (paneId: string, ids: string[]) => void;
  /** Orbit `movePane`: drag a pane onto another pane's edge. */
  movePane: (fromId: string, toId: string, edge: PaneEdge) => void;
  /** Drag a file tab into another pane. */
  moveFileToPane: (path: string, fromPane: string, toPane: string, index?: number) => void;
  /** Drag a file tab onto a pane edge: open it in a brand new pane there. */
  openFileInNewPane: (path: string, targetPane: string, edge: PaneEdge) => void;
  closePane: (paneId: string) => void;
  restoreHomeSessionPane: () => void;
  clearEntering: (paneId: string) => void;
  setSplitRatio: (splitId: string, index: number, ratio: number) => void;
};

/**
 * 启动总是落在首页（新会话面），标签页不持久化——恢复某次会话是会话列表的事，
 * 不是“默认落在哪个 tab”的事。`pi-gui.cwd` 只给首页一个初始范围，真正的范围由
 * bootstrap 确认后再刷新。
 */
function initialCwd(): string {
  const raw = readLocalState("pi-gui.cwd");
  return raw ? normalizeProjectPath(raw) : "";
}

const initial = {
  workspaces: [newHomeWorkspace(initialCwd())] as WorkspaceTab[],
  activeWorkspaceId: HOME_WORKSPACE_ID,
  activeByProject: {} as Record<string, string>,
  recentWorkspaces: [HOME_WORKSPACE_ID],
};

/** 记录/更新一个工作区作为它项目的「当前会话」；首页本身不是某个项目的会话。 */
/** 最近使用表：新的放最前，同一个 id 只出现一次，只留前几个（挂着的面板是有内存上限的）。 */
export function rememberRecent(recent: readonly string[], id: string, limit = 12): string[] {
  if (recent[0] === id) return recent as string[];
  return [id, ...recent.filter((item) => item !== id)].slice(0, limit);
}

function rememberActive(map: Record<string, string>, workspace: WorkspaceTab): Record<string, string> {
  if (isHomeWorkspace(workspace) || !workspace.cwd) return map;
  const project = normalizeProjectPath(owningProject(workspace.cwd));
  if (map[project] === workspace.id) return map;
  return { ...map, [project]: workspace.id };
}

export type WorkbenchVisibilitySlice = Pick<
  ShellState,
  "inspectorOpen" | "terminalOpen" | "browserOpen" | "browserTabs" | "activeWorkspaceId" | "inspectorArtifact"
>;

export function isWorkbenchPanelVisible(state: WorkbenchVisibilitySlice, kind: WorkbenchPanelKind): boolean {
  if (kind === "inspector") return state.inspectorOpen;
  if (kind === "terminal") return state.terminalOpen;
  if (kind === "browser") {
    return state.browserOpen && sessionBrowserTabs(state.browserTabs, state.activeWorkspaceId).length > 0;
  }
  return Boolean(state.inspectorArtifact);
}

export function visibleWorkbenchLeafIds(state: WorkbenchVisibilitySlice): Set<string> {
  const visible = new Set<string>([STAGE_PANE_ID]);
  if (isWorkbenchPanelVisible(state, "inspector")) visible.add(WORKBENCH_PANELS.inspector.id);
  if (isWorkbenchPanelVisible(state, "terminal")) visible.add(WORKBENCH_PANELS.terminal.id);
  if (isWorkbenchPanelVisible(state, "browser")) visible.add(WORKBENCH_PANELS.browser.id);
  if (isWorkbenchPanelVisible(state, "artifact")) visible.add(WORKBENCH_PANELS.artifact.id);
  return visible;
}

function readInitialTerminalPosition(): DockPosition {
  try {
    const raw = localStorage.getItem("orbit.terminal.position");
    return raw === "top" || raw === "left" || raw === "right" ? raw : "bottom";
  } catch {
    return "bottom";
  }
}

function writeWorkbenchLayout(layout: LayoutNode) {
  write(WORKBENCH_LAYOUT_KEY, JSON.stringify(layout));
}

export const useShell = create<ShellState>((set, get) => {
  /** 把一次改动应用到当前工作区（首页也是一个工作区，所以永远有对象可改）。 */
  const patchActive = (update: (workspace: WorkspaceTab) => WorkspaceTab, extra?: Partial<ShellState>) => {
    const state = get();
    const index = activeIndex(state);
    const previous = state.workspaces[index];
    const updated = update(previous);
    if (updated === previous) {
      if (extra) set(extra);
      return previous;
    }
    const workspaces = [...state.workspaces];
    workspaces[index] = updated;
    set({ workspaces, ...extra });
    return updated;
  };

  return {
    ...initial,
    closedTitleSessions: readClosedTitleSessions(),
    setTitleSessionClosed: (path, closed) => {
      const key = normalizeProjectPath(path);
      if (!key) return;
      const current = get().closedTitleSessions;
      if (current.has(key) === closed) return;
      const closedTitleSessions = new Set(current);
      if (closed) closedTitleSessions.add(key);
      else closedTitleSessions.delete(key);
      persistClosedTitleSessions(closedTitleSessions);
      set({ closedTitleSessions });
    },
    setTitleSessionsClosed: (paths, closed) => {
      const current = get().closedTitleSessions;
      let next: Set<string> | null = null;
      for (const raw of paths) {
        if (!raw) continue;
        const key = normalizeProjectPath(raw);
        if (!key || (next ?? current).has(key) === closed) continue;
        if (!next) next = new Set(current);
        if (closed) next.add(key);
        else next.delete(key);
      }
      if (!next) return;
      persistClosedTitleSessions(next);
      set({ closedTitleSessions: next });
    },
    reloadClosedTitleSessions: () => {
      set({ closedTitleSessions: readClosedTitleSessions() });
    },
    entering: {},
    fileOpenSeq: 0,
    projectRailOpen: readBool(PROJECT_RAIL_KEY, true),
    sessionSidebarOpen: readBool(SESSION_SIDEBAR_KEY, true),
    quickOpen: false,
    setQuickOpen: (open) => set({ quickOpen: open }),
    sidebarTab: (() => {
      try {
        const value = localStorage.getItem(SIDEBAR_TAB_KEY);
        return value === "files" || value === "changes" ? value : "changes";
      } catch { return "changes"; }
    })(),
    inspectorOpen: readBool(INSPECTOR_OPEN_KEY, false),
    inspectorTab: (() => {
      try {
        return localStorage.getItem(INSPECTOR_TAB_KEY) === "history" ? "history" : "explorer";
      } catch { return "explorer"; }
    })(),
    setInspectorOpen: (open) => { write(INSPECTOR_OPEN_KEY, String(open)); set({ inspectorOpen: open }); },
    setInspectorTab: (tab) => { write(INSPECTOR_TAB_KEY, tab); set({ inspectorTab: tab }); },
    setInspectorWidth: (width) => { write(INSPECTOR_WIDTH_KEY, String(width)); set({ inspectorWidth: width }); },
    setArtifactPreviewWidth: (width) => {
      write(ARTIFACT_PREVIEW_WIDTH_KEY, String(width));
      set({ artifactPreviewWidth: width });
    },
    inspectorArtifact: null,
    setInspectorArtifact: (id) => set({ inspectorArtifact: id }),
    terminalPosition: readInitialTerminalPosition(),
    workbenchLayout: parseWorkbenchLayout(readRaw(WORKBENCH_LAYOUT_KEY), readInitialTerminalPosition()),
    openWorkbenchPanel: (kind, options) => {
      const state = get();
      if (kind === "inspector") {
        write(INSPECTOR_OPEN_KEY, "true");
        if (options?.inspectorTab) write(INSPECTOR_TAB_KEY, options.inspectorTab);
        set({
          inspectorOpen: true,
          ...(options?.inspectorTab ? { inspectorTab: options.inspectorTab } : {}),
        });
        return;
      }
      if (kind === "terminal") {
        state.setTerminalOpen(true);
        return;
      }
      if (kind === "browser") {
        if (options?.url !== undefined) {
          state.openBrowser(options.url);
          return;
        }
        if (sessionBrowserTabs(state.browserTabs, state.activeWorkspaceId).length > 0) {
          state.setBrowserOpen(true);
          return;
        }
        state.openBrowser("");
        return;
      }
      if (options?.artifactId !== undefined) {
        set({ inspectorArtifact: options.artifactId });
      }
    },
    closeWorkbenchPanel: (kind) => {
      const state = get();
      if (kind === "inspector") {
        state.setInspectorOpen(false);
        return;
      }
      if (kind === "terminal") {
        state.setTerminalOpen(false);
        return;
      }
      if (kind === "browser") {
        state.setBrowserOpen(false);
        return;
      }
      set({ inspectorArtifact: null });
    },
    toggleWorkbenchPanel: (kind) => {
      const state = get();
      if (isWorkbenchPanelVisible(state, kind)) state.closeWorkbenchPanel(kind);
      else state.openWorkbenchPanel(kind);
    },
    dockWorkbenchPanel: (kind, edge) => {
      const state = get();
      const current = state.workspaces[activeIndex(state)];
      const next = moveUnifiedLayout(
        state.workbenchLayout,
        current.layout,
        workbenchPanelId(kind),
        STAGE_PANE_ID,
        edge,
      ).workbenchLayout;
      writeWorkbenchLayout(next);
      if (kind === "terminal") {
        write("orbit.terminal.position", edge);
        set({ workbenchLayout: next, terminalPosition: edge });
      } else {
        set({ workbenchLayout: next });
      }
    },
    setWorkbenchSplitRatio: (splitId, visibleIndex, boundary) => {
      const state = get();
      const next = setSplitRatioVisible(
        state.workbenchLayout,
        visibleWorkbenchLeafIds(state),
        splitId,
        visibleIndex,
        boundary,
      );
      if (next === state.workbenchLayout) return;
      writeWorkbenchLayout(next);
      set({ workbenchLayout: next });
    },
    resetWorkbenchSplitRatio: (splitId, visibleIndex) => {
      const state = get();
      const next = resetSplitRatioVisible(
        state.workbenchLayout,
        visibleWorkbenchLeafIds(state),
        splitId,
        visibleIndex,
        WORKBENCH_LEAF_WEIGHTS,
      );
      if (next === state.workbenchLayout) return;
      writeWorkbenchLayout(next);
      set({ workbenchLayout: next });
    },
    setTerminalPosition: (position) => {
      const state = get();
      const current = state.workspaces[activeIndex(state)];
      const next = moveUnifiedLayout(
        state.workbenchLayout,
        current.layout,
        WORKBENCH_PANELS.terminal.id,
        STAGE_PANE_ID,
        position,
      ).workbenchLayout;
      write("orbit.terminal.position", position);
      writeWorkbenchLayout(next);
      set({ terminalPosition: position, workbenchLayout: next });
    },
    terminalSize: readNumber("orbit.terminal.size", 220),
    terminalOpen: (() => { try { return localStorage.getItem("orbit.terminal.open") === "true"; } catch { return false; } })(),
    setTerminalSize: (terminalSize) => { write("orbit.terminal.size", String(terminalSize)); set({ terminalSize }); },
    setTerminalOpen: (terminalOpen) => { write("orbit.terminal.open", String(terminalOpen)); set({ terminalOpen }); },
    // 浏览器列（第三栏）：跟终端 dock 一样属于窗口，不属于某个面板——切设置、关面板都
    // 不该带走正在看的页面。列里**显示什么**按会话标签页分（见 `browserTabs`）。
    browserTabs: [] as BrowserTabInfo[],
    browserActiveBySession: {} as Record<string, string>,
    browserOpen: readBool("orbit.browser.open", false),
    // A manual collapse suppresses subsequent agent presentation requests.
    browserAutoReveal: true,
    browserWidth: readNumber("orbit.browser.size", 520),
    setBrowserOpen: (browserOpen) => { write("orbit.browser.open", String(browserOpen)); set({ browserOpen, browserAutoReveal: browserOpen }); },
    setBrowserWidth: (browserWidth) => { write("orbit.browser.size", String(browserWidth)); set({ browserWidth }); },
    setBrowserActive: (path) => {
      const state = get();
      // A page is brought to the front in its own session's column; a null clears
      // the column in front.
      const session = (path && state.browserTabs.find((tab) => tab.path === path)?.session) || state.activeWorkspaceId;
      if (path ? state.browserActiveBySession[session] === path : !(session in state.browserActiveBySession)) return;
      const browserActiveBySession = { ...state.browserActiveBySession };
      if (path) browserActiveBySession[session] = path;
      else delete browserActiveBySession[session];
      set({ browserActiveBySession });
    },
    // 画中画：位置记在本地，下次弹出还在原处。
    browserPip: null as BrowserPipState | null,
    toggleBrowserPip: (path) => {
      const state = get();
      if (state.browserPip?.tab === path) {
        state.dockBrowserPip();
        return;
      }
      const tab = state.browserTabs.find((item) => item.path === path);
      if (!tab) return;
      const remembered = readPipRect();
      const screen = viewport();
      const width = Math.min(remembered.width, Math.floor(screen.width * 0.5));
      const height = Math.min(remembered.height, Math.floor(screen.height * 0.6));
      // 默认落在右下角：那里是聊天最后一行之外的地方，浮起来不会盖住正在读的话。
      const x = Math.max(0, Math.min(remembered.x, screen.width - width - 16));
      const y = Math.max(0, Math.min(remembered.y, screen.height - height - 16));
      set({ browserPip: { tab: path, x, y, width, height } });
      // 浮起来的页也是"在前面的那一页"：agent 的通道默认对它说话。
      set({ browserActiveBySession: { ...get().browserActiveBySession, [tab.session ?? state.activeWorkspaceId]: path } });
    },
    dockBrowserPip: () => {
      const state = get();
      const tab = state.browserPip?.tab;
      const session = tab ? state.browserTabs.find((item) => item.path === tab)?.session : undefined;
      set({ browserPip: null, ...(tab ? { browserActiveBySession: { ...state.browserActiveBySession, [session ?? state.activeWorkspaceId]: tab }, browserOpen: true, browserAutoReveal: true } : {}) });
    },
    moveBrowserPip: (patch) => {
      const state = get();
      const pip = state.browserPip;
      if (!pip) return;
      const next = { ...pip, ...patch };
      // Windows 的窗口按钮浮在右上角：画中画是原生子视图，永远在页面之上，不能让它盖住那三个按钮。
      const top = captionControls() ? CAPTION_HEIGHT : 0;
      if (next.y < top) next.y = top;
      // 记住它停在哪：下次弹出还是这个角落。
      writePipRect(next);
      set({ browserPip: next });
    },
    // On by default, and off only when the user said so: the column is where
    // the browser lives, and a task's page has to stay visible while the user
    // works in other panels.
    collapsedRailMode: (() => { try { return localStorage.getItem("orbit.shell.collapsedRail") === "hidden" ? "hidden" : "compact"; } catch { return "compact"; } })() as CollapsedRailMode,
    setCollapsedRailMode: (mode) => { write("orbit.shell.collapsedRail", mode); set({ collapsedRailMode: mode }); },
    projectRailWidth: readNumber(PROJECT_RAIL_WIDTH_KEY, 240),
    sessionSidebarWidth: readNumber(SESSION_SIDEBAR_WIDTH_KEY, 272),
    inspectorWidth: readNumber(INSPECTOR_WIDTH_KEY, 260),
    artifactPreviewWidth: readNumber(ARTIFACT_PREVIEW_WIDTH_KEY, ARTIFACT_PREVIEW_DEFAULT_WIDTH),
    setProjectRailOpen: (open) => { write(PROJECT_RAIL_KEY, String(open)); set({ projectRailOpen: open }); },
    setSessionSidebarOpen: (open) => { write(SESSION_SIDEBAR_KEY, String(open)); set({ sessionSidebarOpen: open }); },
    setSidebarTab: (tab) => { write(SIDEBAR_TAB_KEY, tab); set({ sidebarTab: tab }); },
    setProjectRailWidth: (width) => { write(PROJECT_RAIL_WIDTH_KEY, String(width)); set({ projectRailWidth: width }); },
    setSessionSidebarWidth: (width) => { write(SESSION_SIDEBAR_WIDTH_KEY, String(width)); set({ sessionSidebarWidth: width }); },

    updateWorkspace: (id, patch) => {
      const state = get();
      const workspaces = state.workspaces.map((workspace) => {
        if (workspace.id !== id) return workspace;
        const chat = workspace.sessions[CHAT_PANE_ID];
        if (patch.connectionId === undefined || !chat || patch.connectionId === chat.connectionId) return { ...workspace, ...patch };
        const sessions = { ...workspace.sessions, [CHAT_PANE_ID]: { connectionId: patch.connectionId } };
        return { ...workspace, ...patch, sessions };
      });
      set({ workspaces });
    },

    activateWorkspace: (activeWorkspaceId) => {
      const state = get();
      const workspace = state.workspaces.find((item) => item.id === activeWorkspaceId);
      if (!workspace) return;
      set({ activeWorkspaceId, activeByProject: rememberActive(state.activeByProject, workspace), recentWorkspaces: rememberRecent(state.recentWorkspaces, activeWorkspaceId) });
    },

    newWorkspace: (cwd, connectionId, options) => {
      const state = get();
      // connectionId / sessionPath / title 一次原子写入：新建标签页首帧就是最终态，
      // 不会先闪空连接或先以 workspace.id 挂一次再换键跳动。
      const base = newWorkspaceTab(cwd ?? state.workspaces[activeIndex(state)].cwd, connectionId);
      const workspace: WorkspaceTab = {
        ...base,
        ...(options?.sessionPath ? { sessionPath: options.sessionPath } : {}),
        ...(options?.title ? { title: options.title } : {}),
      };
      const workspaces = insertTab(state.workspaces, workspace);
      // background：自动化/子任务在后台开自己的会话，绝不抢用户正在看的标签页。
      set({
        workspaces,
        ...(options?.background ? {} : {
          activeWorkspaceId: workspace.id,
          activeByProject: rememberActive(state.activeByProject, workspace),
          recentWorkspaces: rememberRecent(state.recentWorkspaces, workspace.id),
        }),
      });
      return workspace;
    },

    closeWorkspace: (id) => {
      get().closeWorkspaces([id]);
    },

    closeWorkspaces: (ids) => {
      const state = get();
      // 首页不是标签页，关不掉：最后一个标签页关掉后就落到它。
      const closingSet = new Set<string>();
      for (const id of ids) {
        if (id !== HOME_WORKSPACE_ID && state.workspaces.some((workspace) => workspace.id === id)) closingSet.add(id);
      }
      if (closingSet.size === 0) return;

      let nextId = state.activeWorkspaceId;
      if (closingSet.has(state.activeWorkspaceId)) {
        const closing = state.workspaces.find((workspace) => workspace.id === state.activeWorkspaceId)!;
        // header 上的标签是挂项目的。相邻页只在**同一个项目**里找：关掉这个项目的最
        // 后一页时要落回这个项目的新会话面，而不是被顺手丢进另一个项目还开着的标签页。
        // 批量关闭时跳过同批里正在关的邻居，否则切过去的那一页马上又没了。
        const projectTabs = projectWorkspaceTabs(state.workspaces, closing.cwd);
        const removedAt = projectTabs.findIndex((workspace) => workspace.id === closing.id);
        const leftNeighbour = removedAt > 0
          ? projectTabs.slice(0, removedAt).reverse().find((workspace) => !closingSet.has(workspace.id))
          : undefined;
        const rightNeighbour = removedAt >= 0
          ? projectTabs.slice(removedAt + 1).find((workspace) => !closingSet.has(workspace.id))
          : undefined;
        nextId = (leftNeighbour ?? rightNeighbour)?.id ?? HOME_WORKSPACE_ID;
      }

      const workspaces = state.workspaces.filter((workspace) => !closingSet.has(workspace.id));
      // 被关掉的会话不再能被切项目带回来。
      const activeByProject = Object.fromEntries(
        Object.entries(state.activeByProject).filter(([, workspaceId]) => !closingSet.has(workspaceId)),
      );
      // 页面跟着会话走：关掉这个标签页就关掉它的页面。原生视图由 `use-browser-views`
      // 按名单收掉——它们属于一个没人再看得到的列了。
      const browserTabs = state.browserTabs.filter((tab) => !tab.session || !closingSet.has(tab.session));
      const browserActiveBySession = Object.fromEntries(
        Object.entries(state.browserActiveBySession).filter(([sessionId]) => !closingSet.has(sessionId)),
      );
      const browserPip =
        state.browserPip &&
        state.browserTabs.some((tab) => tab.path === state.browserPip?.tab && tab.session && closingSet.has(tab.session))
          ? null
          : state.browserPip;
      set({
        workspaces,
        activeWorkspaceId: nextId,
        activeByProject,
        browserTabs,
        browserActiveBySession,
        browserPip,
        recentWorkspaces: state.recentWorkspaces.filter((item) => !closingSet.has(item)),
      });
    },

    setWorkspaceTerminals: (workspaceId, terminalTabs, activeTerminalId) => {
      const state = get();
      const index = state.workspaces.findIndex((item) => item.id === workspaceId);
      if (index < 0) return;
      const workspaces = [...state.workspaces];
      workspaces[index] = { ...workspaces[index], terminalTabs, activeTerminalId };
      set({ workspaces });
    },

    promoteHomeWorkspace: (meta) => {
      const state = get();
      if (state.activeWorkspaceId !== HOME_WORKSPACE_ID) return null;
      const home = state.workspaces.find((workspace) => workspace.id === HOME_WORKSPACE_ID);
      if (!home) return null;
      // 首页第一条消息（或切入历史会话）→ 变成真正的标签页（连同它已有的面板树一起），
      // 后面再补一个干净的首页。首页列里的页面跟着一起搬家。
      const tab: WorkspaceTab = {
        ...home,
        id: newWorkspaceId(),
        ...(meta?.sessionPath ? { sessionPath: meta.sessionPath } : {}),
        ...(meta?.title ? { title: meta.title } : {}),
      };
      const rest = state.workspaces.filter((workspace) => workspace.id !== HOME_WORKSPACE_ID);
      const workspaces = [...rest, tab, newHomeWorkspace(home.cwd)];
      const browserActiveBySession = { ...state.browserActiveBySession };
      if (HOME_WORKSPACE_ID in browserActiveBySession) {
        browserActiveBySession[tab.id] = browserActiveBySession[HOME_WORKSPACE_ID];
        delete browserActiveBySession[HOME_WORKSPACE_ID];
      }
      set({
        workspaces,
        activeWorkspaceId: tab.id,
        activeByProject: rememberActive(state.activeByProject, tab),
        recentWorkspaces: rememberRecent(state.recentWorkspaces, tab.id),
        browserTabs: state.browserTabs.map((item) => item.session === HOME_WORKSPACE_ID ? { ...item, session: tab.id } : item),
        browserActiveBySession,
      });
      return tab.id;
    },

    detachPaneToWorkspace: (paneId, targetTabId, position) => {
      const state = get();
      const index = activeIndex(state);
      const source = state.workspaces[index];
      if (paneId === CHAT_PANE_ID || !source.panes[paneId]) return null;
      const ids = leafIds(source.layout);
      const layout = removePane(source.layout, paneId);
      if (!layout) return null;
      const panes = { ...source.panes };
      const pane = panes[paneId];
      delete panes[paneId];
      const sourceNext: WorkspaceTab = {
        ...source,
        layout,
        panes,
        activePane: source.activePane === paneId
          ? (siblingLeafId(source.layout, paneId) ?? firstLeafId(layout))
          : source.activePane,
      };
      const workspace: WorkspaceTab = {
        id: newWorkspaceId(),
        cwd: source.cwd,
        connectionId: "",
        layout: leaf(paneId),
        panes: { [paneId]: pane },
        sessions: {} as Record<string, { connectionId: string }>,
        activePane: paneId,
      };
      const workspaces = [...state.workspaces];
      workspaces[index] = sourceNext;
      let insertAt = index + (ids.length > 1 ? 1 : 0);
      if (targetTabId) {
        const target = workspaces.findIndex((item) => item.id === targetTabId);
        if (target >= 0) insertAt = position === "after" ? target + 1 : target;
      }
      workspaces.splice(insertAt, 0, workspace);
      set({ workspaces, activeWorkspaceId: workspace.id, recentWorkspaces: rememberRecent(state.recentWorkspaces, workspace.id) });
      return workspace;
    },

    splitSessionPane: (paneId, dir) => {
      const state = get();
      const workspace = state.workspaces[activeIndex(state)];
      if (!workspace.sessions[paneId]) return null;
      const newPaneId = nextSessionPaneId(workspace.sessions);
      patchActive((current) => ({
        ...current,
        layout: placeNewPane(current.layout, paneId, newPaneId, dir === "right" ? "right" : "bottom"),
        sessions: { ...current.sessions, [newPaneId]: { connectionId: "" } },
        activePane: newPaneId,
      }), { entering: { ...state.entering, [newPaneId]: dir === "right" ? "right" as PaneEdge : "bottom" as PaneEdge } });
      return newPaneId;
    },

    bindSessionConnection: (workspaceId, paneId, connectionId) => {
      const { workspaces } = get();
      const index = workspaces.findIndex(item => item.id === workspaceId);
      const workspace = workspaces[index];
      if (!workspace?.sessions[paneId] || workspace.sessions[paneId].connectionId === connectionId) return;
      const next = [...workspaces];
      next[index] = { ...workspace, sessions: { ...workspace.sessions, [paneId]: { connectionId } } };
      set({ workspaces: next });
    },

    bindWorkspaceConnection: (id, connectionId) => get().updateWorkspace(id, { connectionId }),

    setWorkspaceCwd: (id, cwd) => {
      const state = get();
      const workspaces = state.workspaces.map((workspace) =>
        workspace.id === id ? { ...workspace, cwd } : workspace);
      // 换了范围的会话不该再算作旧项目的「当前会话」；新范围下面再激活时自然记上。
      const activeByProject = Object.fromEntries(
        Object.entries(state.activeByProject).filter(([, workspaceId]) => workspaceId !== id),
      );
      set({ workspaces, activeByProject });
    },

    focusPane: (paneId) => {
      patchActive((workspace) => {
        if (!workspace.sessions[paneId] && !workspace.panes[paneId]) return workspace;
        return workspace.activePane === paneId ? workspace : { ...workspace, activePane: paneId };
      });
    },

    openFile: (rawPath, options) => {
      const path = normalizeFileTabPath(rawPath);
      const state = get();
      const nextSeq = state.fileOpenSeq + 1;
      const index = activeIndex(state);
      const workspace = state.workspaces[index];
      const found = findFile(workspace, path);
      const review = {
        ...(options?.changes ? { changes: true as const } : {}),
        ...(options?.commit ? { commit: options.commit } : {}),
      };
      if (found) {
        patchActive((current) => {
          const pane = current.panes[found.paneId];
          const existing = pane.files[found.index];
          const existingPath = existing?.path ?? path;
          const nextPreview = options?.pin ? false : (existing?.preview ?? false);
          const nextName = options?.name ?? existing?.name ?? fileName(path);
          const nextIsDir = options?.isDir ? true : existing?.isDir;
          const nextChanges = options?.changes ? true : existing?.changes;
          const nextCommit = options?.commit ?? existing?.commit;
          let nextSubagent = existing?.subagent;
          let subagentChanged = false;
          if (options?.subagent) {
            const merged = { ...existing?.subagent, ...options.subagent };
            const prevSub = existing?.subagent;
            const keys = new Set([
              ...(prevSub ? Object.keys(prevSub) : []),
              ...Object.keys(merged),
            ]) as Set<keyof SubagentTabInfo>;
            for (const key of keys) {
              if (!Object.is(prevSub?.[key], merged[key])) {
                subagentChanged = true;
                break;
              }
            }
            if (subagentChanged) nextSubagent = merged;
          }
          const entryChanged =
            !existing ||
            existing.preview !== nextPreview ||
            existing.diff !== options?.diff ||
            existing.turn !== options?.turn ||
            existing.isDir !== nextIsDir ||
            existing.name !== nextName ||
            existing.changes !== nextChanges ||
            existing.commit !== nextCommit ||
            subagentChanged;
          if (!entryChanged && pane.activeFile === existingPath && current.activePane === found.paneId) {
            return current;
          }
          const files = entryChanged
            ? pane.files.map((file) =>
                normalizeFileTabPath(file.path) === path
                  ? {
                      ...file,
                      path: existingPath,
                      preview: nextPreview,
                      diff: options?.diff,
                      turn: options?.turn,
                      ...(nextIsDir ? { isDir: true } : {}),
                      name: nextName,
                      ...(nextSubagent ? { subagent: nextSubagent } : {}),
                      ...review,
                    }
                  : file,
              )
            : pane.files;
          return { ...current, panes: { ...current.panes, [found.paneId]: { files, activeFile: existingPath } }, activePane: found.paneId };
        }, { fileOpenSeq: nextSeq });
        return;
      }
      const requested = options?.pane && workspace.panes[options.pane] ? options.pane : null;
      const target = requested ?? (workspace.panes[workspace.activePane] ? workspace.activePane : Object.keys(workspace.panes)[0] ?? null);
      const entry: OpenFile = {
        path,
        name: options?.name ?? fileName(path),
        preview: !options?.pin,
        ...(options?.diff ? { diff: options.diff } : {}),
        ...(options?.turn ? { turn: options.turn } : {}),
        ...(options?.subagent ? { subagent: options.subagent } : {}),
        ...(options?.isDir ? { isDir: true } : {}),
        ...review,
      };
      if (target) {
        patchActive((current) => {
          const pane = current.panes[target];
          const files = options?.pin ? pane.files : pane.files.filter((file) => !file.preview);
          return { ...current, panes: { ...current.panes, [target]: { files: [...files, entry], activeFile: path } }, activePane: target };
        }, { fileOpenSeq: nextSeq });
        return;
      }
      // No editor pane yet: Orbit opens one beside the focused pane.
      const paneId = nextEditorPaneId(workspace.panes);
      patchActive(
        (current) => ({
          ...current,
          layout: placeNewPane(current.layout, current.activePane, paneId, "right"),
          panes: { ...current.panes, [paneId]: { files: [entry], activeFile: path } },
          activePane: paneId,
        }),
        { fileOpenSeq: nextSeq, entering: { ...state.entering, [paneId]: "right" as PaneEdge } },
      );
    },

    openBrowser: (url, options) => {
      const state = get();
      // An agent can name the tab (`browser:open` carries the id the app itself
      // generated), which is what lets a run address the page it asked for
      // instead of whatever happens to be in front. Two rules keep that honest:
      // the same request twice navigates the existing tab instead of adding a
      // second one, and only a real browser path is accepted as a name.
      const asked = options?.path?.trim();
      // A run's page may present itself; a page nobody asked for (the strip's +,
      // a link) always opens its column. Only the session in front may have its
      // column opened for it: a run in a background tab adds its page to that
      // tab's strip and waits, instead of pulling the reader away from what they
      // are reading.
      const present = !asked || state.browserAutoReveal;
      const reveal = (session: string) => present && session === state.activeWorkspaceId;
      const existing = asked ? state.browserTabs.find((tab) => tab.path === asked) : undefined;
      if (existing) {
        const named = options?.session && state.workspaces.some((workspace) => workspace.id === options.session) ? options.session : undefined;
        const session = existing.session ?? named ?? state.activeWorkspaceId;
        set({
          browserTabs: state.browserTabs.map(tab => tab.path === existing.path ? { ...tab, ...(url ? { url } : {}), agent: true as const, handoff: undefined, ...(existing.session ? {} : { session }) } : tab),
          ...(reveal(session) ? { browserActiveBySession: { ...state.browserActiveBySession, [session]: existing.path }, browserOpen: true } : {}),
        });
        return existing.path;
      }
      const path = asked && isBrowserPath(asked) ? asked : `browser:${crypto.randomUUID().slice(0, 8)}`;
      // A named tab is the agent's (`browser:open` carries the id the app minted
      // for a run). Marking it is what keeps a link the user clicks from landing
      // on a page that run will close the moment it finishes.
      // A session that is already gone (its event arrived after the tab closed)
      // would strand the page in a column nobody can open: the tab in front gets it.
      const named = options?.session && state.workspaces.some((workspace) => workspace.id === options.session) ? options.session : undefined;
      const session = named ?? state.activeWorkspaceId;
      const tab: BrowserTabInfo = { path, url, session, ...(asked ? { agent: true as const } : {}), ...(options?.scope ? { scope: options.scope } : {}) };
      set({
        browserTabs: [...state.browserTabs, tab],
        ...(reveal(session) || !state.browserActiveBySession[session] ? { browserActiveBySession: { ...state.browserActiveBySession, [session]: path } } : {}),
        ...(reveal(session) ? { browserOpen: true, browserAutoReveal: true } : {}),
      });
      return path;
    },

    reorderBrowserTabs: (paths) => {
      const current = get().browserTabs;
      // The strip that reorders is one session's; other sessions' pages keep their
      // places in the window's list (they are not drawn in this strip anyway).
      const session = current.find((tab) => tab.path === paths[0])?.session;
      if (session === undefined) return;
      const own = sessionBrowserTabs(current, session);
      const byPath = new Map(own.map(tab => [tab.path, tab]));
      const ordered: BrowserTabInfo[] = [];
      for (const path of paths) {
        const tab = byPath.get(path);
        if (!tab) continue;
        ordered.push(tab);
        byPath.delete(path);
      }
      // Preserve tabs opened while a gesture was settling; never resurrect a
      // closed page or replace the native view's identity during a reorder.
      ordered.push(...byPath.values());
      if (ordered.every((tab, index) => tab === own[index])) return;
      let next = 0;
      set({ browserTabs: current.map(tab => tab.session === session ? ordered[next++] : tab) });
    },

    closeBrowserTabs: (path, mode) => {
      const state = get();
      const target = state.browserTabs.find(tab => tab.path === path);
      if (!target) return;
      // "Others", "to the right" and "all" are this page's session's own pages:
      // another session's strip is not this menu's business.
      const own = target.session !== undefined ? sessionBrowserTabs(state.browserTabs, target.session) : [target];
      const index = own.findIndex(tab => tab.path === path);
      const closing = new Set(own.filter((tab, position) => {
        if (mode === "all") return true;
        if (mode === "others") return tab.path !== path;
        if (mode === "right") return position > index;
        return tab.path === path;
      }).map(tab => tab.path));
      const rest = state.browserTabs.filter(tab => !closing.has(tab.path));
      const remaining = own.filter(tab => !closing.has(tab.path));
      const browserActiveBySession = { ...state.browserActiveBySession };
      const session = target.session ?? state.activeWorkspaceId;
      const active = browserActiveBySession[session];
      if (active && closing.has(active)) {
        const next = remaining[Math.min(Math.max(index, 0), remaining.length - 1)]?.path;
        if (next) browserActiveBySession[session] = next;
        else delete browserActiveBySession[session];
      }
      // Closing the last page of the column in front is closing the column: an
      // empty browser is the logo and an address bar nobody asked for.
      const closesColumn = remaining.length === 0 && session === state.activeWorkspaceId;
      set({
        browserTabs: rest,
        browserActiveBySession,
        browserOpen: state.browserOpen && !closesColumn,
        browserPip: state.browserPip && !closing.has(state.browserPip.tab) ? state.browserPip : null,
      });
    },

    openLink: (url) => {
      // The user's own page in this session, if it has one: a link navigates it
      // and brings it forward, instead of leaving a stale page per click behind. A
      // run's tab is never the destination — it is closed when the run ends. And
      // another session's page is not either: the link belongs beside *this*
      // conversation.
      const session = get().activeWorkspaceId;
      const own = get().browserTabs.find((tab) => tab.session === session && !tab.agent);
      if (own) {
        get().updateBrowser(own.path, { url });
        get().setBrowserActive(own.path);
        get().setBrowserOpen(true);
        return own.path;
      }
      return get().openBrowser(url);
    },

    adoptBrowser: (path, url) => {
      // A handoff changes who owns the page, not the page's lifetime. Keep
      // earlier sites so a later task cannot quietly close the user's context.
      const state = get();
      const tabs = state.browserTabs;
      const existing = tabs.find((tab) => tab.path === path);
      const reveal = (session: string) => state.browserAutoReveal && session === state.activeWorkspaceId;
      if (!existing) {
        const session = state.activeWorkspaceId;
        set({ browserTabs: [...tabs, { path, url: url ?? "", handoff: true as const, session }], ...(reveal(session) ? { browserActiveBySession: { ...state.browserActiveBySession, [session]: path }, browserOpen: true } : {}) });
        return;
      }
      // `agent` has to go, not become false: `openLink` looks for a tab without
      // it, and a link the user clicks must be able to land on this page.
      const { agent: _wasTheRuns, ...rest } = existing;
      const session = existing.session ?? state.activeWorkspaceId;
      set({
        browserTabs: tabs.map((tab) => (tab.path === path ? { ...rest, url: url || tab.url, handoff: true as const, session } : tab)),
        ...(reveal(session) ? { browserActiveBySession: { ...state.browserActiveBySession, [session]: path }, browserOpen: true } : {}),
      });
    },

    releaseBrowser: (path) => {
      const tabs = get().browserTabs;
      if (!tabs.some(tab => tab.path === path && tab.agent)) return;
      set({ browserTabs: tabs.map(tab => {
        if (tab.path !== path) return tab;
        const { agent: _owner, ...released } = tab;
        return released;
      }) });
    },

    attachBrowserScopes: (sessionIdOf) => {
      const state = get();
      const scopeOfTab = new Map<string, string>();
      const scopeOfSession = (session: string) => {
        if (!scopeOfTab.has(session)) {
          const workspace = state.workspaces.find((item) => item.id === session);
          scopeOfTab.set(session, [workspace?.connectionId, ...Object.values(workspace?.sessions ?? {}).map((pane) => pane.connectionId)]
            .map((id) => (id ? sessionIdOf(id) : undefined)).find(Boolean) ?? "");
        }
        return scopeOfTab.get(session);
      };
      let changed = false;
      const browserTabs: BrowserTabInfo[] = [];
      for (const tab of state.browserTabs) {
        if (tab.session) {
          // A page the user opened before its session reported an id: learn it now.
          if (tab.scope) { browserTabs.push(tab); continue; }
          const scope = scopeOfSession(tab.session);
          if (!scope) { browserTabs.push(tab); continue; }
          changed = true;
          browserTabs.push({ ...tab, scope });
          continue;
        }
        // A restored page knows only its Pi session: it joins whichever tab is on
        // that session, and waits (alive, hidden) if none is yet. One with no
        // session at all belongs nowhere anyone can see — close it rather than
        // keep a page alive that no column will ever show.
        if (!tab.scope) { changed = true; continue; }
        const workspace = workspaceForScope(state.workspaces, tab.scope, sessionIdOf);
        if (!workspace) { browserTabs.push(tab); continue; }
        changed = true;
        browserTabs.push({ ...tab, session: workspace.id });
      }
      if (!changed) return;
      const browserActiveBySession = { ...state.browserActiveBySession };
      for (const tab of browserTabs) if (tab.session && !browserActiveBySession[tab.session]) browserActiveBySession[tab.session] = tab.path;
      set({ browserTabs, browserActiveBySession });
    },

    updateBrowser: (path, patch) => {
      const tabs = get().browserTabs;
      const tab = tabs.find((item) => item.path === path);
      if (!tab) return;
      const next = { ...tab, ...patch };
      if (next.url === tab.url && next.title === tab.title && next.audioMuted === tab.audioMuted) return;
      set({ browserTabs: tabs.map((item) => (item.path === path ? next : item)) });
    },

    pinFile: (rawPath, paneId) => {
      const path = normalizeFileTabPath(rawPath);
      const workspace = get().workspaces[activeIndex(get())];
      const target = paneId ?? findFile(workspace, path)?.paneId;
      if (!target || !workspace.panes[target]) return;
      patchActive((current) => {
        const pane = current.panes[target];
        return { ...current, panes: { ...current.panes, [target]: { ...pane, files: pane.files.map((file) => (normalizeFileTabPath(file.path) === path ? { ...file, preview: false } : file)) } } };
      });
    },

    closeFile: (rawPath, paneId) => {
      // A browser tab is closed here, not by the pane holding it: the page is the
      // window's. `browser_view_reconcile` sees the shorter tab list and destroys
      // the native view (`use-browser-views.ts`).
      if (isBrowserPath(rawPath)) {
        get().closeBrowserTabs(rawPath, "current");
        return;
      }
      const path = normalizeFileTabPath(rawPath);
      const workspace = get().workspaces[activeIndex(get())];
      const target = paneId && workspace.panes[paneId] ? paneId : findFile(workspace, path)?.paneId;
      if (!target) return;
      patchActive((current) => {
        const pane = current.panes[target];
        const files = pane.files.filter((file) => normalizeFileTabPath(file.path) !== path);
        if (files.length > 0) {
          const activeWasTarget = pane.activeFile != null && normalizeFileTabPath(pane.activeFile) === path;
          return {
            ...current,
            panes: { ...current.panes, [target]: { files, activeFile: activeWasTarget ? (files.at(-1)?.path ?? null) : pane.activeFile } },
          };
        }
        // Last tab of an editor pane: the pane itself goes away (Orbit `closeLeaf`).
        const panes = { ...current.panes };
        delete panes[target];
        const layout = removePane(current.layout, target) ?? current.layout;
        return {
          ...current,
          layout,
          panes,
          activePane: current.activePane === target
            ? (siblingLeafId(current.layout, target) ?? firstLeafId(layout))
            : current.activePane,
        };
      });
    },

    focusFile: (rawPath, paneId) => {
      if (rawPath && isBrowserPath(rawPath)) {
        get().setBrowserActive(rawPath);
        get().setBrowserOpen(true);
        return;
      }
      const path = rawPath ? normalizeFileTabPath(rawPath) : null;
      const workspace = get().workspaces[activeIndex(get())];
      const found = path ? findFile(workspace, path) : null;
      const target = paneId && workspace.panes[paneId] ? paneId : (found?.paneId ?? (!path ? workspace.activePane : null));
      if (!target || !workspace.panes[target]) {
        if (target === CHAT_PANE_ID) {
          patchActive((current) => (current.activePane === CHAT_PANE_ID ? current : { ...current, activePane: CHAT_PANE_ID }));
        }
        return;
      }
      const resolvedActive = path
        ? (workspace.panes[target].files.find((file) => normalizeFileTabPath(file.path) === path)?.path ?? path)
        : null;
      patchActive((current) => {
        const pane = current.panes[target];
        if (!pane || (current.activePane === target && pane.activeFile === resolvedActive)) return current;
        return {
          ...current,
          panes: { ...current.panes, [target]: { ...pane, activeFile: resolvedActive } },
          activePane: target,
        };
      });
    },

    reorderFiles: (paneId, ids) => {
      const workspace = get().workspaces[activeIndex(get())];
      const pane = workspace.panes[paneId];
      if (!pane) return;
      const byPath = new Map(pane.files.map((file) => [file.path, file]));
      const files: OpenFile[] = [];
      const seen = new Set<string>();
      for (const id of ids) {
        const file = byPath.get(id);
        if (!file || seen.has(id)) continue;
        seen.add(id);
        files.push(file);
      }
      for (const file of pane.files) if (!seen.has(file.path)) files.push(file);
      patchActive((current) => ({ ...current, panes: { ...current.panes, [paneId]: { ...pane, files } } }));
    },

    movePane: (fromId, toId, edge) => {
      const state = get();
      const index = activeIndex(state);
      const current = state.workspaces[index];
      const moved = moveUnifiedLayout(state.workbenchLayout, current.layout, fromId, toId, edge);
      if (moved.workbenchLayout !== state.workbenchLayout) {
        writeWorkbenchLayout(moved.workbenchLayout);
        const terminalMovedToStage =
          fromId === WORKBENCH_PANELS.terminal.id && (toId === STAGE_PANE_ID || !isWorkbenchLeafId(toId));
        if (terminalMovedToStage) write("orbit.terminal.position", edge);
        set({
          workbenchLayout: moved.workbenchLayout,
          ...(terminalMovedToStage ? { terminalPosition: edge } : {}),
        });
        return;
      }
      if (moved.stageLayout !== current.layout) {
        patchActive((workspace) => ({
          ...workspace,
          layout: moved.stageLayout,
          activePane: fromId,
        }));
      }
    },

    moveFileToPane: (rawPath, fromPane, toPane, index) => {
      const path = normalizeFileTabPath(rawPath);
      const state = get();
      const workspace = state.workspaces[activeIndex(state)];
      if (fromPane === toPane) return;
      const target = workspace.panes[toPane];
      const file = workspace.panes[fromPane]?.files.find((item) => normalizeFileTabPath(item.path) === path);
      if (!target || !file) return;
      const detached = detachFile(workspace, path);
      if (!detached) return;
      const pane = detached.panes[toPane] ?? target;
      const files = [...pane.files];
      files.splice(index == null ? files.length : Math.max(0, Math.min(files.length, index)), 0, file);
      patchActive(() => ({
        ...detached,
        panes: { ...detached.panes, [toPane]: { files, activeFile: file.path } },
        activePane: toPane,
      }));
    },

    openFileInNewPane: (rawPath, targetPane, edge) => {
      const path = normalizeFileTabPath(rawPath);
      const state = get();
      const workspace = state.workspaces[activeIndex(state)];
      const entry = findFile(workspace, path);
      const source = entry ? workspace.panes[entry.paneId].files[entry.index] : null;
      // 工作区只剩唯一单文件面板时，把它拖向自身边缘不可分裂，直接保持原状，
      // 防止 `detachFile` 删空 panes 而保留旧叶引发重复叶 ID 或孤儿 activePane。
      if (
        entry &&
        entry.paneId === targetPane &&
        workspace.panes[entry.paneId].files.length === 1 &&
        leafIds(workspace.layout).length === 1
      ) {
        return;
      }
      const detached = detachFile(workspace, path) ?? workspace;
      const leavesAfterDetach = leafIds(detached.layout);
      const anchorPane = leavesAfterDetach.includes(targetPane)
        ? targetPane
        : leavesAfterDetach.includes(detached.activePane)
          ? detached.activePane
          : firstLeafId(detached.layout);
      const occupied: Record<string, unknown> = { ...detached.panes };
      for (const leafId of leavesAfterDetach) occupied[leafId] = true;
      const paneId = nextEditorPaneId(occupied as typeof detached.panes);
      const nextFile = source ?? { path, name: fileName(path), preview: false };
      patchActive(
        () => ({
          ...detached,
          layout: placeNewPane(detached.layout, anchorPane, paneId, edge),
          panes: {
            ...detached.panes,
            [paneId]: {
              files: [nextFile],
              activeFile: nextFile.path,
            },
          },
          activePane: paneId,
        }),
        { entering: { ...state.entering, [paneId]: edge } },
      );
    },

    closePane: (paneId) => {
      const kind = workbenchPanelKind(paneId);
      if (kind) {
        get().closeWorkbenchPanel(kind);
        return;
      }
      const workspace = get().workspaces[activeIndex(get())];
      const session = Boolean(workspace.sessions[paneId]);
      if (!session && !workspace.panes[paneId]) return;
      // 文件面板可以独占工作区；只保留最后一个可见面板。
      const layout = removePane(workspace.layout, paneId);
      if (!layout) return;
      patchActive((current) => {
        const panes = { ...current.panes };
        delete panes[paneId];
        const sessions = { ...current.sessions };
        delete sessions[paneId];
        const connectionId = session && current.connectionId === current.sessions[paneId].connectionId
          ? Object.values(sessions)[0]?.connectionId ?? ""
          : current.connectionId;
        return {
          ...current,
          layout,
          panes,
          sessions,
          connectionId,
          activePane: current.activePane === paneId
            ? (siblingLeafId(current.layout, paneId) ?? firstLeafId(layout))
            : current.activePane,
        };
      });
    },

    restoreHomeSessionPane: () => {
      const state = get();
      const home = state.workspaces.find((workspace) => workspace.id === HOME_WORKSPACE_ID);
      if (!home || home.sessions[CHAT_PANE_ID]) return;
      // 只剩悬挂的文件叶子（panes 已被删空）时直接回到单会话面板，
      // 否则会在首页旁边留一块空的黑面板。
      const hasPanes = Object.keys(home.panes).length > 0;
      set({ workspaces: state.workspaces.map((workspace) => workspace !== home ? workspace : {
        ...home,
        layout: hasPanes ? placeNewPane(home.layout, home.activePane, CHAT_PANE_ID, "bottom") : leaf(CHAT_PANE_ID),
        sessions: { ...home.sessions, [CHAT_PANE_ID]: { connectionId: "" } },
        activePane: CHAT_PANE_ID,
      }) });
    },

    clearEntering: (paneId) => {
      const state = get();
      if (!(paneId in state.entering)) return;
      const entering = { ...state.entering };
      delete entering[paneId];
      set({ entering });
    },

    setSplitRatio: (splitId, index, ratio) => {
      patchActive((current) => ({ ...current, layout: setSplitRatioLayout(current.layout, splitId, index, ratio) }));
    },
  };
});

/** The workspace the shell is showing. */
export function useActiveWorkspace<T>(selector: (workspace: WorkspaceTab) => T): T {
  return useShell((state) => selector(state.workspaces[activeIndex(state)]));
}

if (typeof window !== "undefined") {
  // 另一个窗口（或 WebView 存储被清理后）改了已关闭会话列表：跟着重读。
  window.addEventListener("storage", (event) => {
    if (!event.key || event.key === CLOSED_TITLE_SESSIONS_KEY) {
      useShell.setState({ closedTitleSessions: readClosedTitleSessions() });
    }
  });
}
