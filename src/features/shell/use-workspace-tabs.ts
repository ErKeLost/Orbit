import { useEffect } from "react";
import { emptyTranscript, transcriptLoading, type Session } from "../../lib/protocol";
import { isQueuedPreview } from "../../lib/protocol/grouping";
import { isSessionBusy, useWorkspace, type WorkspaceMode } from "../../lib/store";
import { invoke } from "../../lib/native";
import { normalizeProjectPath, sessionPathKey } from "../../lib/projects";
import { isLegacyShadowWorktreePath, isManagedWorktree, owningProject, rememberWorktreeProjects } from "../../lib/worktree-projects";
import { useArchivedSessionPaths } from "../../lib/session-archive";
import {
  cachedPreviewTranscript,
  changeSession,
  connect,
  closeWorkspaceConnection,
  connectionCwd,
  connectionOwningSession,
  connectionSnapshot,
  focusWorkspaceConnection,
  forgetPersistedSession,
  hasWorkspaceConnection,
  isConnectionHandoff,
  isClosingConnection,
  isSessionReplacing,
  mobileRuntime,
  openWorkspaceConnection,
  patchConnectionSnapshot,
  primeConnectionSnapshot,
  report,
  restoreProjectRoute,
  setDesktopScope,
  whenConnectionClosed,
  sendPrompt,
  retireSession,
  sessionStamp,
  syncConfiguredProjectRoots,
  transcriptOwner,
  firstUserTitle,
  workspaceConnectionIds,
  type Snapshot,
} from "../../lib/rpc";
import { CHAT_PANE_ID, HOME_WORKSPACE_ID, isHomeWorkspace, projectWorkspaceTabs, useShell, type WorkspaceTab } from "./shellStore";
import { createTabTransitions } from "./tab-transitions";
import { removeSessionViews } from "./sessions/session-views";
import { perfSpan } from "../../lib/perf-monitor";

/**
 * 切换期间的登记表：正在显示的面（`工作区:范围` 去重）、正在启动的连接（target
 * 去重）、正在被放弃的连接。为什么需要这三件事、以及它们各自的生命周期，写在
 * `tab-transitions.ts` 里；这里只用一个进程级单例。
 */
const transitions = createTabTransitions();

/**
 * 这个面还是不是用户正在看的那个。
 *
 * 初始化会先把首页连接拉起来（起 pi 进程，常常要一两秒）。用户这期间点开侧栏里的会话后，
 * 那次还没跑完的 `show(首页)` 不能再 `activate` / `focus`：它会把全局投影写回空的新会话，
 * 效果层再把当前标签改绑到那条连接上，看起来就是「点进去又回到首页」。
 */
function surfaceStillCurrent(id: string, cwd: string): boolean {
  const shell = useShell.getState();
  if (shell.activeWorkspaceId !== id) return false;
  const current = shell.workspaces.find((item) => item.id === id);
  return Boolean(current && normalizeProjectPath(current.cwd) === normalizeProjectPath(cwd));
}

/** 两个路径是不是同一个项目（尾部斜杠、符号链接的写法差别不算）。 */
const sameProject = (left: string | null | undefined, right: string | null | undefined): boolean =>
  Boolean(left && right) && normalizeProjectPath(left!) === normalizeProjectPath(right!);

/**
 * 标签页的 cwd 能不能跟着全局投影走。
 *
 * 能跟的只有两种：它没绑连接、或绑的那条已经不在了（休眠标签页、刚被关掉）；或者绑着的
 * 连接本来就在这个范围里（只是写法不同）。绑着一条**别的项目**的活连接时不能跟：全局投影
 * 会被 `connect()`（收起侧栏点项目、手机端加项目、provider 切换）直接切到另一个项目，
 * 那不是这个标签页换范围 —— 把它的 cwd 改掉，下一次 `show` 就会拿它的连接 id 去 `pi_connect`
 * 另一个目录（Rust 先 stop_project，正在跑的会话就此被杀），再去打开另一个项目的会话文件。
 */
export function tabMayFollowScope(workspace: Pick<WorkspaceTab, "connectionId"> & Partial<Pick<WorkspaceTab, "cwd" | "sessionPath">>, cwd: string): boolean {
  // Never overwrite a managed worktree tab's cwd or a tab anchored to a real session file
  // when global scope transiently changes (e.g. during `selectProject` before `show` finishes).
  if (workspace.cwd && isManagedWorktree(workspace.cwd)) return false;
  if (workspace.sessionPath) return false;
  const bound = workspace.connectionId;
  if (!bound || !hasWorkspaceConnection(bound)) return true;
  return sameProject(connectionCwd(bound), cwd);
}

/**
 * 这条连接上是否已经有一个真实会话：有正文，或者正在跑/压缩。
 *
 * 切面（换标签、换范围）时用它来区分「空首页」和「用户真的在用的一条会话」——
 * 后者绝不能被静默收掉。
 */
function connectionHasWork(id: string): boolean {
  const snapshot = connectionSnapshot(id);
  if (!snapshot) return false;
  return isSessionBusy(snapshot) || snapshot.dialogs.length > 0
    || snapshot.transcript.messages.length > 0 || (snapshot.state?.messageCount ?? 0) > 0;
}

function sessionHasConversation(snapshot: Snapshot): boolean {
  return (snapshot.state?.messageCount ?? 0) > 0 || snapshot.transcript.messages.some(item =>
    (item.message.role === "user" || item.message.role === "assistant") && !isQueuedPreview(item));
}

/** Pi assigns a sessionFile before it writes the first message to disk. */
function sessionPathWithHistory(snapshot: Snapshot | null): string | undefined {
  return snapshot?.state?.sessionFile && sessionHasConversation(snapshot) ? snapshot.state.sessionFile : undefined;
}

function workspaceSessionPath(workspace: WorkspaceTab) {
  return sessionPathWithHistory(connectionSnapshot(workspace.connectionId)) ?? workspace.sessionPath;
}

function isArchivedWorkspace(workspace: WorkspaceTab) {
  const path = workspaceSessionPath(workspace);
  return Boolean(path && useArchivedSessionPaths.getState().has(normalizeProjectPath(path)));
}

function isSingleChatTab(workspace: WorkspaceTab): boolean {
  return workspace.layout.type === "leaf" && workspace.layout.id === CHAT_PANE_ID
    && !useShell.getState().browserTabs.some(tab => tab.session === workspace.id);
}

function isDetachedEmptyTab(workspace: WorkspaceTab): boolean {
  const { connectionId, sessionPath } = workspace;
  return !isHomeWorkspace(workspace) && isSingleChatTab(workspace) && !sessionPath
    && !hasWorkspaceConnection(connectionId) && !transitions.isStarting(connectionId)
    && !sessionPathWithHistory(connectionSnapshot(connectionId));
}

/**
 * 除了 `exceptWorkspaceId` 之外，还有没有别的标签页 / 会话面板引用这条连接。
 * 被引用就说明它仍是某个在屏幕上（或后台标签里）的会话，不能关。
 */
function connectionInUseElsewhere(id: string, exceptWorkspaceId?: string): boolean {
  if (!id) return false;
  return useShell.getState().workspaces.some((workspace) =>
    workspace.id !== exceptWorkspaceId
    && (workspace.connectionId === id
      || Object.values(workspace.sessions).some((session) => session.connectionId === id)));
}

/**
 * 关掉一条已经没有任何面在用的连接；对账立刻知道它已经被放弃，不会再收养。
 *
 * 为什么必须「先标记、后关」：`closeConnection` 只有会话空闲时才同步从
 * `connections` 里消失；会话还在跑/压缩时它先 `clear_queue` + `abort`（最长 60s），
 * 这期间连接仍然是「活着的孤儿」。对账（`reconcileOrphans`）救的是真正的孤儿，
 * 但它分不清「没人要了」和「正在关」—— 不标记的话每次关标签页都会再把同一条
 * 连接收养回一个新标签页，表现就是标签页关不完。
 */
function retireConnection(id: string, message: string): Promise<void> {
  if (!id) return Promise.resolve();
  transitions.markClosing(id);
  // 解除标记必须跟着关闭本身走：关闭失败、abort 超时都要解开，否则这条连接
  // 既关不掉、也不会再被收养。
  return closeWorkspaceConnection(id, message)
    .catch(() => undefined)
    .finally(() => transitions.unmarkClosing(id));
}

