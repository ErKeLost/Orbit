import { normalizeProjectPath } from "../../lib/projects";
import { owningProject } from "../../lib/worktree-projects";
import {
  firstLeafId,
  leaf,
  leafIds,
  movePane,
  removePane,
  siblingLeafId,
  type LayoutNode,
  type PaneEdge,
} from "./paneLayout";

/**
 * Pure shell model: the workspace-tab / pane-tree shapes and the functions that
 * transform them. No zustand, no pi, no DOM — `shellStore.ts` owns the mutable
 * state and calls into this file, so the layout rules can be tested or reused
 * on their own.
 */
export type SidebarTab = "sessions" | "files" | "changes";
export type CollapsedRailMode = "compact" | "hidden";
export type DockPosition = "bottom" | "top" | "left" | "right";
export type SubagentTabInfo = {
  /** Workflow id + phase index when opened from `run_workflow` (keeps tab bound from pending -> running -> completed). */
  workflowId?: string;
  phaseIndex?: number;
  /** Live runtime id for `gui-agent-stream`, steer, and interrupt. */
  agentId?: string;
  /** Display name (e.g. `architect`, `security_reviewer`). */
  name: string;
  role?: string;
  model?: string;
  /** Real Pi `.jsonl` session file on disk. */
  sessionPath?: string;
  cwd?: string;
  /** Owning parent session connection id. */
  connectionId?: string;
  worktreeBranch?: string;
  worktreePath?: string;
  status?: "pending" | "running" | "queued" | "completed" | "failed" | "aborted" | "unknown";
  summary?: string;
  output?: string;
  error?: string;
  startedAt?: number;
  endedAt?: number;
};
export type OpenFile = { path: string; name: string; preview: boolean; /** Set on a diff tab: the working-tree comparison it shows. */ diff?: "staged" | "unstaged"; /**
   * Set on an all-changes review tab: every staged/unstaged file in one view.
   * The path is synthetic (`changes:<kind>`); there is no real file behind it.
   */ changes?: true; /**
   * Set on a commit review tab: one historical commit's files and diffs.
   * The path is synthetic (`commit:<sha>`).
   */ commit?: { sha: string; shortSha: string; subject: string }; /**
 * Set on a turn-diff tab: what one conversation turn did to this (real) file.
 * The key looks up a snapshot taken when the tab was opened
 * (`features/chat/turnDiffTab`), so the tab keeps showing that turn even after
 * the conversation moves on or the change is committed.
 */ turn?: string; /**
   * Set on a subagent panel tab: displays a subagent's live stream and real Pi
   * JSONL transcript right beside the parent session without switching tabs.
   * The path is synthetic (`subagent:<key>`).
   */ subagent?: SubagentTabInfo; /**
   * Known on a folder opened from the tree or a listing, so the pane does not
   * have to ask the disk before it knows not to read a directory as text.
   * `lib/path-meta` stays the authority; this only avoids the first round trip.
   */ isDir?: boolean };
export type PaneState = { files: OpenFile[]; activeFile: string | null };

/** The path prefix that marks a tab as a browser page rather than a file. */
const BROWSER_PATH_PREFIX = "browser:";

export function isBrowserPath(path: string): boolean {
  return path.startsWith(BROWSER_PATH_PREFIX);
}

/**
 * A browser tab: one session's page, not a file in a pane.
 *
 * The column is the window's, but what it shows is per session tab: a page
 * opened in one session's conversation is that session's business, and
 * switching to another session swaps the strip for that session's pages (or
 * closes the column when it has none). Native views outlive the strip — a page
 * of a session that is not in front keeps its scroll, forms and login, hidden —
 * and only a closed tab reaches `browser_view_reconcile`. A synthetic path
 * (`browser:<id>`) is the identity the native view is keyed by
 * (`browser_view.rs`).
 *
 * `agent` marks a page a browser run has temporarily claimed. The claim is
 * released when the run ends; the page remains available for the user and the
 * next run can reuse it without destroying its history.
 */
