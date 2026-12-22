import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, test, vi } from "vitest";
import { useWorkspace } from "../../lib/store";
import type { DingtalkDevTask, DingtalkPreparedTask, DingtalkRecord, DingtalkStatusReport } from "../../lib/dingtalk";
import { useProjects } from "../../lib/projects";
import { DingtalkView } from "./DingtalkView";
import { DevelopmentSessionBar } from "./DevelopmentSessionBar";
import { openDevelopmentSession } from "./model/development";
import { InboxView } from "../inbox/InboxView";
import { inboxLinksFor, resetInboxLinksCache } from "../inbox/model/inboxLinks";

const api = vi.hoisted(() => ({ invoke: vi.fn(), open: vi.fn(), state: vi.fn(), send: vi.fn(), cwd: vi.fn(), roots: vi.fn(), contextArmed: false }));
vi.mock("@tauri-apps/api/core", () => ({ isTauri: () => true, invoke: api.invoke }));
vi.mock("../shell/chrome", () => ({ TrafficLightSpacer: () => null }));
vi.mock("../shell/use-workspace-tabs", () => ({ useWorkspaceTabs: () => ({ openSession: api.open }) }));
vi.mock("../../lib/rpc", async (actual) => ({ ...await actual<typeof import("../../lib/rpc")>(),
  connectionOwningSession: () => "dev-connection", connectionCwd: api.cwd,
  // 规范走 /gui-channel-context 装进系统提示：收到它就把状态置为已装上。
  request: async (cmd: { message?: string }) => { if (cmd.message?.startsWith("/gui-channel-context")) { api.contextArmed = true; return {}; } return api.state(cmd); },
  connectionSnapshot: () => ({state: {sessionFile: projectSession.sessionPath}, statuses: {"gui-workspace": JSON.stringify({roots: ["/plugin"]}), ...(api.contextArmed ? {"gui-channel-context": JSON.stringify({armed: true})} : {})}}), sendPrompt: api.send, setSessionRoots: api.roots,
}));
vi.mock("../chat/ChatPane", () => ({ ChatPane: () => null }));

const task: DingtalkDevTask = { branch: "orbit/dingtalk-example", baseBranch: "release/qa", baseSha: "ab1234", remote: "origin",
  worktree: "/tasks/qa", sessionPath: "/sessions/qa.jsonl", mr: null };
const record: DingtalkRecord = { id: "r", conversationId: "cid", bindingId: "b", cwd: "/repo", sessionPath: "/sessions/readonly.jsonl",
  ownerProfile: "org:me", senderId: "sender", sender: "同事", title: "测试群", text: "加载一直转圈", quoted: "旧版正常", status: "sent",
  createdAt: Date.now() - 15 * 3600000, receivedAt: 1, reply: "收到", auto: false, attempts: 1, notes: [], confidence: null, needsHuman: false,
  draft: "收到", error: "", sentAt: 2, eventKey: "e", messageId: "m" };
// 宿主把 /repo 检出到独立工作树，会话在那里开；/plugin 不是 Git 仓库，原样挂载。
const projectSession: DingtalkPreparedTask = { cwd: "/tasks/direct/project", sessionPath: "/tasks/direct/sessions/task.jsonl", workspaces: [
  { root: "/repo", baseBranch: "dev", worktree: { id: "direct", project: "/repo", source: "/repo", tree: "/tasks/direct", cwd: "/tasks/direct/project", branch: "orbit/direct", base: "ab1234", sessionPath: "/tasks/direct/sessions/task.jsonl" } },
  { root: "/plugin", baseBranch: "dev" },
] };
const mr = { repo: "qa/chat", number: 9, url: "https://git.example/qa/chat/-/merge_requests/9" };

function Panels() {
  const panel = useWorkspace(s => s.panel);
  if (panel === "dingtalk") return <DingtalkView />;
  if (panel === "inbox") return <InboxView />;
  return <DevelopmentSessionBar sessionFile={projectSession.sessionPath} />;
}

const button = (label: string) => [...document.querySelectorAll("button")].find(b => b.textContent?.trim() === label);
async function click(label: string) {
  await vi.waitFor(() => expect(button(label)?.disabled).toBe(false));
  await act(async () => button(label)!.click());
}

afterEach(() => { vi.resetAllMocks(); api.contextArmed = false; vi.unstubAllGlobals(); localStorage.clear(); resetInboxLinksCache(); });

