// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Session } from "../../../lib/protocol";

const native = vi.hoisted(() => ({ invoke: vi.fn() }));
const renderSessionIcon = vi.hoisted(() => vi.fn(() => null));
vi.mock("../../../components/Icon", () => ({ Icon: renderSessionIcon }));
vi.mock("../../../lib/native", () => native);
vi.mock("../../../lib/runtime", async importOriginal => ({
  ...await importOriginal<typeof import("../../../lib/runtime")>(),
  native: true,
  desktopRuntime: () => true,
}));
vi.mock("../chrome", () => ({ DevModeSlot: () => null, TabVisitNav: () => null, ResizeHandle: () => null, TitleIconButton: () => null, IS_MAC: false, MOD: "⌘" }));
vi.mock("../files/FileTree", () => ({ FileTree: () => null }));
vi.mock("../../source-control/ui/GitChangesPanel", () => ({ GitChangesPanel: () => null }));
vi.mock("./ProjectsSection", () => ({ ProjectsSection: ({ currentPath, projects }: { currentPath: string; projects: { path: string }[] }) =>
  <div data-project-current={currentPath}>{projects.map(project => <span key={project.path} data-project-path={project.path} />)}</div> }));
vi.mock("./ProjectContextMenu", () => ({ ProjectContextMenu: () => null }));
vi.mock("./ProjectEditorDialog", () => ({ ProjectEditorDialog: () => null }));
vi.mock("./ProjectDirectoryPicker", () => ({ ProjectDirectoryPicker: () => null }));
vi.mock("../../settings/SettingsNav", () => ({ SettingsNav: () => null }));
vi.mock("../tabs/useWorkspaceDiff", () => ({ useWorkspaceDiff: () => undefined }));
vi.mock("../../../lib/desktop-update", () => ({ installDesktopUpdate: vi.fn(), requestUpdateRestart: vi.fn(), useDesktopUpdate: () => null }));

import { SessionSidebar } from "../sessions/SessionSidebar";
import { ProjectRail } from "./ProjectRail";
import { TitleBar } from "../tabs/TitleBar";
import { HOME_WORKSPACE_ID, newHomeWorkspace, newWorkspaceTab, useShell } from "../shellStore";
import { queryClient, retireSession } from "../../../lib/rpc";
import { useWorkspace } from "../../../lib/store";
import { restoreSession } from "../../../lib/session-archive";
import { rememberWorktreeProjects, useWorktreeProjects } from "../../../lib/worktree-projects";
import { workspaceTabs } from "../use-workspace-tabs";
import { dayStart } from "../sessions/session-day";

const cwd = "/work/sidebar-project";
const makeSession = (name: string, day: number): Session => ({
  path: `/sessions/${name}.jsonl`, id: name, cwd, name,
  modified: new Date(dayStart(Date.now(), day)).toISOString(), firstMessage: "", messageCount: 1,
});
const recent = makeSession("Today", 0);
const old = makeSession("Yesterday", -1);
const listKey = ["pi", "sessions", cwd];
const onSearch = () => undefined;
let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  useWorkspace.getState().set({ cwd, homeDir: "", panel: "chat", runtimeTarget: "desktop", liveSessions: [] });
  queryClient.setQueryData(listKey, [recent, old]);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  queryClient.clear();
  vi.unstubAllGlobals();
  native.invoke.mockReset();
  renderSessionIcon.mockClear();
});

const row = (session: Session) => host.querySelector(`[data-session-card="${session.path}"]`);

it("keeps surviving rows mounted and ignores a list refresh taken before deletion", async () => {
  let answer!: (sessions: Session[]) => void;
  native.invoke.mockImplementation((operation: string) => {
    if (operation === "list_sessions") return new Promise(resolve => { answer = resolve; });
    return Promise.resolve();
  });
  await act(async () => root.render(<QueryClientProvider client={queryClient}><ProjectRail visible onSearch={onSearch} /></QueryClientProvider>));
  expect(row(recent)).not.toBeNull();
  const survivingRow = row(old);
  expect(survivingRow).not.toBeNull();

  let refresh!: Promise<void>;
  await act(async () => { refresh = queryClient.refetchQueries({ queryKey: listKey }); });
  await act(async () => { await retireSession(recent.path); });
  await vi.waitFor(() => expect(queryClient.getQueryData(listKey)).toEqual([old]));
  await act(async () => { answer([recent, old]); await refresh; });
  await vi.waitFor(() => expect(row(recent)).toBeNull());
  expect(host.querySelector('section[aria-label="今天"]')).toBeNull();
  expect(host.querySelector('section[aria-label="昨天"]')).not.toBeNull();
  expect(row(old)).toBe(survivingRow);
});