export type BrowserTabInfo = {
  path: string;
  url: string;
  title?: string;
  audioMuted?: boolean;
  /** A run currently has exclusive operation rights for this tab. */
  agent?: true;
  /**
   * A run's tab that outlived its run because only the person can continue
   * there (a sign-in wall, a checkout). It is the column's tab now: links land
   * in it and the user drives it. Only one is kept.
   */
  handoff?: true;
  /**
   * The session tab (`WorkspaceTab.id`) whose column shows this page. Absent
   * while a restored page waits for its session to be opened.
   */
  session?: string;
  /**
   * The Pi session the page was opened under (the host's lease `scope`). This
   * is what survives a frontend reload: the host keeps it with the view, and the
   * page is put back in whichever tab opens that session.
   */
  scope?: string;
};

/**
 * The page that floats over the app instead of sitting in the browser column.
 *
 * It is **the same page**: a native view placed at a rectangle, and a floating
 * page is that view asked to sit somewhere else. Nothing is screenshotted,
 * mirrored or streamed a second time — which is why the floating page keeps
 * scrolling, selection, IME and its login session, and why the agent's
 * channel can keep driving it while it floats.
 *
 * The rectangle is in window-logical pixels, the same units the view is placed
 * in (`browser_view.rs`), so a floating page is exactly a second placement of
 * one view rather than a second view.
 */
export type BrowserPipState = {
  /** The tab whose page is floating (`browser:<id>`). */
  tab: string;
  /** Where it sits, in window-logical pixels. */
  x: number;
  y: number;
  width: number;
  height: number;
};

/** Every browser tab the window has open, by tab path (`browser:<id>`). */
export function browserTabPaths(tabs: BrowserTabInfo[]): string[] {
  return tabs.map((tab) => tab.path);
}

/** The pages one session tab's column shows, in strip order. */
export function sessionBrowserTabs(tabs: readonly BrowserTabInfo[], session: string): BrowserTabInfo[] {
  return tabs.filter((tab) => tab.session === session);
}

/**
 * The session tab that is on a given Pi session, by the id a run opened its
 * page under. Every session pane of the tab counts: the column is the tab's,
 * and a split pane's page belongs to the tab as much as the first pane's.
 * Nothing when no tab is on that session — a sub-agent's own session id, or a
 * session that has not been opened yet — and the caller decides what that
 * means (the active tab, or waiting).
 */
export function workspaceForScope(
  workspaces: readonly WorkspaceTab[],
  scope: string,
  sessionIdOf: (connectionId: string) => string | undefined,
): WorkspaceTab | undefined {
  return workspaces.find((workspace) =>
    [workspace.connectionId, ...Object.values(workspace.sessions).map((pane) => pane.connectionId)]
      .some((connectionId) => Boolean(connectionId) && sessionIdOf(connectionId) === scope),
  );
}

/** The session pane's leaf id; editor panes use `editor:<n>`. */
export const CHAT_PANE_ID = "chat";

/**
 * The shared workbench layout's primary slot: holds the active workspace tab's
 * own session/editor pane tree, while surrounding workbench panels (`panel:*`)
 * stay docked across session tab switches.
 */
export const STAGE_PANE_ID = "stage";

export type WorkbenchPanelKind = "inspector" | "terminal" | "browser" | "artifact";
export type WorkbenchPanelId = `panel:${WorkbenchPanelKind}`;

type WorkbenchPanelSpec = {
  kind: WorkbenchPanelKind;
  id: WorkbenchPanelId;
  label: string;
  defaultEdge: PaneEdge;
  preferredShare: { right: number; down: number };
  defaultWeight: number;
};

export const WORKBENCH_PANELS: Record<WorkbenchPanelKind, WorkbenchPanelSpec> = {
  inspector: {
    kind: "inspector",
    id: "panel:inspector",
    label: "检视栏",
    defaultEdge: "right",
    preferredShare: { right: 0.22, down: 0.30 },
    defaultWeight: 0.26,
  },
  terminal: {
    kind: "terminal",
    id: "panel:terminal",
    label: "终端",
    defaultEdge: "bottom",
    preferredShare: { right: 0.32, down: 0.28 },
    defaultWeight: 0.38,
  },
  artifact: {
    kind: "artifact",
    id: "panel:artifact",
    label: "产物",
    defaultEdge: "right",
    preferredShare: { right: 0.34, down: 0.38 },
    defaultWeight: 0.50,
  },
  browser: {
    kind: "browser",
    id: "panel:browser",
    label: "浏览器",
    defaultEdge: "right",
    preferredShare: { right: 0.38, down: 0.42 },
    defaultWeight: 0.60,
  },
};