test("a sent @ opens in its multi-root project while its earlier worktree and exact MR remain accessible", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const binding = { id: "b", conversationId: "cid", cwd: "/repo", enabled: true };
  const status = { auth: { ownerProfile: record.ownerProfile, authenticated: true }, config: { enabled: true, bindings: [binding] },
    dws: { installed: true }, install: {}, login: {}, listener: { state: "online" }, counts: { waiting: 0 } };
  let stored = { ...record, devTask: { ...task, mr } };
  const other = { ...record, id: "unrelated", text: "另一条问题" };
  api.invoke.mockImplementation(async (op) => {
    switch (op) {
      case "dingtalk_status": return status;
      case "dingtalk_inbox": return [other, stored];
      case "dingtalk_task_prepare": stored = { ...stored, taskSession: { cwd: projectSession.cwd, sessionPath: projectSession.sessionPath }, taskWorkspaces: projectSession.workspaces }; return projectSession;
      case "dingtalk_task_context": return { quoted: record.quoted, thread: [] };
      case "gitlab_status": return { connected: true, url: "https://git.example" };
      case "git_github_status": return { connected: false };
      case "gitlab_repo": return mr.repo;
      case "gitlab_list_todos": case "gitlab_list_work_items": return [];
      case "gitlab_work_item": return { ...mr, kind: "pr", labels: [], assignees: [], state: "open", draft: true, updatedAt: "2026-01-02T12:00:00Z", title: "Draft: 修复加载状态" };
      case "gitlab_work_item_details": return { body: "在 QA 构建复测", baseRefName: task.baseBranch, headRefName: task.branch };
      case "gitlab_work_item_thread": return { comments: [] };
      case "gitlab_mr_diff": return { patch: "", files: [] };
      default: throw new Error(`unexpected ${op}`);
    }
  });
  useProjects.setState({ projects: [{ path: record.cwd, name: "绑定项目", roots: ["/plugin"] }] });
  api.cwd.mockReturnValue(projectSession.cwd);
  api.state.mockResolvedValue({ sessionFile: projectSession.sessionPath, messageCount: 0, isStreaming: false });
  api.send.mockImplementation(async (_cmd, _id, _running, check) => check());
  const scroll = HTMLElement.prototype.scrollIntoView;
  HTMLElement.prototype.scrollIntoView = vi.fn();
  const original = useWorkspace.getState();
  useWorkspace.setState({runtimeTarget:"desktop", panel:"dingtalk", cwd:"/repo", workspaceMode:"project"});
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await act(async () => root.render(<QueryClientProvider client={client}><Panels /></QueryClientProvider>));
    await click("全部");
    const row = () => host.querySelector<HTMLButtonElement>(`button[title="${record.text}"]`);
    await vi.waitFor(() => expect(row()?.querySelector(".text-2xs.tabular-nums")?.textContent).toMatch(/15/));
    await act(async () => row()!.click());
    expect(host.textContent).not.toContain("草稿 MR 标题");
    expect(host.textContent).not.toContain("MR 目标分支");
    await click("交给 agent");
    await vi.waitFor(() => expect(api.send).toHaveBeenCalledOnce());
    expect(api.invoke).toHaveBeenCalledWith("dingtalk_task_prepare", {id:record.id, extraRoots:["/plugin"]});
    expect(api.open).toHaveBeenCalledWith({path:projectSession.sessionPath,cwd:projectSession.cwd});
    expect(api.roots).toHaveBeenCalledWith(["/plugin"], "dev-connection");
    expect(api.send.mock.calls[0][0].message).toContain(record.text);
    expect(api.send.mock.calls[0][0].message).toContain("/repo → /tasks/direct/project：分支 orbit/direct，基于 dev（ab1234）");
    expect(api.cwd).toHaveReturnedWith(projectSession.cwd);
    expect(api.invoke.mock.calls.some(([op]) => op === "dingtalk_task_publish")).toBe(false);
    await click("钉钉原消息 · 测试群");
    await vi.waitFor(() => expect(row()?.getAttribute("aria-current")).toBe("true"));
    expect(button("打开开发会话")).toBeTruthy();
    expect(button("历史工作树会话")).toBeTruthy();
    await click("收件箱查看 MR !9");
    await vi.waitFor(() => expect(host.querySelector("h2")?.textContent).toBe("Draft: 修复加载状态"));
    expect(inboxLinksFor("gitlab:qa/chat:pr:9")).toMatchObject([{cwd:task.worktree,sessionFile:task.sessionPath}]);
    await click("查看钉钉原消息");
    await vi.waitFor(() => expect(row()?.getAttribute("aria-current")).toBe("true"));
    expect(host.querySelector("h2")?.textContent).toBe(record.text);
  } finally {
    await act(async () => root.unmount()); client.clear(); host.remove(); useWorkspace.setState(original);
    HTMLElement.prototype.scrollIntoView = scroll;
  }
});