/**
 * The shell's one way to put a surface on screen.
 *
 * A *surface* is either the 首页 (a fresh, tab-less session on the current
 * scope) or a workspace tab. Everything that used to special-case “open the
 * home page” — the `+` button, closing the last tab, the project picker —
 * funnels through `show`, so there is a single place that decides which
 * connection a surface runs on.
 */
async function show(id: string) {
  const shell = useShell.getState();
  const workspace = shell.workspaces.find((item) => item.id === id);
  // 范围还没确定（bootstrap 之前）时不启动进程，否则会拿空 cwd 去连。
  if (!workspace || !workspace.cwd) return;
  if (isDetachedEmptyTab(workspace)) {
    await close(id);
    return;
  }
  // Select on every click, including a return to a tab whose worker is still starting.
  // 离开首页前先把首页处理掉：它已经是某个真实会话（有正文或正在工作）就把它
  // 升格成标签页，让那个会话继续留在后台；只有完全空着的首页才收掉连接。
  // 绝不能因为「切到别的会话」就掐掉一个正在工作的会话——每个会话都要能后台跑。
  if (shell.activeWorkspaceId === HOME_WORKSPACE_ID && !isHomeWorkspace(workspace)) {
    const previousHome = shell.workspaces.find((item) => item.id === HOME_WORKSPACE_ID);
    const previousHomeConnection = previousHome?.connectionId ?? "";
    if (previousHomeConnection && connectionHasWork(previousHomeConnection)) {
      shell.promoteHomeWorkspace();
    } else if (previousHomeConnection) {
      shell.bindWorkspaceConnection(HOME_WORKSPACE_ID, "");
      void retireConnection(previousHomeConnection, "首页已关闭");
    }
  }
  if (shell.activeWorkspaceId !== id) shell.activateWorkspace(id);
  // The home id survives a scope change. A later visit to the same path with a
  // fresh binding must start its own worker (A → B → A during cold start).
  const target = workspace.connectionId || `${workspace.cwd}#${crypto.randomUUID()}`;
  const key = `${id}:${normalizeProjectPath(workspace.cwd)}:${target}`;
  const pending = transitions.inFlightShow(key);
  if (pending) {
    if (workspace.connectionId && !isClosingConnection(workspace.connectionId) && useWorkspace.getState().connectionId !== workspace.connectionId) {
      focusWorkspaceConnection(workspace.connectionId, workspace.cwd);
    }
    return pending;
  }
  // 切标签 / 切会话 / 切项目都从这里进：量整条路径（含挂载会话面、读历史、
  // 起 pi 进程），HUD 的「最近操作」里能直接看到哪一步慢。
  const span = perfSpan("switch-surface", workspace.cwd.split(/[\\/]/).filter(Boolean).at(-1));
  try {
    // 同一帧里重复显示同一个面 → 同一份 in-flight promise，不会白起两条 pi 进程。
    return await transitions.show(key, () => runShow(id, workspace.cwd, target));
  } finally {
    span.end();
  }
}

async function runShow(id: string, cwd: string, requestedTarget: string) {
  const shell = useShell.getState();
  const workspace = shell.workspaces.find((item) => item.id === id);
  // 等连接起来时这个面可能已经被切到别的范围了；旧的那次直接作废，别回写。
  if (!workspace || !workspace.cwd || normalizeProjectPath(workspace.cwd) !== normalizeProjectPath(cwd)) return;
  // 这条连接正在被关（用户刚关了它的标签页、或范围切换把它换掉了）：关完可能用户又要它 ——
  // 等它落地再按休眠标签页复活，而不是现在就起一个进程去写它还没写完的会话文件。
  const closing = workspace.connectionId ? whenConnectionClosed(workspace.connectionId) : undefined;
  if (closing) {
    await closing.catch(() => undefined);
    if (!surfaceStillCurrent(id, workspace.cwd)) return;
  }
  if (transitions.isClosing(workspace.connectionId)) return;

  if (Object.keys(workspace.sessions).length === 0) {
    setDesktopScope(workspace.cwd, sameProject(workspace.cwd, useWorkspace.getState().homeDir) ? "home" : "project");
    useWorkspace.getState().set({ connectionId: "" });
    return;
  }

  const bound = workspace.connectionId;
  const live = Boolean(bound) && hasWorkspaceConnection(bound);
  const liveCwd = live ? connectionCwd(bound) : null;
  if (sameProject(liveCwd, workspace.cwd)) {
    focusWorkspaceConnection(bound, workspace.cwd);
    return;
  }
  // 休眠标签页复活：连接已经被预算回收，但有 sessionPath，按它接回原会话。
  //
  // 绑着的连接活着、却在别的项目里（标签页被改过范围）：绝不能拿它的 id 再 `pi_connect`。
  // Rust 侧对同一个 id 会先 `stop_project` —— 它正在跑的会话被杀 —— 再在这个目录里去打开
  // 那个项目的会话文件（pi 只检查目录存在）。给这个标签页一条全新的连接，旧的留给对账收养。
  const foreignLive = live;
  // 它记的 sessionPath 若就是那条外来连接的会话，也不是这个范围的，不能拿来复活。
  const rememberedPath = workspace.sessionPath ?? sessionPathWithHistory(connectionSnapshot(bound));
  const revivePath = foreignLive && sameProject(connectionSnapshot(bound)?.state?.sessionFile, rememberedPath) ? undefined : rememberedPath;
  // 它记的会话此刻已经活在别的连接上（swap 的进程没起来、标签页还指着死掉的 id；或别的入口
  // 刚把它打开）：直接用那条连接，别再起一个进程去写同一个会话文件。
  const reviveOwner = revivePath ? connectionOwningSession(revivePath) : "";
  if (reviveOwner && reviveOwner !== bound) {
    shell.bindWorkspaceConnection(id, reviveOwner);
    primeConnectionSnapshot(reviveOwner);
    focusWorkspaceConnection(reviveOwner, connectionCwd(reviveOwner) ?? workspace.cwd);
    return;
  }
  const stale = live ? bound : "";
  const cached = revivePath ? cachedPreviewTranscript(revivePath) : undefined;
  // 首页和标签页用同一套规则：能复用就复用，否则开一条新的。用随机 id 而不是
  // 固定 `<cwd>#home`，避免首页被升格成标签页后，新首页和它抢同一个连接。
  const target = foreignLive ? `${workspace.cwd}#${crypto.randomUUID()}` : requestedTarget;

  // 同一个 target 已经在被别人拉起：只聚焦，等它连上，不再起第二条进程。
  const pending = transitions.pendingStart(target);
  if (pending) {
    if (surfaceStillCurrent(id, workspace.cwd)) focusWorkspaceConnection(target, workspace.cwd);
    await pending;
    if (surfaceStillCurrent(id, workspace.cwd) && useWorkspace.getState().connectionId !== target) focusWorkspaceConnection(target, workspace.cwd);
    return;
  }
  primeConnectionSnapshot(target);
  if (cached) {
    patchConnectionSnapshot(target, { connection: "connecting", transcript: cached }, revivePath);
  } else if (revivePath) {
    // 复活的旧标签页未命中缓存时先标 loading，避免切换瞬间闪出 EmptySession 首页。
    patchConnectionSnapshot(target, { connection: "connecting", transcript: transcriptLoading(emptyTranscript(), true) });
  }
  shell.bindWorkspaceConnection(id, target);
  // 新建/首页的空快照不需要骨架屏；复活的旧标签页才走骨架屏，避免先闪旧内容。
  const empty = (connectionSnapshot(target)?.transcript.messages.length ?? 0) === 0;
  // 手机端回来的是电脑端真实那条连接的 id（本地编的 `<cwd>#<uuid>` 电脑端不认），
  // 标签页跟着改绑过去，否则下一次点这个面又会拿一个不存在的 id 去 attach。
  let connectionId = target;
  const task = openWorkspaceConnection(
    workspace.cwd,
    target,
    revivePath
      // 复活的旧标签页只有拿到正文缓存才 keepTranscript；否则该走骨架屏，
      // 不能让空 transcript 先渲染成首页。
      ? { sessionPath: revivePath, ...(cached ? { keepTranscript: true } : {}) }
      : empty ? { keepTranscript: true } : undefined,
    () => {
      const current = useShell.getState();
      return current.workspaces.find(item => item.id === current.activeWorkspaceId)?.connectionId === target;
    },
  ).then((actual) => {
    if (actual && actual !== target) {
      connectionId = actual;
      primeConnectionSnapshot(actual);
      // The pending connection can have moved with a promoted home tab.
      // A reused home slot must keep the connection opened for its new scope.
      const state = useShell.getState();
      const owner = state.workspaces.find(item => item.connectionId === target);
      if (owner) state.bindWorkspaceConnection(owner.id, actual);
    }
  });
  const tracked = transitions.start(target, task);
  if (surfaceStillCurrent(id, workspace.cwd)) focusWorkspaceConnection(target, workspace.cwd);
  // settle（不论成败）后 `transitions` 自动注销这条 target。
  await tracked;
  const unavailable = revivePath && await sessionOpenFellBack(connectionId, revivePath);
  const selected = useShell.getState().workspaces.find(item => item.id === id);
  if (selected?.connectionId !== connectionId) return;
  if (unavailable) {
    // The worker is online, but the requested file was never opened.
    if (isSingleChatTab(selected)) await close(id).catch(report);
    else {
      useShell.getState().bindWorkspaceConnection(id, "");
      if (useWorkspace.getState().connectionId === connectionId) useWorkspace.getState().set({ connectionId: "" });
      await retireConnection(connectionId, "无法打开原会话");
    }
    throw new Error("无法打开原会话，请从侧栏重新选择。");
  }
  // 连接起来时用户可能已经点开了别的会话，或者首页范围已经变了。这次结果只能留在
  // 这个面自己的连接上，不能再把全局投影写回去——写回去就是被弹回首页。
  if (!surfaceStillCurrent(id, workspace.cwd)) return;
  // bootstrap 不再预先建项目连接，附加 roots 跟着面上层后台同步，不挡首次渲染。
  if (useWorkspace.getState().workspaceMode === "project") {
    void syncConfiguredProjectRoots(workspace.cwd, connectionId).catch(() => undefined);
  }
  // 旧连接只有在没被别的标签页引用、也没有会话内容时才收掉；否则它就是一条要
  // 留在后台继续跑的会话。
  if (stale && stale !== target && !connectionHasWork(stale) && !connectionInUseElsewhere(stale, id)) {
    void retireConnection(stale, "已切换范围");
  }
  if (useWorkspace.getState().connectionId === connectionId) restoreProjectRoute(workspace.cwd, connectionId);
  else focusWorkspaceConnection(connectionId, workspace.cwd);
  enforceConnectionBudget();
}

