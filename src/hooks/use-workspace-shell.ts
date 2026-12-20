import { isLegacyShadowWorktreePath, owningProject, rememberWorktreeProjects } from "../lib/worktree-projects";
import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { readKeepAwake, writeKeepAwake } from "../lib/desktop-integration";
import { saveFileDraft } from "../lib/file-save";
import { readLocalState } from "../lib/local-state";
import { readStartupPanel } from "../lib/startup-panel";
import { normalizeProjectPath, useProjects } from "../lib/projects";
import { connect, connectRemoteConnection, dispatchRemoteEvent, reloadMessages, report, setDesktopScope, suspendRemoteConnection } from "../lib/rpc";
import { detectRuntimeEnvironment } from "../lib/runtime-environment";
import { useRuntimeDiscovery } from "../lib/runtime-diagnostics";
import { notifyRemoteForeground, openRemoteRuntime, remoteHostSnapshot, storedPairingUri } from "../lib/remote-runtime";
import { deliverPtyEvent } from "../lib/remote-pty";
import { deliverVoiceEvent } from "../lib/voice-remote";
import { restoreRemoteHost } from "../lib/remote-host";
import { restorePersistentState } from "../lib/persistent";
import { toast as gooeyToast } from "../shared/ui/toast";
import { findRemoteConnection, type RemoteConnection, type RemoteHostSnapshot } from "../lib/remote-protocol";
import { currentPanelRevision, useWorkspace, type WorkspaceMode } from "../lib/store";
import { CHAT_PANE_ID, useShell } from "../features/shell/shellStore";
import { workspaceTabs } from "../features/shell/use-workspace-tabs";
import { pressed } from "../lib/keybindings";
import { togglePerfHud } from "../lib/perf-monitor";



type PairingState = { uri: string; required: boolean; connecting: boolean; error: string | null };

function preferredRemoteConnection(snapshot: RemoteHostSnapshot, connectionId?: string, cwd?: string, fallbackToFirst = true): RemoteConnection | undefined {
  // The connection the phone last used wins, then the project it was in. Both
  // go through the same alias-tolerant match the rail uses, so a path spelling
  // the Host later canonicalized (a symlinked parent, a trailing slash) still
  // finds its connection instead of dropping the phone to a different project.
  return (connectionId ? findRemoteConnection(snapshot.connections, connectionId) : undefined)
    ?? (cwd ? findRemoteConnection(snapshot.connections, cwd) : undefined)
    ?? (fallbackToFirst ? snapshot.connections[0] : undefined);
}

/**
 * Take the facts the Host owns into the store, and return its home directory.
 *
 * `home` is the one that decides whether the phone is looking at 「主目录」 or at
 * a project. The phone has no discovery of its own (it would describe Android's
 * filesystem, which Pi never sees), so without this field it knew no home at
 * all: a Pi worker started in the user's home directory rendered as a project
 * named after the account, and every scope was forced into project mode.
 */
function adoptRemoteSnapshot(snapshot: RemoteHostSnapshot): string {
  rememberWorktreeProjects(snapshot.worktreeProjects ?? []);
  useProjects.getState().reconcileWorktrees();
  const home = snapshot.home ? normalizeProjectPath(snapshot.home) : "";
  const adopt: Partial<ReturnType<typeof useWorkspace.getState>> = {
    ...(snapshot.theme ? { remoteTheme: snapshot.theme } : {}),
    ...(snapshot.machineName ? { remoteMachineName: snapshot.machineName } : {}),
    ...(home ? { homeDir: home } : {}),
  };
  if (Object.keys(adopt).length > 0) useWorkspace.getState().set(adopt);
  return home;
}

/** Which scope a desktop connection belongs to: its home directory is 「主目录」. */
function scopeFor(cwd: string, home: string): WorkspaceMode {
  return home && normalizeProjectPath(cwd) === normalizeProjectPath(home) ? "home" : "project";
}

/** `snapshot.connections` without the home scope: it is not a project. */
function projectPaths(paths: readonly string[], home: string): string[] {
  const root = home ? normalizeProjectPath(home) : "";
  return paths.filter(path => !isLegacyShadowWorktreePath(path) && (!root || normalizeProjectPath(path) !== root));
}