test("a reopened task reuses its conversation and a fallback Pi session never receives the group message", async () => {
  useProjects.setState({ projects: [{ path: record.cwd, name: "绑定项目", roots: ["/plugin"] }] });
  const status = () => ({ auth: { authenticated: true, ownerProfile: record.ownerProfile }, config: { bindings: [{ id: record.bindingId, conversationId: record.conversationId, cwd: record.cwd, enabled: true }] } } as DingtalkStatusReport);
  api.cwd.mockReturnValue(projectSession.cwd);
  await expect(openDevelopmentSession(record, { ...projectSession, workspaces: [{ ...projectSession.workspaces[0], root: "/elsewhere" }] }, api.open, status)).rejects.toThrow("项目绑定已变更");
  expect(api.open).not.toHaveBeenCalled();
  api.state.mockResolvedValue({sessionFile:projectSession.sessionPath,messageCount:2,isStreaming:false});
  await openDevelopmentSession(record, projectSession, api.open, status);
  expect(api.send).not.toHaveBeenCalled();
  api.state.mockResolvedValue({sessionFile:record.sessionPath,messageCount:0});
  await expect(openDevelopmentSession(record, projectSession, api.open, status)).rejects.toThrow("选定的开发会话");
  expect(api.send).not.toHaveBeenCalled();
});

test("baseBranchPrompt renders one-click branch chips that invoke confirmed prepare", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const binding = { id: "b", conversationId: "cid", cwd: "/repo", enabled: true };
  const status = { auth: { ownerProfile: record.ownerProfile, authenticated: true }, config: { enabled: true, bindings: [binding] },
    dws: { installed: true }, install: {}, login: {}, listener: { state: "online" }, counts: { waiting: 1 } };
  let stored: DingtalkRecord = {
    ...record,
    status: "needs_you",
    orbitOnly: true,
    needsHuman: true,
    error: "无法从本条需求核实指定的基线分支「qa」（默认基线：dev），请在 Orbit 中确认。",
    baseBranchPrompt: { requested: "qa", defaultBranch: "dev", candidates: ["release/qa", "dev"] },
  };
  api.invoke.mockImplementation(async (op) => {
    switch (op) {
      case "dingtalk_status": return status;
      case "dingtalk_inbox": return [stored];
      case "dingtalk_task_prepare":
        stored = { ...stored, baseBranchPrompt: undefined, error: "", taskSession: { cwd: projectSession.cwd, sessionPath: projectSession.sessionPath }, taskWorkspaces: projectSession.workspaces };
        return projectSession;
      case "dingtalk_task_context": return { quoted: record.quoted, taskBrief: "调整气泡间距", thread: [] };
      default: throw new Error(`unexpected ${op}`);
    }
  });
  useProjects.setState({ projects: [{ path: record.cwd, name: "绑定项目", roots: ["/plugin"] }] });
  api.cwd.mockReturnValue(projectSession.cwd);
  api.state.mockResolvedValue({ sessionFile: projectSession.sessionPath, messageCount: 0, isStreaming: false });
  api.send.mockImplementation(async (_cmd, _id, _running, check) => check());
  const scroll = HTMLElement.prototype.scrollIntoView;
  HTMLElement.prototype.scrollIntoView = vi.fn();
  const original = useWorkspace.getState();
  useWorkspace.setState({ runtimeTarget: "desktop", panel: "dingtalk", cwd: "/repo", workspaceMode: "project" });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await act(async () => root.render(<QueryClientProvider client={client}><Panels /></QueryClientProvider>));
    await vi.waitFor(() => expect(button("按 dev 开工（默认）")).toBeTruthy());
    expect(button("按 release/qa 开工")).toBeTruthy();
    await click("按 dev 开工（默认）");
    await vi.waitFor(() => expect(api.send).toHaveBeenCalledOnce());
    expect(api.invoke).toHaveBeenCalledWith("dingtalk_task_prepare", {
      id: record.id,
      extraRoots: ["/plugin"],
      baseBranch: "dev",
      confirmedBase: true,
    });
    expect(api.send.mock.calls[0][0].message).toContain("调整气泡间距");
  } finally {
    await act(async () => root.unmount()); client.clear(); host.remove(); useWorkspace.setState(original);
    HTMLElement.prototype.scrollIntoView = scroll;
  }
});