it("does not rerender session rows for parent renders or streaming text", async () => {
  const render = (frame: number) => root.render(<QueryClientProvider client={queryClient}>
    <div data-parent-frame={frame}><ProjectRail visible onSearch={onSearch} /></div>
  </QueryClientProvider>);
  await act(async () => { render(0); });
  expect(renderSessionIcon).toHaveBeenCalled();
  renderSessionIcon.mockClear();
  await act(async () => {
    render(1);
    const state = useWorkspace.getState();
    state.set({ transcript: { ...state.transcript, error: "stream frame" } });
  });
  expect(renderSessionIcon).not.toHaveBeenCalled();
});

it.each(["rail", "sidebar"])("archives from the %s and keeps the conversation hidden after it is saved", async source => {
  const session = makeSession(`archive-from-${source}`, 0);
  const live = { path: session.path, cwd, title: session.name!, running: true, modified: session.modified };
  const openedTab = { ...newWorkspaceTab(cwd, `conn-${source}`), sessionPath: session.path, title: session.name! };
  const previousShell = useShell.getState();
  useWorkspace.getState().set({ workspaceMode: "project", liveSessions: [live] });
  useShell.setState({ workspaces: [openedTab, newHomeWorkspace(cwd)], activeWorkspaceId: openedTab.id });
  const saved = [recent, session];
  native.invoke.mockImplementation(async (operation: string) => operation === "list_sessions" ? saved : null);
  const show = vi.spyOn(workspaceTabs, "show").mockResolvedValue();
  const open = vi.spyOn(workspaceTabs, "openSession").mockResolvedValue();
  try {
    await act(async () => root.render(<QueryClientProvider client={queryClient}>
      <div data-list="rail"><ProjectRail visible onSearch={onSearch} /></div>
      <div data-list="sidebar"><SessionSidebar visible railVisible onSearch={onSearch} /></div>
      <div data-list="header"><TitleBar railsHidden={false} /></div>
    </QueryClientProvider>));
    const selector = `[data-session-card="${session.path}"]`;
    const tab = (row: Session) => `[data-title-session-path="${row.path}"]`;
    expect(host.querySelectorAll(selector)).toHaveLength(2);
    // 顶部 header 只显示用户实际打开的标签，不再把磁盘里的历史会话 recent 自动带进 header。
    expect(host.querySelectorAll(tab(session))).toHaveLength(1);
    expect(host.querySelector(tab(recent))).toBeNull();
    const button = host.querySelector<HTMLButtonElement>(`[data-list="${source}"] ${selector} button[title="归档聊天"]`);
    expect(button).not.toBeNull();
    await act(async () => button!.click());
    expect(host.querySelectorAll(selector)).toHaveLength(0);
    expect(host.querySelector(tab(session))).toBeNull();
    expect(open).not.toHaveBeenCalled();
    expect(useWorkspace.getState().liveSessions).toEqual([live]);

    await act(async () => {
      useWorkspace.getState().set({ liveSessions: [{ ...live, running: false }] });
      await queryClient.refetchQueries({ queryKey: listKey });
    });
    expect(queryClient.getQueryData(listKey)).toEqual(saved);
    await vi.waitFor(() => expect(row(old)).toBeNull());
    expect(host.querySelectorAll(selector)).toHaveLength(0);
    expect(host.querySelectorAll(`[data-session-card="${recent.path}"]`)).toHaveLength(2);
    expect(host.querySelector(tab(session))).toBeNull();
    expect(native.invoke).not.toHaveBeenCalledWith("delete_session", expect.anything());

    await act(async () => restoreSession(session.path));
    expect(host.querySelectorAll(selector)).toHaveLength(2);
    const restored = host.querySelector<HTMLButtonElement>(`${tab(session)} [role="tab"]`);
    expect(restored?.textContent).toBe(session.name!);
    // 设为非激活后点击 header 标签应调用 tabs.show 回到原工作区。
    await act(async () => useShell.setState({ activeWorkspaceId: HOME_WORKSPACE_ID }));
    await act(async () => restored!.click());
    expect(show).toHaveBeenCalledWith(openedTab.id);
  } finally {
    show.mockRestore();
    open.mockRestore();
    await act(async () => restoreSession(session.path));
    useShell.setState(previousShell);
  }
});