/**
 * 把一个范围落在首页（也就是这个范围的新会话面）。首页上正在跑的会话先升格成
 * 标签页留在后台；旧连接没跑东西就收掉。连接由 `show` 开，这里不再单独 `connect`，
 * 否则同一范围会白起两条 pi 进程。
 */
async function showHomeScope(path: string, mode: WorkspaceMode) {
  const shell = useShell.getState();
  const home = shell.workspaces.find(isHomeWorkspace);
  if (!home) return;
  // 范围真的变了才动连接：同一个范围重复「新建会话」直接复用首页那条空连接，
  // 不再先关再开（那是白等一次 pi 进程）。
  const changed = normalizeProjectPath(home.cwd) !== normalizeProjectPath(path);
  const bound = home.connectionId;
  if (bound) {
    if (connectionHasWork(bound)) {
      // 首页其实已经是一个会话了：先升格成标签页留在后台，再开一个干净的新首页。
      shell.promoteHomeWorkspace();
    } else if (changed && !connectionInUseElsewhere(bound, HOME_WORKSPACE_ID)) {
      useShell.getState().bindWorkspaceConnection(HOME_WORKSPACE_ID, "");
      void retireConnection(bound, "已切换范围");
    }
  }
  const nextHome = useShell.getState().workspaces.find(isHomeWorkspace);
  if (!nextHome) return;
  if (changed) {
    useShell.getState().setWorkspaceCwd(nextHome.id, path);
    useShell.getState().bindWorkspaceConnection(nextHome.id, "");
  }
  setDesktopScope(path, mode);
  await show(HOME_WORKSPACE_ID);
  // 手机自己没有工作区进程：首页那条连接得由电脑端开。
  //
  // 桌面端这里故意什么都不起（`runShow` 在空首页上早退），因为「打开一个项目」
  // 在电脑上不等于「现在就起一条 pi」。但手机没有这个懒加载的余地：它切到这个
  // 项目之后，会话列表、发消息、终端全都走那条连接，没人替它开就永远是空的 ——
  // 表现就是点了项目没反应。`connect()` 在移动端会先 resolve、再让电脑端
  // `project.open`、最后 attach 并把范围写进投影。
  if (mobileRuntime() && surfaceStillCurrent(HOME_WORKSPACE_ID, path)) await connect(path, mode);
}

/**
 * 选中一个项目：header 上的会话是挂项目的，所以优先把这个项目上次的会话标签页
 * 原样带回来（复用它的连接与正文，零骨架屏、零新进程）；没有就在这个范围开一个
 * 干净的新会话首页。绝不去改别的项目正在跑的标签页。
 */
async function selectProject(path: string, mode: WorkspaceMode = "project") {
  const shell = useShell.getState();
  const key = normalizeProjectPath(path);
  // 这个项目的标签页（header 是挂项目的）：优先上次用的那个，没有就回到最后一个
  // 已经开着的会话，而不是把用户丢到一个空首页。
  const projectTabs = projectWorkspaceTabs(shell.workspaces, path).filter(item => !isDetachedEmptyTab(item) && !isArchivedWorkspace(item));
  const remembered = shell.activeByProject[key] ?? shell.activeByProject[path];
  const existing = projectTabs.find((item) => item.id === remembered) ?? projectTabs.at(-1);
  if (existing) {
    setDesktopScope(path, mode);
    await show(existing.id);
    return;
  }
  await showHomeScope(path, mode);
}

/** 切换工作范围（项目 / 主目录）：一律落在那个范围的新会话首页，范围写进全局投影。 */
async function openScope(path: string, mode: WorkspaceMode) {
  await showHomeScope(path, mode);
}

/** 「新建会话」：在**当前项目**开一个全新的空会话，不再克隆当前会话。 */
async function create(projectCwd?: string) {
  const shell = useShell.getState();
  shell.restoreHomeSessionPane();
  const active = shell.workspaces.find((item) => item.id === shell.activeWorkspaceId);
  const workspace = useWorkspace.getState();
  // When creating a fresh blank session without an explicit checkout target, land in the
  // owning project rather than accidentally stacking a second session inside an existing worktree.
  const inferred = workspace.cwd || active?.cwd || "";
  const target = projectCwd ?? (inferred ? owningProject(inferred) : "");
  if (!target) {
    await show(HOME_WORKSPACE_ID);
    return;
  }
  await showHomeScope(target, sameProject(target, workspace.homeDir) ? "home" : "project");
}

/** 关闭会话面板后保留编辑器；显式新建时才重新打开默认会话。 */
async function closeSessionPane(paneId: string) {
  const shell = useShell.getState();
  const workspace = shell.workspaces.find((item) => item.id === shell.activeWorkspaceId);
  const session = workspace?.sessions[paneId];
  if (!workspace || !session) return;
  shell.closePane(paneId);
  const next = useShell.getState().workspaces.find((item) => item.id === workspace.id);
  if (!next || next.sessions[paneId]) return;
  const id = session.connectionId || workspace.connectionId;
  if (id && !connectionInUseElsewhere(id, workspace.id) && !Object.values(next.sessions).some((item) => item.connectionId === id)) {
    // 在异步关闭进程之前摘掉投影，避免 effects 把已关闭的连接重新绑回工作区。
    if (useWorkspace.getState().connectionId === id) useWorkspace.getState().set({ connectionId: "" });
    await retireConnection(id, "会话面板已关闭");
  }
  const current = useShell.getState();
  const remaining = current.workspaces.find(item => item.id === workspace.id);
  if (current.activeWorkspaceId === workspace.id && remaining?.connectionId && remaining.activePane === next.activePane) {
    focusWorkspaceConnection(remaining.sessions[remaining.activePane]?.connectionId || remaining.connectionId, remaining.cwd);
  }
}