export const WORKBENCH_LEAF_WEIGHTS: Record<string, number> = {
  [STAGE_PANE_ID]: 1,
  "panel:inspector": WORKBENCH_PANELS.inspector.defaultWeight,
  "panel:terminal": WORKBENCH_PANELS.terminal.defaultWeight,
  "panel:artifact": WORKBENCH_PANELS.artifact.defaultWeight,
  "panel:browser": WORKBENCH_PANELS.browser.defaultWeight,
};

const REQUIRED_WORKBENCH_LEAVES = [
  STAGE_PANE_ID,
  WORKBENCH_PANELS.inspector.id,
  WORKBENCH_PANELS.terminal.id,
  WORKBENCH_PANELS.artifact.id,
  WORKBENCH_PANELS.browser.id,
] as const;

export function workbenchPanelId(kind: WorkbenchPanelKind): WorkbenchPanelId {
  return WORKBENCH_PANELS[kind].id;
}

export function workbenchPanelKind(id: string): WorkbenchPanelKind | null {
  if (id === "panel:inspector") return "inspector";
  if (id === "panel:terminal") return "terminal";
  if (id === "panel:browser") return "browser";
  if (id === "panel:artifact") return "artifact";
  return null;
}

export function isWorkbenchPanelId(id: string): id is WorkbenchPanelId {
  return workbenchPanelKind(id) !== null;
}

export function isWorkbenchLeafId(id: string): boolean {
  return id === STAGE_PANE_ID || isWorkbenchPanelId(id);
}

export function defaultWorkbenchLayout(terminalPosition: DockPosition = "bottom"): LayoutNode {
  const terminalLeaf = leaf(WORKBENCH_PANELS.terminal.id);
  const stageLeaf = leaf(STAGE_PANE_ID);
  const mainGroup: LayoutNode =
    terminalPosition === "top"
      ? { type: "split", id: "wb-main", dir: "down", children: [terminalLeaf, stageLeaf], sizes: [0.28, 0.72] }
      : terminalPosition === "left"
        ? { type: "split", id: "wb-main", dir: "right", children: [terminalLeaf, stageLeaf], sizes: [0.32, 0.68] }
        : terminalPosition === "right"
          ? { type: "split", id: "wb-main", dir: "right", children: [stageLeaf, terminalLeaf], sizes: [0.68, 0.32] }
          : { type: "split", id: "wb-main", dir: "down", children: [stageLeaf, terminalLeaf], sizes: [0.72, 0.28] };

  const weights = [1, WORKBENCH_PANELS.inspector.defaultWeight, WORKBENCH_PANELS.artifact.defaultWeight, WORKBENCH_PANELS.browser.defaultWeight];
  const total = weights.reduce((sum, w) => sum + w, 0);
  return {
    type: "split",
    id: "wb-root",
    dir: "right",
    children: [
      mainGroup,
      leaf(WORKBENCH_PANELS.inspector.id),
      leaf(WORKBENCH_PANELS.artifact.id),
      leaf(WORKBENCH_PANELS.browser.id),
    ],
    sizes: weights.map((w) => w / total),
  };
}

function isValidLayoutShape(node: unknown): node is LayoutNode {
  if (!node || typeof node !== "object") return false;
  const record = node as Record<string, unknown>;
  if (record.type === "leaf") return typeof record.id === "string" && record.id.length > 0;
  if (record.type !== "split") return false;
  if (typeof record.id !== "string" || (record.dir !== "right" && record.dir !== "down")) return false;
  if (!Array.isArray(record.children) || !Array.isArray(record.sizes)) return false;
  if (record.children.length < 2 || record.children.length !== record.sizes.length) return false;
  const total = record.sizes.reduce<number>((sum, n) => (typeof n === "number" && Number.isFinite(n) && n > 0 ? sum + n : NaN), 0);
  if (!Number.isFinite(total) || total <= 0) return false;
  return record.children.every(isValidLayoutShape);
}

