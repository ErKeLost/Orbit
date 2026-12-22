import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, Profiler, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, test, vi } from "vitest";
import { emptyTranscript, type RpcSessionState } from "../../../lib/protocol";
import { connections, patchConnectionSnapshot, sessionOwners, snapshotListeners, snapshots } from "../../../lib/rpc";
import { workspaceStore } from "../../../lib/store";
import { archiveSession, restoreSession, useArchivedSessionPaths } from "../../../lib/session-archive";
import { HOME_WORKSPACE_ID, newHomeWorkspace, newWorkspaceTab } from "../shellModel";
import { useShell } from "../shellStore";
import { useWorkspaceTabsEffects, workspaceTabs } from "../use-workspace-tabs";
import { TitleBar } from "./TitleBar";

vi.mock("./useWorkspaceDiff", () => ({ useWorkspaceDiff: () => undefined }));

function SessionQueries({ children }: { children: ReactNode }) {
  const client = new QueryClient();
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

test("streaming preserves the focused tab and commits only changed labels and working indicators", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const previousWorkspace = workspaceStore.getState();
  const previousShell = useShell.getState();
  const cwd = "/work/title-bar";
  const id = "title-bar-render-test";
  const tab = newWorkspaceTab(cwd, id);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const commit = vi.fn();
  try {
    workspaceStore.setState({ cwd, connectionId: id });
    useShell.setState({ workspaces: [tab], activeWorkspaceId: tab.id });
    patchConnectionSnapshot(id, { connection: "connecting" });
    await act(async () => root.render(<SessionQueries><Profiler id="tabs" onRender={commit}><TitleBar railsHidden={false} /></Profiler></SessionQueries>));
    const button = host.querySelector<HTMLButtonElement>('[role="tab"]')!;
    expect(button.querySelector(".animate-pulse")).toBeTruthy();
    button.focus();
    await act(async () => patchConnectionSnapshot(id, { statuses: { "gui-session-name": '{"name":"Review"}' } }));
    expect(button.textContent).toBe("Review");
    expect(button.querySelector(".animate-pulse")).toBeNull();
    commit.mockClear();
    for (let i = 0; i < 50; i++) {
      const transcript = emptyTranscript();
      transcript.messages.push({ id: "assistant", message: { role: "assistant", content: String(i) } });
      await act(async () => patchConnectionSnapshot(id, { transcript }));
    }
    expect(commit).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(button);
    await act(async () => patchConnectionSnapshot(id, { transcript: { ...emptyTranscript(), running: true } }));
    expect(commit).toHaveBeenCalledTimes(1);
    expect(button.title).toBe("Review · 运行中");
    await act(async () => button.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true })));
    expect(document.body.textContent).toContain("关闭其他标签页");
  } finally {
    await act(async () => root.unmount());
    host.remove();
    snapshots.delete(id);
    workspaceStore.setState(previousWorkspace);
    useShell.setState(previousShell);
    vi.unstubAllGlobals();
  }
  expect(snapshotListeners.has(id)).toBe(false);
});

test("archiving the focused chat hides its tab and leaves its running connection in the background", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const previousWorkspace = workspaceStore.getState();
  const previousShell = useShell.getState();
  const cwd = "/work/title-bar";
  const id = "archive-focused-tab";
  const homeConnection = "archive-focus-home";
  const path = "/sessions/archive-focused-tab.jsonl";
  const tab = { ...newWorkspaceTab(cwd, id), sessionPath: path };
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    workspaceStore.setState({ cwd, connectionId: id, runtimeTarget: "desktop", liveSessions: [] });
    useShell.setState({ workspaces: [tab, { ...newHomeWorkspace(cwd), connectionId: homeConnection }], activeWorkspaceId: tab.id });
    connections.set(id, { token: Symbol(id), cwd });
    connections.set(homeConnection, { token: Symbol(homeConnection), cwd });
    patchConnectionSnapshot(id, { transcript: { ...emptyTranscript(), running: true } });
    await act(async () => root.render(<SessionQueries><SessionTabs /></SessionQueries>));
    expect(host.querySelector('[role="tab"][aria-selected="true"]')).not.toBeNull();

    await act(async () => archiveSession(path));
    expect(host.querySelector('[role="tab"]')).toBeNull();
    expect(useShell.getState().activeWorkspaceId).toBe(HOME_WORKSPACE_ID);
    expect(connections.has(id)).toBe(true);
    expect(snapshots.get(id)?.transcript.running).toBe(true);

    await act(async () => restoreSession(path));
    expect(host.querySelector('[role="tab"][aria-selected="false"]')).not.toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    restoreSession(path);
    for (const connection of [id, homeConnection]) {
      connections.delete(connection);
      snapshots.delete(connection);
    }
    workspaceStore.setState(previousWorkspace);
    useShell.setState(previousShell);
    vi.unstubAllGlobals();
  }
});