/** 关闭标签页；关掉的是当前页时就切到相邻页，没有邻居就回首页。 */
async function close(id: string, keepRunning = false) {
  const shell = useShell.getState();
  const workspace = shell.workspaces.find((item) => item.id === id);
  if (!workspace || isHomeWorkspace(workspace)) return;
  const wasActive = shell.activeWorkspaceId === id;
  const visibleTabs = projectWorkspaceTabs(shell.workspaces, workspace.cwd).filter(item => item.id === id || !isArchivedWorkspace(item));
  const index = visibleTabs.findIndex(item => item.id === id);
  const fallback = visibleTabs[index - 1]?.id ?? visibleTabs[index + 1]?.id ?? HOME_WORKSPACE_ID;
  // 标题栏关闭的是视图。还在处理的会话留在后台，空闲连接按原有流程回收。
  const snapshot = keepRunning ? connectionSnapshot(workspace.connectionId) : null;
  const leaveRunning = snapshot && (isSessionBusy(snapshot) || snapshot.dialogs.length > 0);
  const connection = leaveRunning || connectionInUseElsewhere(workspace.connectionId, id) ? "" : workspace.connectionId;
  // 先标记再切面：对账不能把正在关闭的连接当成孤儿收养回来。
  // 这个项目的最后一个标签关掉时，首页要落在原项目上（而非被关掉的 worktree 目录），
  // 避免 HOME 自己又在该 worktree 里拉起一个进程、反而锁死工作树移除。
  const closedCwd = owningProject(workspace.cwd);
  const closedMode: WorkspaceMode = sameProject(closedCwd, useWorkspace.getState().homeDir) ? "home" : "project";
  if (connection) transitions.markClosing(connection);
  shell.closeWorkspace(id);
  try {
    if (!wasActive) return;
    if (fallback === HOME_WORKSPACE_ID && closedCwd) await showHomeScope(closedCwd, closedMode);
    else await show(fallback);
  } finally {
    // 切面失败也不能把连接留在「正在关」里：那样它既关不掉、也不会再被收养。
    await retireConnection(connection, "工作区已关闭");
  }
}

type TitleTabCloseTarget = {
  workspaceId?: string;
  sessionPath?: string;
  cwd?: string;
};

function collectWorkspaceSessionPaths(workspace: WorkspaceTab, sink: Set<string>) {
  if (workspace.sessionPath) sink.add(workspace.sessionPath);
  const mainFile = workspace.connectionId ? connectionSnapshot(workspace.connectionId)?.state?.sessionFile : undefined;
  if (mainFile) sink.add(mainFile);
  for (const session of Object.values(workspace.sessions)) {
    const file = session.connectionId ? connectionSnapshot(session.connectionId)?.state?.sessionFile : undefined;
    if (file) sink.add(file);
  }
}

function connectionUsedOutsideClosing(workspaces: readonly WorkspaceTab[], connectionId: string, closingIds: ReadonlySet<string>): boolean {
  if (!connectionId) return false;
  return workspaces.some(
    (workspace) =>
      !closingIds.has(workspace.id) &&
      (workspace.connectionId === connectionId ||
        Object.values(workspace.sessions).some((session) => session.connectionId === connectionId)),
  );
}

/**
 * 批量关闭标题栏标签页（关闭其他 / 左侧 / 右侧 / 全部）。和逐个 `close` 的区别：
 * 先一次性算好要关的全部会话与连接，只切一次面；逐个关会先激活相邻会话再关它，
 * 顺手把那一页的 pi 进程拉起来又关掉。
 *
 * `keep` 指定关完后停在哪一页；`keepSelected` 表示那一页本来就是当前页，不用再切。
 */
async function closeTitleTabs(
  targets: readonly TitleTabCloseTarget[],
  options?: { keep?: TitleTabCloseTarget; keepSelected?: boolean },
) {
  if (targets.length === 0) return;
  let shell = useShell.getState();
  let promotedId: string | null = null;
  // A conversation can appear in the title bar just before its home tab is promoted.
  if (
    shell.activeWorkspaceId === HOME_WORKSPACE_ID &&
    (targets.some((item) => item.workspaceId === HOME_WORKSPACE_ID) || options?.keep?.workspaceId === HOME_WORKSPACE_ID)
  ) {
    promotedId = shell.promoteHomeWorkspace();
    shell = useShell.getState();
  }

  const resolveId = (id: string | undefined) => (id === HOME_WORKSPACE_ID ? (promotedId ?? undefined) : id);
  const closedPaths = new Set<string>();
  const closingIds = new Set<string>();
  const targetHadSessionPath = new Set<string>();

  for (const target of targets) {
    if (target.sessionPath) closedPaths.add(target.sessionPath);
    const id = resolveId(target.workspaceId);
    if (!id || id === HOME_WORKSPACE_ID) continue;
    const workspace = shell.workspaces.find((item) => item.id === id);
    if (!workspace || isHomeWorkspace(workspace)) continue;
    closingIds.add(workspace.id);
    if (target.sessionPath) targetHadSessionPath.add(workspace.id);
    collectWorkspaceSessionPaths(workspace, closedPaths);
  }

  if (closedPaths.size > 0) {
    shell.setTitleSessionsClosed(closedPaths, true);
    // 恢复锚点也一起摘掉：否则重开后「上次会话」又把它带回来。
    for (const path of closedPaths) forgetPersistedSession(path);
  }

  const keep = options?.keep ? { ...options.keep, workspaceId: resolveId(options.keep.workspaceId) } : undefined;

  if (closingIds.size === 0) {
    if (keep && !options?.keepSelected) {
      if (keep.workspaceId && keep.workspaceId !== HOME_WORKSPACE_ID) await show(keep.workspaceId);
      else if (keep.sessionPath) await openSession({ path: keep.sessionPath, cwd: keep.cwd });
    }
    return;
  }

  const wasActive = closingIds.has(shell.activeWorkspaceId);
  const activeClosing = wasActive ? shell.workspaces.find((item) => item.id === shell.activeWorkspaceId) : undefined;
  const rawClosedCwd = activeClosing?.cwd || targets.find((item) => item.cwd)?.cwd || useWorkspace.getState().cwd;
  const closedCwd = rawClosedCwd ? owningProject(rawClosedCwd) : "";
  const closedMode: WorkspaceMode = closedCwd && sameProject(closedCwd, useWorkspace.getState().homeDir) ? "home" : "project";

  let fallback: string = HOME_WORKSPACE_ID;
  if (wasActive && activeClosing && !keep) {
    const visibleTabs = projectWorkspaceTabs(shell.workspaces, activeClosing.cwd).filter(
      (item) => closingIds.has(item.id) || !isArchivedWorkspace(item),
    );
    const index = visibleTabs.findIndex((item) => item.id === activeClosing.id);
    const left = index > 0 ? visibleTabs.slice(0, index).reverse().find((item) => !closingIds.has(item.id)) : undefined;
    const right = index >= 0 ? visibleTabs.slice(index + 1).find((item) => !closingIds.has(item.id)) : undefined;
    fallback = (left ?? right)?.id ?? HOME_WORKSPACE_ID;
  }

  // 标题栏关闭的是视图。还在处理的会话留在后台，空闲连接按原有流程回收。
  const retiringConnections = new Set<string>();
  for (const id of closingIds) {
    const workspace = shell.workspaces.find((item) => item.id === id);
    if (!workspace) continue;
    const candidateConnections = new Set<string>();
    if (workspace.connectionId) candidateConnections.add(workspace.connectionId);
    for (const session of Object.values(workspace.sessions)) {
      if (session.connectionId) candidateConnections.add(session.connectionId);
    }
    const keepRunning = Boolean(
      targetHadSessionPath.has(id) ||
        workspace.sessionPath ||
        (workspace.connectionId && connectionSnapshot(workspace.connectionId)?.state?.sessionFile),
    );
    for (const connId of candidateConnections) {
      const snapshot = keepRunning ? connectionSnapshot(connId) : null;
      const leaveRunning = Boolean(snapshot && (isSessionBusy(snapshot) || snapshot.dialogs.length > 0));
      if (!leaveRunning && !connectionUsedOutsideClosing(shell.workspaces, connId, closingIds)) {
        retiringConnections.add(connId);
      }
    }
  }

  // 先标记再切面：对账不能把正在关闭的连接当成孤儿收养回来。
  for (const connId of retiringConnections) transitions.markClosing(connId);
  shell.closeWorkspaces([...closingIds]);

  try {
    if (keep) {
      if (!options?.keepSelected) {
        if (keep.workspaceId && keep.workspaceId !== HOME_WORKSPACE_ID) await show(keep.workspaceId);
        else if (keep.sessionPath) await openSession({ path: keep.sessionPath, cwd: keep.cwd });
      }
      return;
    }
    if (!wasActive) return;
    if (fallback === HOME_WORKSPACE_ID && closedCwd) await showHomeScope(closedCwd, closedMode);
    else await show(fallback);
  } finally {
    await Promise.all([...retiringConnections].map((connId) => retireConnection(connId, "工作区已关闭")));
  }
}