it("does not flood the title bar with saved history and closing an opened tab keeps both sidebars intact", async () => {
  const session = makeSession("close-opened-tab", 0);
  const saved = [recent, session];
  const previousShell = useShell.getState();
  useWorkspace.getState().set({ workspaceMode: "project" });
  useShell.setState({ workspaces: [newHomeWorkspace(cwd)], activeWorkspaceId: HOME_WORKSPACE_ID });
  queryClient.setQueryData(listKey, saved);
  native.invoke.mockImplementation(async (operation: string) => operation === "list_sessions" ? [...saved] : null);
  const titleTab = `[data-title-session-path="${session.path}"]`;
  const sessionCard = `[data-session-card="${session.path}"]`;
  try {
    await act(async () => root.render(<QueryClientProvider client={queryClient}>
      <ProjectRail visible onSearch={onSearch} />
      <SessionSidebar visible railVisible onSearch={onSearch} />
      <TitleBar railsHidden={false} />
    </QueryClientProvider>));
    // 打开项目时，磁盘里的历史会话只留在侧栏，不自动灌进顶部标签栏。
    expect(host.querySelectorAll('[data-title-tab-strip] [role="tab"]')).toHaveLength(0);
    expect(host.querySelectorAll(sessionCard)).toHaveLength(2);

    // 显式打开一个会话标签后出现在 header，关闭它只移除标签，不影响侧栏历史。
    const openedTab = { ...newWorkspaceTab(cwd, "conn-opened"), sessionPath: session.path, title: session.name! };
    await act(async () => useShell.setState({ workspaces: [openedTab, newHomeWorkspace(cwd)], activeWorkspaceId: openedTab.id }));
    const close = host.querySelector<HTMLButtonElement>(`${titleTab} button[title="关闭标签页"]`);
    expect(close).not.toBeNull();
    await act(async () => close!.click());
    await act(async () => { await queryClient.refetchQueries({ queryKey: listKey }); });
    expect(host.querySelector(titleTab)).toBeNull();
    expect(host.querySelectorAll('[data-title-tab-strip] [role="tab"]')).toHaveLength(0);
    expect(host.querySelectorAll(sessionCard)).toHaveLength(2);
    expect(queryClient.getQueryData(listKey)).toEqual(saved);
  } finally {
    await act(async () => useShell.getState().setTitleSessionClosed(session.path, false));
    useShell.setState(previousShell);
  }
});

it("rerenders only the session being renamed in the workspace sidebar", async () => {
  useWorkspace.getState().set({ workspaceMode: "project" });
  native.invoke.mockResolvedValue(null);
  await act(async () => root.render(<QueryClientProvider client={queryClient}>
    <SessionSidebar visible railVisible onSearch={onSearch} />
  </QueryClientProvider>));
  const target = row(old)?.querySelector('[role="button"]');
  expect(target).toBeTruthy();
  renderSessionIcon.mockClear();
  await act(async () => { target!.dispatchEvent(new KeyboardEvent("keydown", { key: "F2", bubbles: true })); });
  expect(row(old)?.querySelector("input")?.value).toBe(old.name);
  expect(row(recent)?.querySelector("input")).toBeNull();
  expect(renderSessionIcon).toHaveBeenCalledTimes(1);
});