export function parseWorkbenchLayout(raw: string | null, terminalPosition: DockPosition = "bottom"): LayoutNode {
  if (!raw) return defaultWorkbenchLayout(terminalPosition);
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isValidLayoutShape(parsed)) return defaultWorkbenchLayout(terminalPosition);
    const ids = leafIds(parsed);
    if (ids.length !== REQUIRED_WORKBENCH_LEAVES.length) return defaultWorkbenchLayout(terminalPosition);
    const unique = new Set(ids);
    if (unique.size !== REQUIRED_WORKBENCH_LEAVES.length) return defaultWorkbenchLayout(terminalPosition);
    for (const required of REQUIRED_WORKBENCH_LEAVES) {
      if (!unique.has(required)) return defaultWorkbenchLayout(terminalPosition);
    }
    return parsed;
  } catch {
    return defaultWorkbenchLayout(terminalPosition);
  }
}

/**
 * Unified drag-and-drop across workbench panels (`panel:*` / `stage`) and
 * per-tab stage panes (`chat` / `session:*` / `editor:*`).
 */
export function moveUnifiedLayout(
  workbenchLayout: LayoutNode,
  stageLayout: LayoutNode,
  fromId: string,
  toId: string,
  edge: PaneEdge,
): { workbenchLayout: LayoutNode; stageLayout: LayoutNode } {
  if (fromId === toId) return { workbenchLayout, stageLayout };
  const fromWorkbench = isWorkbenchLeafId(fromId);
  const toWorkbench = isWorkbenchLeafId(toId);
  if (!fromWorkbench && !toWorkbench) {
    return { workbenchLayout, stageLayout: movePane(stageLayout, fromId, toId, edge) };
  }
  const source = fromWorkbench ? fromId : STAGE_PANE_ID;
  const target = toWorkbench ? toId : STAGE_PANE_ID;
  if (source === target) return { workbenchLayout, stageLayout };
  const axis = edge === "left" || edge === "right" ? "right" : "down";
  const fromKind = workbenchPanelKind(source);
  const toKind = workbenchPanelKind(target);
  const share =
    fromKind && target === STAGE_PANE_ID
      ? WORKBENCH_PANELS[fromKind].preferredShare[axis]
      : source === STAGE_PANE_ID && toKind
        ? 1 - WORKBENCH_PANELS[toKind].preferredShare[axis]
        : undefined;
  return {
    workbenchLayout: movePane(workbenchLayout, source, target, edge, share),
    stageLayout,
  };
}

/** 一个终端标签的持久部分：PTY 进程本身不持久，重开后重新起。 */
export type TerminalTabInfo = {
  id: string;
  label: string;
  cwd: string;
  pi?: { resumeArgs?: string[] };
};

export type WorkspaceTab = {
  id: string;
  cwd: string;
  /** Pi RPC process bound to this workspace (empty until it is opened). */
  connectionId: string;
  /**
   * The session file this tab shows. Outlives the process: a hibernated tab (its
   * connection reclaimed, or restored after a restart) is revived from it.
   */
  sessionPath?: string;
  /** Last known session title, for the tab label while it has no live process. */
  title?: string;
  layout: LayoutNode;
  panes: Record<string, PaneState>;
  /** Session panes: leaf id → the connection that pane shows (Orbit leaves). */
  sessions: Record<string, { connectionId: string }>;
  activePane: string;
  /** 本会话自己的终端列表；切走再切回，PTY 还在。缺省视为空列表。 */
  terminalTabs?: TerminalTabInfo[];
  activeTerminalId?: string | null;
};

/** Index into `workspaces` of the active surface; 0 when it is missing. */
export function activeIndex(state: { workspaces: WorkspaceTab[]; activeWorkspaceId: string }): number {
  const index = state.workspaces.findIndex((workspace) => workspace.id === state.activeWorkspaceId);
  return index < 0 ? 0 : index;
}

export function fileName(path: string) {
  return path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;
}

export function newWorkspaceId() {
  return `ws-${crypto.randomUUID().slice(0, 8)}`;
}

export function newWorkspaceTab(cwd: string, connectionId = ""): WorkspaceTab {
  return {
    id: newWorkspaceId(),
    cwd,
    connectionId,
    layout: leaf(CHAT_PANE_ID),
    panes: {},
    sessions: { [CHAT_PANE_ID]: { connectionId } },
    activePane: CHAT_PANE_ID,
  };
}