async function closeTitleTab(id: string | undefined, sessionPath: string | undefined) {
  await closeTitleTabs([{ workspaceId: id, sessionPath }]);
}

const deletingSessions = new Map<string, Promise<void>>();
const openingSessions = new Map<string, Promise<void>>();

async function sessionOpenFellBack(id: string, path: string): Promise<boolean> {
  const snapshot = connectionSnapshot(id);
  if (mobileRuntime() || snapshot?.connection !== "online") return false;
  if (!sameProject(snapshot.state?.sessionFile, path)) return true;
  if (sessionHasConversation(snapshot)) return false;
  // Pi can also open a missing path as a new session under that same name.
  // An explicitly opened empty worktree session already has a file on disk.
  return !await sessionStamp(path).catch(() => undefined);
}

function deleteSession(path: string): Promise<void> {
  const key = sessionPathKey(path);
  const pending = deletingSessions.get(key);
  if (pending) return pending;
  const mobile = mobileRuntime();
  const ids = new Set<string>();
  const task = (async () => {
    // An opening worker must finish attaching before we can stop its file writer.
    await openingSessions.get(key)?.catch(() => undefined);
    for (const id of workspaceConnectionIds()) {
      if (sessionPathKey(connectionSnapshot(id)?.state?.sessionFile ?? "") === key) ids.add(id);
    }
    const owner = connectionOwningSession(path);
    if (owner) ids.add(owner);
    if (!mobile) for (const id of ids) transitions.markClosing(id);
    try {
      await retireSession(path);
    } catch (error) {
      const current = useWorkspace.getState();
      // If removing the file failed after the process stopped, reattach the original tab.
      if (!mobile && ids.has(current.connectionId) && !hasWorkspaceConnection(current.connectionId)) {
        const shell = useShell.getState();
        if (!isHomeWorkspace(shell.workspaces.find(item => item.id === shell.activeWorkspaceId))) {
          shell.updateWorkspace(shell.activeWorkspaceId, { sessionPath: path });
          transitions.unmarkClosing(current.connectionId);
          void show(shell.activeWorkspaceId).catch(() => undefined);
        }
      }
      throw error;
    }
    const shell = useShell.getState();
    const current = useWorkspace.getState();
    const removedActive = sessionPathKey(current.state?.sessionFile ?? "") === key || (!mobile && ids.has(current.connectionId));
    const next = removeSessionViews(shell, path, mobile ? new Set<string>() : ids);
    if (next !== shell) useShell.setState(next);
    if (removedActive || next.activeWorkspaceId !== shell.activeWorkspaceId) {
      if (next.activeWorkspaceId === HOME_WORKSPACE_ID && next.activeWorkspaceId !== shell.activeWorkspaceId && current.cwd) {
        useShell.getState().setWorkspaceCwd(HOME_WORKSPACE_ID, owningProject(current.cwd));
      }
      // Switch as soon as the tab state commits. Loading the next connection need not hold the delete dialog open.
      void show(next.activeWorkspaceId).catch(error => {
        if (useShell.getState().activeWorkspaceId === next.activeWorkspaceId) report(error);
      });
    }
  })().finally(() => {
    deletingSessions.delete(key);
    if (!mobile) for (const id of ids) transitions.unmarkClosing(id);
  });
  deletingSessions.set(key, task);
  return task;
}

/** 首页发出第一条消息：把它升格成一个正常的会话标签页。 */
function promoteHome() {
  useShell.getState().promoteHomeWorkspace();
}

type OpenSessionTarget = Pick<Session, "path"> & {
  cwd?: string;
  worktree?: Session["worktree"];
  title?: string;
  name?: string;
  firstMessage?: string;
};

function resolvedSessionTitle(session: OpenSessionTarget): string | undefined {
  const raw = session.title?.trim() || session.name?.trim() || session.firstMessage?.trim() || "";
  return raw ? raw.replace(/\s+/g, " ").slice(0, 80) : undefined;
}

/**
 * 打开一个已存在的会话：它是一条真实会话，所以出现在 header 的标签页里。
 * 已经开着的会话切到原标签页，不开第二个。
 */
function openSession(session: OpenSessionTarget): Promise<void> {
  const key = sessionPathKey(session.path);
  if (deletingSessions.has(key)) return Promise.resolve();
  useShell.getState().setTitleSessionClosed(key, false);
  const pending = openingSessions.get(key);
  if (pending) {
    const shell = useShell.getState();
    const tab = shell.workspaces.find(item => sameProject(item.sessionPath, session.path));
    return tab && tab.id !== shell.activeWorkspaceId ? show(tab.id) : pending;
  }
  const task = openSessionOnce(session).finally(() => openingSessions.delete(key));
  openingSessions.set(key, task);
  return task;
}