export function useWorkspaceBootstrap() {
  const runtimeTarget = useWorkspace(state => state.runtimeTarget);
  const [pairing, setPairing] = useState<PairingState>(() => ({ uri: storedPairingUri(), required: false, connecting: false, error: null }));
  const [remoteRevision, setRemoteRevision] = useState(0);
  const remoteReady = useRef(false);
  const recoveringRemote = useRef(false);
  const pairingAttempt = useRef(0);
  const discovery = useRuntimeDiscovery(runtimeTarget === "desktop");

  const recoverRemote = useCallback(async () => {
    if (recoveringRemote.current) return;
    recoveringRemote.current = true;
    const attempt = pairingAttempt.current;
    const workspace = useWorkspace.getState();
    let expectedId: string | undefined = workspace.connectionId;
    let expectedCwd = workspace.cwd;
    const superseded = () => {
      const current = useWorkspace.getState();
      return attempt !== pairingAttempt.current || current.cwd !== expectedCwd || (expectedId !== undefined && current.connectionId !== expectedId);
    };
    try {
      const snapshot = await remoteHostSnapshot();
      if (superseded()) return;
      const home = adoptRemoteSnapshot(snapshot);
      // A live worker in the desktop's home directory is the home scope, not a
      // project: listing it would put 「erkelost」 in the rail as if the user had
      // opened their account folder as a project.
      useProjects.getState().add(projectPaths(snapshot.connections.map(item => owningProject(item.cwd)), home));
      // `fallbackToFirst: false` matters: a phone that was in a project must not
      // silently land in whichever connection happens to be first after a
      // reconnect. Prefer the exact connection, then the project it was in (and
      // reopen it through `connect`, which asks the desktop), and only then give
      // up. "It connected but to the wrong project" was this fallback.
      const savedId = workspace.connectionId || readLocalState("orbit.remote.connection.v1") || undefined;
      const connection = preferredRemoteConnection(snapshot, savedId, workspace.cwd, false);
      if (connection) {
        // A recovery, not a switch: if this is the connection already on screen,
        // `connectRemoteConnection` keeps its transcript instead of replacing it
        // with the skeleton. Coming back from another app is the most common
        // thing a phone does, and it must not look like a cold start.
        expectedCwd = connection.cwd;
        expectedId = connection.id;
        await connectRemoteConnection(connection, scopeFor(connection.cwd, home), { recovery: true });
      } else {
        const target = workspace.cwd || snapshot.projects?.[0]?.path || home;
        if (!target) throw new Error("电脑端当前没有可用的 Pi 连接，请先在电脑打开工作区");
        expectedId = undefined;
        expectedCwd = target;
        await connect(target, scopeFor(target, home));
      }
      if (attempt !== pairingAttempt.current) return;
      setPairing(current => ({ ...current, connecting: false, required: false, error: null }));
      setRemoteRevision(value => value + 1);
    } catch (error) {
      const current = useWorkspace.getState();
      if (attempt !== pairingAttempt.current) return;
      const stillAtOrigin = current.cwd === workspace.cwd && current.connectionId === workspace.connectionId;
      if (!stillAtOrigin && superseded()) return;
      const message = String(error instanceof Error ? error.message : error);
      useWorkspace.getState().set({ connection: "offline", error: message });
      setPairing(current => ({ ...current, connecting: false, required: true, error: message }));
    } finally {
      recoveringRemote.current = false;
    }
  }, []);

  const attachRemote = useCallback(async (uri: string) => {
    const attempt = ++pairingAttempt.current;
    remoteReady.current = false;
    setPairing(current => ({ ...current, uri, connecting: true, required: true, error: null }));
    try {
      const snapshot = await openRemoteRuntime(uri, {
        onPiEvent: (project, event) => { if (attempt === pairingAttempt.current) dispatchRemoteEvent(project, event); },
        onEvent: event => {
          if (attempt !== pairingAttempt.current) return;
          // Terminal frames are the one thing on this socket that the shape of
          // the app, rather than the transcript, decides what to do with.
          void deliverPtyEvent(event);
          deliverVoiceEvent(event);
          if ((event.type === "host.theme" || event.type === "host.hello") && event.theme) useWorkspace.getState().set({ remoteTheme: event.theme });
          if (event.type === "host.hello" && event.machineName) useWorkspace.getState().set({ remoteMachineName: event.machineName });
          // 这台连接被别的窗口接管了，整份 transcript 要重新拉：先上骨架屏。
          if (event.type === "connection.invalidated") void reloadMessages(event.project).catch(report);
          if (event.type === "connection.closed" && event.project === useWorkspace.getState().connectionId) {
            useWorkspace.getState().set({ connection: "connecting", error: null });
            void recoverRemote();
          }
        },
        onReconnected: () => { if (attempt === pairingAttempt.current) void recoverRemote(); },
        onState: state => {
          if (attempt !== pairingAttempt.current || useWorkspace.getState().runtimeTarget !== "mobile" || !remoteReady.current) return;
          if (state === "online") { void recoverRemote(); return; }
          suspendRemoteConnection();
          setPairing(current => ({ ...current, required: false, connecting: true, error: null }));
        },
        onError: error => { if (attempt === pairingAttempt.current && !remoteReady.current) useWorkspace.getState().set({ error: error.message }); },
      });
      if (attempt !== pairingAttempt.current) return;
      remoteReady.current = true;
      const home = adoptRemoteSnapshot(snapshot);
      // Pairing must not require the desktop to already have a project open.
      // If the Host has registry projects but no live connection, open the first
      // one the way a tap on the phone's rail would; the workspace pointer then
      // follows the same path as every later switch. With no project at all the
      // phone lands in 「主目录」, which is where a desktop without projects is.
      const savedId = readLocalState("orbit.remote.connection.v1");
      const connection = preferredRemoteConnection(snapshot, savedId ?? undefined, useWorkspace.getState().cwd);
      const projects = [
        ...projectPaths(snapshot.connections.map(item => owningProject(item.cwd)), home),
        ...(snapshot.projects ?? []).map(project => project.path),
      ];
      useProjects.getState().add(projects);
      if (connection) {
        const mode = scopeFor(connection.cwd, home);
        useWorkspace.getState().set({ runtimeTarget: "mobile", cwd: connection.cwd, connectionId: connection.id, workspaceMode: mode, error: null });
        await connectRemoteConnection(connection, mode);
      } else {
        const target = snapshot.projects?.[0]?.path || home;
        if (!target) throw new Error("电脑端还没有项目，请先在电脑上打开一个项目");
        const mode = scopeFor(target, home);
        useWorkspace.getState().set({ runtimeTarget: "mobile", cwd: target, connectionId: "", workspaceMode: mode, error: null });
        await connect(target, mode);
      }
      if (attempt !== pairingAttempt.current) return;
      setPairing(current => ({ ...current, uri, connecting: false, required: false, error: null }));
      setRemoteRevision(value => value + 1);
    } catch (error) {
      if (attempt !== pairingAttempt.current) return;
      setPairing(current => ({ ...current, connecting: false, required: true, error: String(error instanceof Error ? error.message : error) }));
    }
  }, [recoverRemote]);

  const startup = useRef<Promise<[Awaited<ReturnType<typeof detectRuntimeEnvironment>>, void]> | null>(null);
  useEffect(() => {
    let mounted = true;
    // Start the two reads together. Pairing, launch preferences and discovery
    // consume the local mirror only after recovery has had a chance to fill it.
    startup.current ??= Promise.all([detectRuntimeEnvironment(), restorePersistentState()]);
    void startup.current.then(([environment]) => {
      if (!mounted) return;
      // 耐久存储刚刚恢复完：标题栏已关闭会话列表可能比 localStorage 里的新。
      useShell.getState().reloadClosedTitleSessions();
      const workspace = useWorkspace.getState();
      const firstDesktopLaunch = workspace.runtimeTarget === "unknown" && environment.target === "desktop";
      workspace.set({
        runtimeTarget: environment.target,
        runtimePlatform: environment.platform,
        ...(firstDesktopLaunch && currentPanelRevision() === 0 ? { panel: readStartupPanel() } : {}),
        ...(environment.platform !== "macos" ? { computerUseEnabled: false } : {}),
      });
      if (environment.target === "mobile") {
        const uri = storedPairingUri();
        if (uri && environment.platform !== "preview") void attachRemote(uri);
        else setPairing(current => ({ ...current, uri, required: true }));
      }
    }).catch(error => { if (mounted) report(error); });
    return () => { mounted = false; };
  }, [attachRemote]);

  const restoredHost = useRef(false);
  useEffect(() => {
    if (runtimeTarget !== "desktop" || restoredHost.current) return;
    restoredHost.current = true;
    void restoreRemoteHost()
      .then(info => { if (info) gooeyToast.success("移动访问已恢复", { description: "手机可以继续扫码连接", showTimestamp: false }); })
      .catch(() => gooeyToast.warning("移动访问未能自动恢复", { description: "请在「移动端」里重新启用", showTimestamp: false }));
  }, [runtimeTarget]);

  useEffect(() => {
    if (runtimeTarget === "desktop") void writeKeepAwake(readKeepAwake()).catch(report);
  }, [runtimeTarget]);

  useEffect(() => {
    if (runtimeTarget !== "mobile") return;
    const resume = () => {
      if (document.visibilityState === "hidden") return;
      notifyRemoteForeground("app-resume");
    };
    const networkChanged = () => notifyRemoteForeground("network-change");
    const focus = () => notifyRemoteForeground("focus");
    document.addEventListener("visibilitychange", resume);
    window.addEventListener("online", networkChanged);
    window.addEventListener("offline", networkChanged);
    window.addEventListener("focus", focus);
    return () => {
      document.removeEventListener("visibilitychange", resume);
      window.removeEventListener("online", networkChanged);
      window.removeEventListener("offline", networkChanged);
      window.removeEventListener("focus", focus);
    };
  }, [runtimeTarget]);

  const restoredScope = useRef(false);
  useEffect(() => {
    if (runtimeTarget !== "desktop" || !discovery.data) return;
    const workspace = useWorkspace.getState();
    const homeDir = discovery.data.home ? normalizeProjectPath(discovery.data.home) : "";
    rememberWorktreeProjects(discovery.data.worktreeProjects ?? []);
    useProjects.getState().reconcileWorktrees();
    workspace.set({ homeDir, piVersion: discovery.data.piVersion });
    // Discovery can refetch when the window regains focus. Only the first
    // result may supply a scope, and an explicit selection takes precedence.
    if (restoredScope.current || workspace.cwd) return;
    restoredScope.current = true;
    if (readLocalState("pi-gui.workspaceMode") === "home" && homeDir) {
      setDesktopScope(homeDir, "home");
      return;
    }
    const rawStoredPath = readLocalState("pi-gui.cwd");
    const storedPath = rawStoredPath && !isLegacyShadowWorktreePath(rawStoredPath) ? rawStoredPath : "";
    const savedProjects = useProjects.getState().projects.filter(project => !isLegacyShadowWorktreePath(project.path));
    if (!storedPath && savedProjects.length === 0) {
      // 全新启动：没有项目也没有历史时，直接落在主目录对话（home 模式），
      // 不把用户挡在「还没有项目」的空状态前。主目录找不到时才保持空态。
      if (homeDir) {
        setDesktopScope(homeDir, "home");
        return;
      }
      useWorkspace.getState().set({ cwd: "", workspaceMode: "project" });
      return;
    }
    const candidate = (storedPath ? normalizeProjectPath(storedPath) : "") || savedProjects[0]?.path || normalizeProjectPath(discovery.data.cwd);
    const path = isLegacyShadowWorktreePath(candidate) ? (savedProjects[0]?.path || homeDir) : candidate;
    if (!path) {
      useWorkspace.getState().set({ cwd: "", workspaceMode: "project" });
      return;
    }
    if (homeDir && normalizeProjectPath(path) === normalizeProjectPath(homeDir)) {
      setDesktopScope(homeDir, "home");
      return;
    }
    useProjects.getState().add([owningProject(path)]);
    setDesktopScope(path, "project");
  }, [runtimeTarget, discovery.data]);

  useEffect(() => {
    if (discovery.error) useWorkspace.getState().set({ error: String(discovery.error) });
  }, [discovery.error]);

  return {
    runtimeTarget,
    pairing,
    remoteRevision,
    // 运行时发现已经落位（成功或失败）：启动画面据此判断首页 scope 已定、可以揭示。
    discoverySettled: discovery.isFetched || Boolean(discovery.error),
    setPairingUri: (uri: string) => setPairing(current => ({ ...current, uri, error: null })),
    connectPairing: attachRemote,
  };
}