it("shows each checkout's starting version beside its session title", async () => {
  const commit = "67d8e0a8c12191c5a662dbc1a37749efb82f3d7f";
  const versions = [
    { reference: "refs/heads/main", label: "main" },
    { reference: "refs/remotes/origin/feature/long-branch-name", label: "origin/feature/long-branch-name" },
    { reference: "refs/tags/v1.0", label: "v1.0" },
    { reference: undefined, label: "67d8e0a8" },
  ];
  const sessions = versions.map(({ reference }, index) => ({
    ...makeSession(`Worktree ${index}`, 0),
    cwd: `/managed/checkout-${index}`,
    worktreeBase: { reference, commit },
  }));
  const listed = [recent, ...sessions];
  useWorkspace.getState().set({ workspaceMode: "project" });
  native.invoke.mockImplementation(async (operation: string) => operation === "list_sessions" ? listed : null);
  queryClient.setQueryData(listKey, listed);
  await act(async () => root.render(<QueryClientProvider client={queryClient}>
    <div data-list="rail"><ProjectRail visible onSearch={onSearch} /></div>
    <div data-list="sidebar"><SessionSidebar visible railVisible onSearch={onSearch} /></div>
  </QueryClientProvider>));

  sessions.forEach((session, index) => {
    const railRow = row(session)!;
    const badge = railRow.querySelector('span[title*="起始提交"]');
    expect(badge?.textContent).toBe(versions[index].label);
    expect(badge?.previousElementSibling?.textContent).toBe(session.name);
    expect(badge?.getAttribute("title")).toContain(commit);
    expect(railRow.querySelector('button[title="归档聊天"]')).not.toBeNull();
    const sidebarRow = host.querySelector(`[data-list="sidebar"] [data-session-card="${session.path}"]`);
    expect(sidebarRow?.querySelector('span[title*="起始提交"]')?.textContent).toBe(`独立工作树 · ${versions[index].label}`);
  });
  expect(row(recent)?.querySelector('span[title*="起始提交"]')).toBeNull();
});

it("keeps the owner project selected and opens a sibling in its actual checkout", async () => {
  const one = "/managed/checkout-one";
  const two = "/managed/checkout-two";
  const sibling = { ...recent, cwd: two };
  const ownerMap = useWorktreeProjects.getState();
  rememberWorktreeProjects([{ cwd: one, project: cwd }, { cwd: two, project: cwd }]);
  queryClient.setQueryData(listKey, [sibling]);
  useWorkspace.getState().set({ workspaceMode: "project", cwd: one });
  native.invoke.mockImplementation(async (operation: string) => operation === "list_sessions" ? [sibling] : null);
  const open = vi.spyOn(workspaceTabs, "openSession").mockResolvedValue();
  try {
    await act(async () => root.render(<QueryClientProvider client={queryClient}><ProjectRail visible onSearch={onSearch} /></QueryClientProvider>));
    expect(host.querySelector("[data-project-current]")?.getAttribute("data-project-current")).toBe(cwd);
    expect(host.querySelector(`[data-project-path="${one}"]`)).toBeNull();
    const siblingRow = row(sibling) as HTMLElement;
    expect(siblingRow).toBeTruthy();
    await act(async () => siblingRow.click());
    expect(open).toHaveBeenCalledWith(expect.objectContaining({ path: sibling.path, cwd: two, title: sibling.name }));
  } finally {
    open.mockRestore();
    useWorktreeProjects.setState(ownerMap, true);
  }
});

it("无项目对话永远排在项目上面，切进项目之后也不消失", async () => {
  const home = "/Users/me";
  const loose: Session = { ...makeSession("无项目那边", 0), cwd: home, path: "/sessions/loose.jsonl", id: "loose" };
  queryClient.setQueryData(["pi", "sessions", home], [loose]);
  useWorkspace.getState().set({ homeDir: home, cwd, workspaceMode: "project", liveSessions: [] });

  await act(async () => root.render(<QueryClientProvider client={queryClient}><ProjectRail visible onSearch={onSearch} /></QueryClientProvider>));

  const section = () => host.querySelector('section[aria-label="无项目对话"]');
  expect(section()).not.toBeNull();
  expect(section()?.textContent).toContain("无项目对话");
  // 只是一个分区标题（和「项目」同一个组件），不是一行可点的东西。
  expect(section()?.textContent).not.toMatch(/无项目对话[\s\S]*\d$/);
  // 主目录的会话挂在这一段里，不再混进项目的日期分组。
  await vi.waitFor(() => expect(row(loose)).not.toBeNull());
  expect(section()?.contains(row(loose))).toBe(true);
  expect(host.querySelector('section[aria-label="今天"]')?.contains(row(loose))).toBe(false);
  // 加号在主目录开一条新会话。
  const create = vi.spyOn(workspaceTabs, "create").mockResolvedValue();
  const plus = [...(section()?.querySelectorAll("button") ?? [])].find(button => button.getAttribute("aria-label") === "在主目录新建会话");
  await act(async () => plus?.click());
  expect(create).toHaveBeenCalledWith(home);
});