async function openSessionOnce(session: OpenSessionTarget) {
  const span = perfSpan("open-session", session.path.split(/[\\/]/).at(-1));
  try {
  const title = resolvedSessionTitle(session);
  if (session.worktree) {
    rememberWorktreeProjects([{ cwd: session.worktree.cwd, project: session.worktree.project }]);
    if (session.worktree.missing && !mobileRuntime()) {
      await invoke("restore_session_worktree", {
        project: session.worktree.project,
        id: session.worktree.id,
      });
    }
  }
  let shell = useShell.getState();
  // 这个会话的连接正在被关（刚关掉它的标签页又点开它）：等它关完再开，否则同一个会话文件
  // 在 abort 落盘的那几秒里会有两个 pi 进程在写。
  const findOwner = () => connectionOwningSession(session.path) || workspaceConnectionIds().find(id =>
    sameProject(connectionSnapshot(id)?.state?.sessionFile, session.path));
  const closingOwner = findOwner();
  if (closingOwner && isClosingConnection(closingOwner)) await whenConnectionClosed(closingOwner)?.catch(() => undefined);
  const owner = findOwner();
  const existing = shell.workspaces.find((item) =>
    !isHomeWorkspace(item)
    && (
      (Boolean(owner) && item.connectionId === owner)
      || sameProject(connectionSnapshot(item.connectionId)?.state?.sessionFile, session.path)
      // 休眠标签页（连接已回收，只剩 sessionPath）也算已打开：`show` 会按它复活，
      // 而不是再开一个重复标签页。
      || Object.values(item.sessions).some(({ connectionId }) =>
        (owner && connectionId === owner) || sameProject(connectionSnapshot(connectionId)?.state?.sessionFile, session.path))
      || sameProject(item.sessionPath, session.path)
    ));
  if (existing) {
    if (title && !existing.title) shell.updateWorkspace(existing.id, { title });
    const pane = Object.keys(existing.sessions).find(paneId => {
      const connection = existing.sessions[paneId].connectionId;
      return (owner && connection === owner) || sameProject(connectionSnapshot(connection)?.state?.sessionFile, session.path);
    });
    await show(existing.id);
    if (pane && useShell.getState().activeWorkspaceId === existing.id) {
      useShell.getState().focusPane(pane);
      const connection = existing.sessions[pane].connectionId;
      if (connection && hasWorkspaceConnection(connection) && useWorkspace.getState().connectionId !== connection) {
        focusWorkspaceConnection(connection, existing.cwd);
      }
    }
    return;
  }
  const previousWorkspace = useWorkspace.getState();
  const previousCwd = previousWorkspace.cwd;
  const previousMode = previousWorkspace.workspaceMode;
  const previousActiveId = shell.activeWorkspaceId;
  const rawSessionCwd = session.cwd && !isLegacyShadowWorktreePath(session.cwd) ? session.cwd : "";
  const rawCwd = rawSessionCwd || previousCwd;
  const cwd = rawCwd ? normalizeProjectPath(rawCwd) : "";
  const homeDir = previousWorkspace.homeDir;
  const mode: WorkspaceMode = sameProject(cwd, homeDir) ? "home" : "project";

  // 同步命中预取/历史缓存时直接先画正文；未命中则先置 loading 并立刻并行拉起
  // `openWorkspaceConnection`（内部 ~2ms 跑 `primeProjection`），ChatPane 延迟 140ms 才出骨架，
  // 兼得 0ms 延迟启动与零闪烁切换。
  const cached = cachedPreviewTranscript(session.path);

  // 离开首页前，若首页本身已有真实对话或正在运行，先把它升格保留到后台标签页，
  // 绝不能被即将打开的历史会话顶掉或关掉。
  shell = useShell.getState();
  let active = shell.workspaces.find((item) => item.id === shell.activeWorkspaceId);
  const projection = useWorkspace.getState();
  if (isHomeWorkspace(active) && active?.connectionId && connectionHasWork(active.connectionId)) {
    shell.promoteHomeWorkspace();
    shell = useShell.getState();
    active = shell.workspaces.find((item) => item.id === shell.activeWorkspaceId);
  }

  // 首页空闲且同范围、会话也没有活连接时：先同步升格成正式标签页（带上 sessionPath 与 title），
  // 再在这条连接上 `switch_session`。绝不在 switch_session 结束后再 promoteHome ——
  // 延迟升格会换掉 workspace.id，导致 1 秒后整棵 WorkspaceSurface / ChatPane 卸载重挂闪屏！
  if (
    !owner
    && isHomeWorkspace(active)
    && projection.connection === "online"
    && projection.connectionId
    && !connectionHasWork(projection.connectionId)
    && sameProject(connectionCwd(projection.connectionId), cwd)
  ) {
    const promotedId = shell.promoteHomeWorkspace({ sessionPath: session.path, title });
    if (promotedId) {
      if (cached) patchConnectionSnapshot(projection.connectionId, { transcript: cached }, session.path);
      else patchConnectionSnapshot(projection.connectionId, { transcript: transcriptLoading(emptyTranscript(), true) });
    }
    await changeSession({ type: "switch_session", sessionPath: session.path }, { keepPanel: true });
    return;
  }

  // 慢路径：为这个会话新起一条连接。
  const target = owner || `${cwd}#${crypto.randomUUID()}`;
  // 在 newWorkspace 切换激活面之前先把快照预热到位：有缓存直接放正文，没缓存先置 loading，
  // 绝不让新挂载的 ChatPane 首帧读到空快照而闪一下 EmptySession 首页。
  primeConnectionSnapshot(target);
  if (cached) {
    patchConnectionSnapshot(target, { connection: hasWorkspaceConnection(target) ? "online" : "connecting", transcript: cached }, session.path);
  } else if (!hasWorkspaceConnection(target)) {
    patchConnectionSnapshot(target, { connection: "connecting", transcript: transcriptLoading(emptyTranscript(), true) });
  }

  // 侧栏、范围选择器都读全局 cwd，所以切会话时范围要跟着走。
  setDesktopScope(cwd, mode);

  // connectionId、sessionPath、title 一次性原子写入，header 标签首帧即显示真标题且无脉冲闪条。
  const workspace = shell.newWorkspace(cwd, target, { sessionPath: session.path, title });
  if (hasWorkspaceConnection(target)) {
    focusWorkspaceConnection(target, cwd);
    return;
  }
  // 手机端会拿到电脑端真实的连接 id：标签页改绑过去，会话与附件都挂在这条上。
  let connectionId = target;
  const task = openWorkspaceConnection(cwd, target, { sessionPath: session.path, ...(cached ? { keepTranscript: true } : {}) },
    () => useShell.getState().activeWorkspaceId === workspace.id)
    .then((actual) => {
      if (actual && actual !== connectionId) {
        connectionId = actual;
        primeConnectionSnapshot(actual);
        useShell.getState().bindWorkspaceConnection(workspace.id, actual);
      }
    });
  const tracked = transitions.start(target, task);
  if (useShell.getState().activeWorkspaceId === workspace.id) focusWorkspaceConnection(target, cwd);
  // settle（不论成败）后 `transitions` 自动注销这条 target。
  try {
    await tracked;
    if (await sessionOpenFellBack(connectionId, session.path)) throw new Error("无法打开原会话，请从侧栏重新选择。");
  } catch (error) {
    const latestShell = useShell.getState();
    const current = latestShell.workspaces.find(item => item.id === workspace.id);
    if (current?.connectionId === connectionId) {
      const wasActive = latestShell.activeWorkspaceId === workspace.id;
      const canRestorePrevious = Boolean(previousCwd && !sameProject(previousCwd, cwd));
      const previousTab = previousActiveId && previousActiveId !== workspace.id && previousActiveId !== HOME_WORKSPACE_ID
        ? latestShell.workspaces.find(item => item.id === previousActiveId)
        : undefined;
      if (wasActive && canRestorePrevious) {
        // 打开失败时立即回滚到原工作目录，避免失效目录留在全局投影、写入持久化或把侧栏污染成幽灵项目，
        // 也不再拿同一份失效目录去拉起首页连接导致重复报错。
        setDesktopScope(previousCwd, previousMode);
        transitions.markClosing(connectionId);
        latestShell.closeWorkspace(workspace.id);
        try {
          if (previousTab) await show(previousTab.id).catch(() => undefined);
          else await showHomeScope(previousCwd, previousMode).catch(() => undefined);
        } finally {
          await retireConnection(connectionId, "工作区已关闭");
        }
      } else if (wasActive && previousTab && hasWorkspaceConnection(previousTab.connectionId)) {
        transitions.markClosing(connectionId);
        latestShell.closeWorkspace(workspace.id);
        try {
          await show(previousTab.id).catch(() => undefined);
        } finally {
          await retireConnection(connectionId, "工作区已关闭");
        }
      } else {
        await close(workspace.id).catch(() => undefined);
      }
    }
    throw error;
  }
  if (mode === "project") void syncConfiguredProjectRoots(cwd, connectionId).catch(() => undefined);
  if (useShell.getState().activeWorkspaceId === workspace.id && useWorkspace.getState().connectionId !== connectionId) focusWorkspaceConnection(connectionId, cwd);
  const openedSession = connectionSnapshot(connectionId)?.state?.sessionFile;
  if (openedSession) useShell.getState().updateWorkspace(workspace.id, { sessionPath: openedSession });
  enforceConnectionBudget();
  } finally {
    span.end();
  }
}

/** ⌘D / ⌘⇧D: split a session pane and open a new session in it. */
async function splitSession(paneId: string, dir: "right" | "down") {
  const shell = useShell.getState();
  const workspace = shell.workspaces.find((item) => item.id === shell.activeWorkspaceId);
  if (!workspace || isHomeWorkspace(workspace)) return;
  const newPaneId = shell.splitSessionPane(paneId, dir);
  if (!newPaneId) return;
  const target = `${workspace.cwd}#${crypto.randomUUID()}`;
  shell.bindSessionConnection(workspace.id, newPaneId, target);
  const actual = await openWorkspaceConnection(workspace.cwd, target, { keepTranscript: true }, () => {
    const state = useShell.getState();
    const active = state.workspaces.find(item => item.id === state.activeWorkspaceId);
    return active?.id === workspace.id && active.activePane === newPaneId && active.sessions[newPaneId]?.connectionId === target;
  });
  const current = useShell.getState();
  const owner = current.workspaces.find(item => item.id === workspace.id);
  if (owner?.sessions[newPaneId]?.connectionId !== target) return;
  if (actual && actual !== target) {
    primeConnectionSnapshot(actual);
    current.bindSessionConnection(workspace.id, newPaneId, actual);
  }
  if (current.activeWorkspaceId === workspace.id && owner.activePane === newPaneId) {
    focusWorkspaceConnection(actual || target, workspace.cwd);
  }
}