/**
 * The hidden 「新会话」工作区：没有 pi 进程的 tab，只在所有标签页关掉之后
 * 撑起首页（EmptySession）。它有自己的连接，由 `use-workspace-tabs.show` 开成
 * 一个全新的空会话，所以它永远不是某个旧会话的副本。
 */
export const HOME_WORKSPACE_ID = "home";

export function newHomeWorkspace(cwd: string): WorkspaceTab {
  return { ...newWorkspaceTab(cwd), id: HOME_WORKSPACE_ID };
}

export function isHomeWorkspace(workspace: WorkspaceTab | undefined): boolean {
  return workspace?.id === HOME_WORKSPACE_ID;
}

/** 统一分隔符、去尾斜杠、统一 Windows 盘符大小写后再比。 */
function sameProjectCwd(left: string, right: string): boolean {
  return normalizeProjectPath(left) === normalizeProjectPath(right);
}

/** Normalize real filesystem paths for editor tabs while leaving synthetic review/browser/subagent ids intact. */
export function normalizeFileTabPath(path: string): string {
  if (!path || /^(?:browser|changes|commit|subagent):/.test(path)) return path;
  return normalizeProjectPath(path);
}

/**
 * header 里的标签页是挂项目的：只返回当前项目的会话标签页，首页永远不是标签页。
 *
 * 其它项目的会话不会被删，也不影响它们后台继续跑；只是不出现在这个项目的条里，
 * 切回那个项目时再整套换回来（见 `activeByProject`）。
 */
export function projectWorkspaceTabs(workspaces: WorkspaceTab[], cwd: string): WorkspaceTab[] {
  return workspaces.filter(
    (workspace) => !isHomeWorkspace(workspace) && (!cwd || sameProjectCwd(owningProject(workspace.cwd), owningProject(cwd))),
  );
}

/** Next free session pane id; the first one is always `chat`. */
export function nextSessionPaneId(sessions: Record<string, { connectionId: string }>) {
  let n = Object.keys(sessions).length;
  while (sessions[`session:${n}`]) n += 1;
  return `session:${n}`;
}

/** 标签页一律插在首页前面，首页永远排在最后。 */
export function insertTab(workspaces: WorkspaceTab[], tab: WorkspaceTab): WorkspaceTab[] {
  const home = workspaces.findIndex((workspace) => workspace.id === HOME_WORKSPACE_ID);
  const next = [...workspaces];
  next.splice(home < 0 ? next.length : home, 0, tab);
  return next;
}

export function findFile(workspace: WorkspaceTab, path: string) {
  const target = normalizeFileTabPath(path);
  for (const [paneId, pane] of Object.entries(workspace.panes)) {
    const index = pane.files.findIndex((file) => normalizeFileTabPath(file.path) === target);
    if (index >= 0) return { paneId, index };
  }
  return null;
}

export function nextEditorPaneId(panes: Record<string, PaneState>) {
  let n = Object.keys(panes).length + 1;
  while (panes[`editor:${n}`]) n += 1;
  return `editor:${n}`;
}

/** Take a file out of its pane; the pane closes when it was its last tab. */
export function detachFile(workspace: WorkspaceTab, path: string): WorkspaceTab | null {
  const target = normalizeFileTabPath(path);
  const found = findFile(workspace, target);
  if (!found) return null;
  const pane = workspace.panes[found.paneId];
  const files = pane.files.filter((file) => normalizeFileTabPath(file.path) !== target);
  const activeWasTarget = pane.activeFile != null && normalizeFileTabPath(pane.activeFile) === target;
  const activeFile = activeWasTarget ? (files.at(-1)?.path ?? null) : pane.activeFile;
  if (files.length > 0) {
    return { ...workspace, panes: { ...workspace.panes, [found.paneId]: { files, activeFile } } };
  }
  const panes = { ...workspace.panes };
  delete panes[found.paneId];
  const layout = removePane(workspace.layout, found.paneId) ?? workspace.layout;
  const activePane = workspace.activePane === found.paneId
    ? (siblingLeafId(workspace.layout, found.paneId) ?? firstLeafId(layout))
    : workspace.activePane;
  return { ...workspace, layout, panes, activePane };
}