test("closing the focused title tab keeps its session running and reopens the same connection", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const previousWorkspace = workspaceStore.getState();
  const previousShell = useShell.getState();
  const cwd = "/work/title-bar";
  const id = "close-focused-tab";
  const homeConnection = "close-focus-home";
  const path = "/sessions/close-focused-tab.jsonl";
  const tab = { ...newWorkspaceTab(cwd, id), sessionPath: path };
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    workspaceStore.setState({ cwd, connectionId: id, runtimeTarget: "desktop", liveSessions: [] });
    useShell.setState({ workspaces: [tab, { ...newHomeWorkspace(cwd), connectionId: homeConnection }], activeWorkspaceId: tab.id });
    connections.set(id, { token: Symbol(id), cwd });
    connections.set(homeConnection, { token: Symbol(homeConnection), cwd });
    patchConnectionSnapshot(homeConnection, { connection: "online" });
    patchConnectionSnapshot(id, {
      connection: "online",
      state: {
        sessionId: id, sessionFile: path, sessionName: "Running chat", messageCount: 1, pendingMessageCount: 0,
        thinkingLevel: "off", isStreaming: true, isCompacting: false,
        steeringMode: "all", followUpMode: "all", autoCompactionEnabled: false,
      },
      transcript: { ...emptyTranscript(), running: true },
    });
    await act(async () => root.render(<SessionQueries><SessionTabs /></SessionQueries>));
    const close = host.querySelector<HTMLButtonElement>('[data-title-tab-id] button[aria-label="关闭标签页"]');
    expect(close).not.toBeNull();
    await act(async () => close!.click());
    expect(host.querySelector('[role="tab"]')).toBeNull();
    expect(useShell.getState().activeWorkspaceId).toBe(HOME_WORKSPACE_ID);
    expect(useShell.getState().workspaces.map(workspace => workspace.id)).toEqual([HOME_WORKSPACE_ID]);
    expect(useArchivedSessionPaths.getState().has(path)).toBe(false);
    expect(workspaceStore.getState().liveSessions.some(session => session.path === path)).toBe(true);
    expect(snapshots.get(id)?.transcript.running).toBe(true);

    await act(async () => workspaceTabs.openSession({ path, cwd }));
    expect(host.querySelector('[role="tab"][aria-selected="true"]')?.getAttribute("title")).toBe("Running chat · 运行中");
    expect(workspaceStore.getState().connectionId).toBe(id);
    expect(snapshots.get(id)?.transcript.running).toBe(true);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    for (const connection of [id, homeConnection]) {
      connections.delete(connection);
      snapshots.delete(connection);
    }
    sessionOwners.delete(path);
    workspaceStore.setState(previousWorkspace);
    useShell.setState(previousShell);
    vi.unstubAllGlobals();
  }
});

function SessionTabs() {
  useWorkspaceTabsEffects();
  return <TitleBar railsHidden={false} />;
}