/* ------------------------------------------------------------------ *
 * 会话运行时治理：孤儿收养、连接预算。
 *
 * 后台连接有了对话或在处理请求时才出现在标签栏。后台的空闲会话可按预算
 * 休眠；标签保留原会话文件，激活时重新连接。
 * ------------------------------------------------------------------ */

/** 同时活着的 pi 进程上限。性能 HUD 据此显示 N/上限。 */
export const MAX_LIVE_CONNECTIONS = 10;

/** 收养一条无人持有的连接，优先接回这条会话原来的休眠标签页。 */
function adoptConnection(id: string, cwd: string, started = false) {
  const snapshot = connectionSnapshot(id);
  // A preloaded transcript can land before Pi confirms its sessionFile.
  if (!snapshot || transcriptOwner(id)?.pending) return;
  const shell = useShell.getState();
  const path = snapshot.state?.sessionFile;
  if (path && shell.closedTitleSessions.has(normalizeProjectPath(path))) return;
  const conversation = sessionHasConversation(snapshot);
  const { running, compacting } = snapshot.transcript;
  if (!conversation && !started && !running && !compacting && !snapshot.dialogs.length) return;
  const sessionPath = conversation ? path : undefined;
  const title = snapshot.state?.sessionName?.trim() || firstUserTitle(snapshot.transcript) || undefined;
  const dormant = sessionPath && shell.workspaces.find(tab => !isHomeWorkspace(tab)
    && sameProject(tab.cwd, cwd) && sameProject(tab.sessionPath, sessionPath)
    && !hasWorkspaceConnection(tab.connectionId) && !transitions.isStarting(tab.connectionId));
  if (dormant) {
    shell.updateWorkspace(dormant.id, { connectionId: id, sessionPath, title: title ?? dormant.title });
  } else {
    const workspace = shell.newWorkspace(cwd, id, { background: true });
    if (sessionPath || title) shell.updateWorkspace(workspace.id, { sessionPath, title });
  }
}

/** 对账：让后台运行或已有对话的连接可见，比如 changeSession 交接后的旧会话。 */
function reconcileOrphans() {
  if (useWorkspace.getState().runtimeTarget === "mobile") return;
  const shell = useShell.getState();
  const held = new Set<string>();
  for (const workspace of shell.workspaces) {
    if (workspace.connectionId) held.add(workspace.connectionId);
    for (const session of Object.values(workspace.sessions)) if (session.connectionId) held.add(session.connectionId);
  }
  const active = useWorkspace.getState().connectionId;
  if (active) held.add(active);
  for (const id of workspaceConnectionIds()) {
    // 正在关的连接不是孤儿：它有主，只是主人刚走。正在把屏幕交给新连接的也不是：它的标签页
    // 会跟着投影改绑过去，起进程期间只是暂时没人持有。
    if (held.has(id) || transitions.isClosing(id) || isConnectionHandoff(id) || isClosingConnection(id)) continue;
    const cwd = connectionCwd(id);
    if (!cwd) continue;
    adoptConnection(id, cwd);
  }
  enforceConnectionBudget();
}

/** 只让空闲会话休眠。空的单会话标签随连接移除，已有历史的标签保留原会话。 */
function enforceConnectionBudget(protectedConnection?: string) {
  const shell = useShell.getState();
  const live = workspaceConnectionIds().filter(id => !transitions.isClosing(id) && !isClosingConnection(id));
  let excess = live.length - MAX_LIVE_CONNECTIONS;
  if (excess <= 0) return;
  const active = useWorkspace.getState().connectionId;
  const byConnection = new Map(shell.workspaces.map(workspace => [workspace.connectionId, workspace]));
  // Split panes don't track a sessionPath of their own, so they cannot be revived by the tab.
  const splitConnections = new Set(shell.workspaces.flatMap(workspace => Object.values(workspace.sessions)
    .map(pane => pane.connectionId).filter(id => id !== workspace.connectionId)));
  for (const id of live) {
    if (excess <= 0) break;
    if (id === active || id === protectedConnection || splitConnections.has(id)
      || transitions.isStarting(id) || isConnectionHandoff(id) || isSessionReplacing(id)) continue;
    const snapshot = connectionSnapshot(id);
    if (!snapshot || snapshot.connection !== "online" || snapshot.transcript.loading
      || isSessionBusy(snapshot) || snapshot.dialogs.length > 0) continue;
    const workspace = byConnection.get(id);
    if (workspace) {
      if (workspace.id === shell.activeWorkspaceId) continue;
      const sessionPath = sessionPathWithHistory(snapshot) ?? workspace.sessionPath;
      if (sessionPath) {
        useShell.getState().updateWorkspace(workspace.id, {
          sessionPath,
          title: snapshot.state?.sessionName?.trim() || firstUserTitle(snapshot.transcript) || workspace.title,
          connectionId: "",
        });
      } else {
        if (isHomeWorkspace(workspace) || !isSingleChatTab(workspace) || connectionHasWork(id)) continue;
        useShell.getState().closeWorkspace(workspace.id);
      }
    }
    excess -= 1;
    void retireConnection(id, "连接预算：后台会话已休眠");
  }
}

/** 启动供后台任务使用的连接。开始对话后才把它加入标签栏。 */
async function openBackground(cwd: string, options?: { prompt?: string; sessionPath?: string; isolateModes?: boolean }): Promise<string> {
  const target = `${cwd}#${crypto.randomUUID()}`;
  const connectionId = await openWorkspaceConnection(cwd, target, {
    keepTranscript: true,
    background: true,
    ...(options?.isolateModes ? { isolateModes: true } : {}),
    ...(options?.sessionPath ? { sessionPath: options.sessionPath } : {}),
  }) || target;
  const active = useWorkspace.getState().connectionId;
  // 路由还给同项目中用户正在看的会话。
  if (active && active !== connectionId && sameProject(connectionCwd(active), cwd)) restoreProjectRoute(cwd, active);
  let started = false;
  try {
    if (options?.prompt) {
      const result = await sendPrompt({ type: "prompt", message: options.prompt }, connectionId, false);
      started = result?.disposition === "started";
    }
  } catch (error) {
    if (!mobileRuntime() && !connectionHasWork(connectionId) && !connectionInUseElsewhere(connectionId)
      && useWorkspace.getState().connectionId !== connectionId) {
      await retireConnection(connectionId, "后台会话未开始");
    }
    throw error;
  } finally {
    if (hasWorkspaceConnection(connectionId) && !isClosingConnection(connectionId) && !connectionInUseElsewhere(connectionId)) {
      adoptConnection(connectionId, connectionCwd(connectionId) ?? cwd, started);
    }
    enforceConnectionBudget(connectionId);
  }
  return connectionId;
}

/** 一个共享的控制器：组件只拿它的动作，不各自起一份副作用。 */
// Only an explicit navigation command opens the chat panel. Bootstrap and worker
// completions use the same connection code while leaving the current panel alone.
function navigate<Args extends unknown[]>(action: (...args: Args) => Promise<void>) {
  return (...args: Args) => {
    useWorkspace.getState().set({ panel: "chat" });
    return action(...args);
  };
}