export function useWorkspaceShortcuts(
  online: boolean,
  setSidebarOpen: Dispatch<SetStateAction<boolean>>,
) {
  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      // 输入法组合中不抢键，否则会打断中文输入。
      if (event.isComposing) return;
      if (pressed("App: Reload", event)) {
        // Browser-style refresh: reloads the webview, so a dev rebuild is picked
        // up without quitting the app.
        event.preventDefault();
        window.location.reload();
      }
      if (pressed("Session: New", event)) {
        event.preventDefault();
        if (online || useWorkspace.getState().runtimeTarget === "desktop") void workspaceTabs.create().catch(report);
      }
      if (pressed("Pane: Close", event) || pressed("Pane: Close Editors", event)) {
        // Orbit's ⌘W closes the focused pane (⌘⇧W closes every editor pane).
        const shell = useShell.getState();
        const workspace = shell.workspaces.find((item) => item.id === shell.activeWorkspaceId) ?? shell.workspaces[0];
        const editors = Object.keys(workspace.panes);
        if (pressed("Pane: Close Editors", event)) {
          if (editors.length === 0) return;
          event.preventDefault();
          for (const id of editors) shell.closePane(id);
          return;
        }
        if (workspace.activePane === CHAT_PANE_ID || !workspace.panes[workspace.activePane]) return;
        event.preventDefault();
        shell.closePane(workspace.activePane);
      }
      if (pressed("Pane: Split Right", event) || pressed("Pane: Split Down", event)) {
        // Orbit's split-right / split-down: a new session beside this one.
        const shell = useShell.getState();
        const workspace = shell.workspaces.find((item) => item.id === shell.activeWorkspaceId) ?? shell.workspaces[0];
        if (workspace?.sessions[workspace.activePane]) {
          event.preventDefault();
          void workspaceTabs.splitSession(workspace.activePane, pressed("Pane: Split Down", event) ? "down" : "right").catch(report);
        }
      }
      if (pressed("App: Search", event)) {
        // Search everything, like Orbit's ⌘K.
        event.preventDefault();
        useWorkspace.getState().set({ panel: "search" });
      }
      if (pressed("App: Quick Open", event)) {
        // monocode 的 ⌘P：转到文件 / `>` 命令的浮层。
        event.preventDefault();
        const shell = useShell.getState();
        shell.setQuickOpen(!shell.quickOpen);
      }
      if (pressed("App: Find in Files", event)) {
        // VS Code's other half of search: ⌘F finds in the open file (the
        // editor owns that key itself), ⌘⇧F searches the whole workspace.
        event.preventDefault();
        useWorkspace.getState().set({ panel: "search" });
        return;
      }
      if (pressed("Session: Save File", event)) {
        // Save the focused editor pane. The editor binds ⌘S itself while it has
        // focus; this catches the case where the pane is focused but the caret
        // was in something else (a tab, the footer, the transcript).
        const shell = useShell.getState();
        const workspace = shell.workspaces.find((item) => item.id === shell.activeWorkspaceId) ?? shell.workspaces[0];
        const path = workspace?.panes[workspace.activePane]?.activeFile;
        if (!path) return;
        event.preventDefault();
        // Saving is silent — the tab dot disappearing is the acknowledgement.
        void saveFileDraft(path).catch(report);
        return;
      }
      if (pressed("Panel: Toggle Inspector", event)) {
        // 统一工作台检视栏：文件 / 历史。
        event.preventDefault();
        useShell.getState().toggleWorkbenchPanel("inspector");
      }
      if (pressed("Terminal: Toggle", event)) {
        // Toggle the built-in terminal panel (Orbit's ⌘J).
        event.preventDefault();
        useShell.getState().toggleWorkbenchPanel("terminal");
      }
      if (pressed("App: Settings", event)) {
        event.preventDefault();
        useWorkspace.getState().set({ panel: "settings", settingsPage: "general" });
      }
      if (pressed("App: Toggle Sidebar", event)) {
        event.preventDefault();
        setSidebarOpen(value => !value);
      }
      if (pressed("App: Perf HUD", event)) {
        // 帧率 / 停顿仪表盘：只改一个 localStorage 开关并广播事件，HUD 自己挂/摘。
        event.preventDefault();
        togglePerfHud();
      }
      // 语音：三个命令都发同一个事件，SpeechInput 按当前状态执行。
      if (pressed("Voice: Start", event) || pressed("Voice: Stop", event) || pressed("Voice: Toggle", event)) {
        event.preventDefault();
        const detail = pressed("Voice: Start", event) ? "start" : pressed("Voice: Stop", event) ? "stop" : "toggle";
        window.dispatchEvent(new CustomEvent("orbit:voice", { detail }));
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [online, setSidebarOpen]);
}