test("the title bar shows a background tab once its conversation starts, even when the live session count is unchanged", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const previousWorkspace = workspaceStore.getState();
  const previousShell = useShell.getState();
  const cwd = "/work/title-bar";
  const viewing = "viewing-fixture";
  const earlier = "earlier-fixture";
  const preparing = "preparing-fixture";
  const sessionFile = (id: string) => `/sessions/${id}.jsonl`;
  const initialState = (id: string): RpcSessionState => ({
    sessionId: id, sessionFile: sessionFile(id), messageCount: 0, pendingMessageCount: 0,
    thinkingLevel: "off", isStreaming: false, isCompacting: false,
    steeringMode: "all", followUpMode: "all", autoCompactionEnabled: false,
  });
  const transcript = (content: string) => ({ ...emptyTranscript(), messages: [{ id: "user", message: { role: "user" as const, content } }] });
  const active = { ...newWorkspaceTab(cwd, viewing), title: "当前会话" };
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const labels = () => [...host.querySelectorAll('[role="tab"]')].map(tab => tab.getAttribute("title"));
  try {
    workspaceStore.setState({ cwd, connectionId: viewing, runtimeTarget: "desktop", state: null, liveSessions: [] });
    useShell.setState({ workspaces: [active], activeWorkspaceId: active.id });
    for (const id of [viewing, earlier, preparing]) connections.set(id, { token: Symbol(id), cwd });
    patchConnectionSnapshot(earlier, { connection: "online", state: initialState(earlier), transcript: transcript("已有后台对话") });
    patchConnectionSnapshot(preparing, { connection: "online", state: initialState(preparing) });
    await act(async () => root.render(<SessionQueries><SessionTabs /></SessionQueries>));
    expect(labels()).toEqual(["当前会话", "已有后台对话"]);
    expect(workspaceStore.getState().liveSessions).toHaveLength(1);

    await act(async () => {
      connections.delete(earlier);
      patchConnectionSnapshot(preparing, { transcript: transcript("新后台对话") });
    });
    expect(workspaceStore.getState().liveSessions).toHaveLength(1);
    expect(labels()).toEqual(["当前会话", "已有后台对话", "新后台对话"]);
    expect(host.querySelector('[aria-selected="true"]')?.textContent).toBe("当前会话");
  } finally {
    await act(async () => root.unmount());
    host.remove();
    for (const id of [viewing, earlier, preparing]) {
      connections.delete(id);
      snapshots.delete(id);
      sessionOwners.delete(sessionFile(id));
    }
    workspaceStore.setState(previousWorkspace);
    useShell.setState(previousShell);
    vi.unstubAllGlobals();
  }
});

test("known tab title renders immediately while connecting and preserves DOM identity when sessionPath lands", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const previousWorkspace = workspaceStore.getState();
  const previousShell = useShell.getState();
  const cwd = "/work/title-bar";
  const id = "stable-key-conn";
  const tab = { ...newWorkspaceTab(cwd, id), title: "宇宙大爆炸详解" };
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    workspaceStore.setState({ cwd, connectionId: id, liveSessions: [] });
    useShell.setState({ workspaces: [tab, newHomeWorkspace(cwd)], activeWorkspaceId: tab.id });
    patchConnectionSnapshot(id, { connection: "connecting" });
    await act(async () => root.render(<SessionQueries><TitleBar railsHidden={false} /></SessionQueries>));
    const button = host.querySelector<HTMLButtonElement>('[role="tab"]')!;
    expect(button.textContent).toBe("宇宙大爆炸详解");
    expect(button.querySelector(".animate-pulse")).toBeNull();

    // sessionPath 到位后 React key 不切换（始终使用 workspace.id），DOM 节点原位保留不卸载重挂。
    await act(async () => {
      useShell.getState().updateWorkspace(tab.id, { sessionPath: "/sessions/big-bang.jsonl" });
    });
    expect(host.querySelector<HTMLButtonElement>('[role="tab"]')).toBe(button);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    snapshots.delete(id);
    workspaceStore.setState(previousWorkspace);
    useShell.setState(previousShell);
    vi.unstubAllGlobals();
  }
});