/** 在右侧分屏中直接打开一条已有会话（用于 Forked from 左右对照）。 */
async function openSessionInSplit(paneId: string, sessionPath: string, sessionCwd?: string) {
  const shell = useShell.getState();
  const workspace = shell.workspaces.find((item) => item.id === shell.activeWorkspaceId);
  if (!workspace || isHomeWorkspace(workspace)) {
    await openSession({ path: sessionPath, cwd: sessionCwd });
    return;
  }
  const newPaneId = shell.splitSessionPane(paneId, "right");
  if (!newPaneId) {
    await openSession({ path: sessionPath, cwd: sessionCwd });
    return;
  }
  const cwd = sessionCwd || workspace.cwd;
  // Reuse an existing live connection owning `sessionPath` instead of spawning a second
  // Pi writer against the same JSONL file!
  const existingOwner = connectionOwningSession(sessionPath);
  if (existingOwner) {
    shell.bindSessionConnection(workspace.id, newPaneId, existingOwner);
    focusWorkspaceConnection(existingOwner, connectionCwd(existingOwner) || cwd);
    return;
  }
  const target = `${cwd}#${crypto.randomUUID()}`;
  shell.bindSessionConnection(workspace.id, newPaneId, target);
  try {
    const actual = await openWorkspaceConnection(cwd, target, { sessionPath }, () => {
      const state = useShell.getState();
      const active = state.workspaces.find((item) => item.id === state.activeWorkspaceId);
      return active?.id === workspace.id && active.activePane === newPaneId && active.sessions[newPaneId]?.connectionId === target;
    });
    const current = useShell.getState();
    const owner = current.workspaces.find((item) => item.id === workspace.id);
    if (owner?.sessions[newPaneId]?.connectionId !== target) return;
    if (actual && actual !== target) {
      primeConnectionSnapshot(actual);
      current.bindSessionConnection(workspace.id, newPaneId, actual);
    }
  } catch (error) {
    useShell.getState().closePane(newPaneId);
    throw error;
  }
}

const controller = {
  show: navigate(show), create: navigate(create), openScope: navigate(openScope),
  selectProject: navigate(selectProject), openSession: navigate(openSession), openSessionInSplit: navigate(openSessionInSplit),
  close, closeTitleTab, closeTitleTabs, closeSessionPane, deleteSession, promoteHome, splitSession, openBackground, reconcile: reconcileOrphans,
};

/** 供非组件作用域（调度器、事件处理）使用的同一份控制器：它不是 hook，只是纯对象。 */
export const workspaceTabs = controller;

export function useWorkspaceTabs() {
  return controller;
}

/**
 * 壳层的副作用只挂一次（App 里）：把当前面的 scope 跟全局投影对齐，
 * 并保证首页永远有一条可用的新会话连接。
 */
export function useWorkspaceTabsEffects() {
  const connectionId = useWorkspace((state) => state.connectionId);
  const cwd = useWorkspace((state) => state.cwd);
  const activeWorkspaceId = useShell((state) => state.activeWorkspaceId);
  // 首页是否还有会话面板。关掉/恢复它时要重跑首页那条 effect。
  const homeHasSession = useShell((state) => Boolean(state.workspaces.find((item) => item.id === HOME_WORKSPACE_ID)?.sessions[CHAT_PANE_ID]));

  // Archiving the focused conversation leaves its worker available in the background;
  // restoring an archived conversation brings it back into the title bar.
  useEffect(() => useArchivedSessionPaths.subscribe((next, previous) => {
    const restored: string[] = [];
    for (const item of previous) {
      if (!next.has(item)) restored.push(item);
    }
    if (restored.length > 0) {
      useShell.getState().setTitleSessionsClosed(restored, false);
    }
    const shell = useShell.getState();
    const active = shell.workspaces.find(workspace => workspace.id === shell.activeWorkspaceId);
    if (!active) return;
    const paneConnection = active.sessions[active.activePane]?.connectionId;
    const path = (paneConnection && connectionSnapshot(paneConnection)?.state?.sessionFile) || workspaceSessionPath(active);
    const key = path ? normalizeProjectPath(path) : "";
    if (!key || !next.has(key) || previous.has(key)) return;
    const current = useWorkspace.getState();
    const fallbackCwd = owningProject(current.cwd || active.cwd);
    void showHomeScope(fallbackCwd, sameProject(fallbackCwd, current.homeDir) ? "home" : "project").catch(report);
  }), []);

  // 一批更新可能同时移除和加入会话。直接订阅列表变化，避免漏掉条数不变的新会话。
  useEffect(() => {
    let pending = false;
    let disposed = false;
    const reconcile = () => {
      if (pending) return;
      pending = true;
      queueMicrotask(() => {
        pending = false;
        if (!disposed) reconcileOrphans();
      });
    };
    const stop = useWorkspace.subscribe((next, previous) => {
      if (next.liveSessions !== previous.liveSessions || next.connectionId !== previous.connectionId) reconcile();
    });
    window.addEventListener("orbit-connection-handoff", reconcile);
    reconcile();
    return () => {
      disposed = true;
      stop();
      window.removeEventListener("orbit-connection-handoff", reconcile);
    };
  }, []);

  // 活动标签页的 scope 跟随全局投影（切范围、切会话时会变）；首页自己管连接。
  // 别的面已经持有的连接不能被收养过来：首页初始化收尾会把全局投影写回那条空连接，
  // 这里再改绑，当前标签就会被画成首页。
  useEffect(() => {
    const shell = useShell.getState();
    const projection = useWorkspace.getState();
    if (projection.connectionId !== connectionId || projection.cwd !== cwd || shell.activeWorkspaceId !== activeWorkspaceId) return;
    const workspace = shell.workspaces.find((item) => item.id === shell.activeWorkspaceId);
    if (!workspace || isHomeWorkspace(workspace) || Object.keys(workspace.sessions).length === 0) return;
    if (connectionId && workspace.connectionId !== connectionId && !connectionInUseElsewhere(connectionId, workspace.id)
      && !Object.values(workspace.sessions).some(session => session.connectionId === connectionId)) {
      shell.bindWorkspaceConnection(workspace.id, connectionId);
    }
    // 只有标签页本来就没绑活连接、或绑的连接就在这个范围里时，cwd 才跟着走（见 `tabMayFollowScope`）。
    if (cwd && normalizeProjectPath(workspace.cwd) !== normalizeProjectPath(cwd) && tabMayFollowScope(workspace, cwd)) shell.setWorkspaceCwd(workspace.id, cwd);
  }, [connectionId, cwd, activeWorkspaceId]);

  // 首页是默认面，也是当前范围的新会话面：范围变了就换一条干净的连接。
  // 首页的会话面板被关掉后（可能只剩一个悬挂的文件叶子），先把它恢复成新会话面，
  // 否则 `WorkArea` 没有可画的内容——就是那块黑。
  useEffect(() => {
    // 读 store，不读这次渲染的闭包：点击可能发生在 effect 之前，闭包里还是首页。
    if (useShell.getState().activeWorkspaceId !== HOME_WORKSPACE_ID || useWorkspace.getState().cwd !== cwd) return;
    const shell = useShell.getState();
    const home = shell.workspaces.find((item) => item.id === HOME_WORKSPACE_ID);
    if (!home) return;
    // 首页的会话面板只有在「一个 tab 都不剩」时才自动补回来。还有文件面板时，
    // 关掉就是关掉（文件面板可以独占工作区），不能又被 effect 顶回来。
    if (Object.keys(home.sessions).length === 0 && Object.values(home.panes).every((pane) => pane.files.length === 0)) {
      shell.restoreHomeSessionPane();
    }
    const next = useShell.getState().workspaces.find((item) => item.id === HOME_WORKSPACE_ID);
    if (!next) return;
    // 尾部斜杠之类的写法差别不是换了一个项目。拆掉重开会让首页连接初始化跑两遍，
    // 第二遍收尾时就会把刚点开的会话顶回去。
    if (cwd && normalizeProjectPath(next.cwd) !== normalizeProjectPath(cwd)) {
      if (next.connectionId) void retireConnection(next.connectionId, "已切换范围");
      useShell.getState().setWorkspaceCwd(HOME_WORKSPACE_ID, cwd);
      useShell.getState().bindWorkspaceConnection(HOME_WORKSPACE_ID, "");
    } else if (cwd && next.cwd !== cwd) {
      useShell.getState().setWorkspaceCwd(HOME_WORKSPACE_ID, cwd);
    }
    if (!cwd) return;
    if (useShell.getState().activeWorkspaceId !== HOME_WORKSPACE_ID) return;
    const current = useShell.getState().workspaces.find((item) => item.id === HOME_WORKSPACE_ID);
    if (current?.connectionId && hasWorkspaceConnection(current.connectionId) && sameProject(connectionCwd(current.connectionId), current.cwd)) return;
    const key = `${HOME_WORKSPACE_ID}:${normalizeProjectPath(current?.cwd || cwd)}:${current?.connectionId ?? ""}`;
    if (transitions.isShowing(key)) return;
    void show(HOME_WORKSPACE_ID).catch(report);
  }, [activeWorkspaceId, cwd, homeHasSession]);
}

export type { WorkspaceTab };
