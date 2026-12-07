import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { DingtalkRecord } from "../../../lib/dingtalk";
import type { Event } from "../../../lib/protocol";
import { useProjects } from "../../../lib/projects";
import { developRequest } from "./autoDevelopment";

const f = vi.hoisted(() => ({ prepare: vi.fn(), finish: vi.fn(), context: vi.fn(), retryMr: vi.fn(), inbox: vi.fn(), status: vi.fn(), open: vi.fn(), gitlab: vi.fn(), skills: vi.fn(),
  cwd: vi.fn(), owner: vi.fn(), snapshot: vi.fn(), request: vi.fn(), events: vi.fn(), watch: vi.fn(), prompt: vi.fn(), roots: vi.fn() }));
vi.mock("../../../lib/dingtalk", () => ({ dingtalkTaskPrepare: f.prepare, dingtalkTaskContext: f.context, dingtalkTaskRetryMr: f.retryMr, dingtalkTaskFinish: f.finish, dingtalkInbox: f.inbox, dingtalkStatus: f.status, dingtalkTaskGitlab: f.gitlab, dingtalkSkills: f.skills }));
vi.mock("../../../lib/rpc", () => ({ connectionCwd: f.cwd, connectionOwningSession: f.owner, connectionSnapshot: f.snapshot, request: f.request, subscribeSessionEvents: f.events, subscribeSnapshot: f.watch, setSessionRoots: f.roots }));
vi.mock("../../../lib/rpc-session", () => ({ sendPrompt: f.prompt }));
vi.mock("../../shell/use-workspace-tabs", () => ({ workspaceTabs: { openBackground: f.open } }));

const record = { id: "blue", text: "给插件页面加个蓝色背景块", quoted: "插件里的卡片", ownerProfile: "org:me", senderId: "sender", bindingId: "bind", conversationId: "group", cwd: "/project", draftRun: "claim" } as DingtalkRecord;
const task = { cwd: record.cwd, sessionPath: "/sessions/task" };
const binding = { id: record.bindingId, conversationId: record.conversationId, cwd: record.cwd, enabled: true, allowAutoDevelop: true, allowedSenders: [] };
const status = { auth: { ownerProfile: record.ownerProfile, authenticated: true }, config: { enabled: true, bindings: [binding] } };
let state: { sessionFile: string; messageCount: number; isStreaming: boolean };
let emit: (event: Event) => void;
let reply: string;

beforeEach(() => {
  vi.resetAllMocks();
  useProjects.setState({ projects: [{ path: "/other", name: "其他项目", roots: ["/private"] }, { path: record.cwd, name: "客户端", roots: ["/plugin", "/design"] }] });
  state = { sessionFile: task.sessionPath, messageCount: 0, isStreaming: false };
  let owner = "";
  f.owner.mockImplementation(() => owner);
  f.prepare.mockResolvedValue(task);
  f.context.mockResolvedValue({ quoted: record.quoted, thread: [] });
  f.open.mockImplementation(async () => { owner = "project-connection"; return owner; });
  f.cwd.mockReturnValue(record.cwd);
  // 规范走 /gui-channel-context 装进系统提示：request 收到它就把状态置为已装上。
  let contextArmed = false;
  f.request.mockImplementation(async (cmd: { type?: string; message?: string }) => {
    if (cmd.message?.startsWith("/gui-channel-context")) { contextArmed = true; return {}; }
    return state;
  });
  let attached: string[] = [];
  f.roots.mockImplementation(async (roots: string[]) => { attached = [...roots]; });
  f.snapshot.mockImplementation(() => ({ state, statuses: { "gui-workspace": JSON.stringify({ roots: attached }), ...(contextArmed ? { "gui-channel-context": JSON.stringify({ armed: true }) } : {}) } }));
  f.status.mockResolvedValue(status);
  f.inbox.mockResolvedValue([{ ...record, status: "running", orbitOnly: true, taskSession: task }]);
  f.events.mockImplementation((_id, listener) => { emit = event => listener({ sessionFile: task.sessionPath, event }); return vi.fn(); });
  f.watch.mockReturnValue(vi.fn());
  reply = "CONFIDENCE: 0.81\nREPLY_ACTION: answer\n\n插件卡片已使用项目主题色。";
  f.prompt.mockImplementation(async (_cmd, _id, _running, beforeSend) => {
    beforeSend();
    emit({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: reply } });
    emit({ type: "agent_settled" });
    return { disposition: "started" };
  });
});

test("a group task runs once in its ordinary project session with all configured roots", async () => {
  await developRequest(record);
  expect(f.prepare).toHaveBeenCalledExactlyOnceWith(record.id, record.draftRun);
  expect(f.open).toHaveBeenCalledExactlyOnceWith(record.cwd, { sessionPath: task.sessionPath });
  expect(f.roots).toHaveBeenCalledExactlyOnceWith(["/plugin", "/design"], "project-connection");
  expect(f.request.mock.calls.map(([cmd]) => cmd.message ?? cmd.type)).toEqual(["get_state", expect.stringContaining("/gui-channel-context")]);
  expect(f.prompt).toHaveBeenCalledOnce();
  const message = f.prompt.mock.calls[0][0].message;
  expect(message).toContain(record.text);
  expect(message).toContain(record.quoted);
  expect(message).not.toMatch(/TASK_RESULT|工作树|MR|验收目标|GitLab|\/other|CONFIDENCE/);
  // 规范在系统提示里：先读本群技能（没勾选时按 AGENTS.md）、不是需求就不建分支、结束时的输出格式。
  const context = JSON.parse(f.request.mock.calls[1][0].message.replace("/gui-channel-context ", "")).text as string;
  expect(context).toContain("这个群没有勾选技能");
  expect(context).toContain("不建分支");
  expect(context).toContain("第一行写 CONFIDENCE: 0 到 1 的把握值");
  expect(f.gitlab).not.toHaveBeenCalled();
  expect(f.finish).toHaveBeenCalledExactlyOnceWith(record.id, record.draftRun, task.sessionPath, "插件卡片已使用项目主题色。", 0.81, null, []);
});

test("whether the development session actually read the listed skills is checked from its read events, not from the prompt", async () => {
  f.status.mockResolvedValue({ ...status, config: { enabled: true, defaultSkills: ["deliver-mr", "ide-agent-team"], bindings: [binding] } });
  f.skills.mockResolvedValue([
    { name: "deliver-mr", description: "需求交付", path: "/Users/me/.agents/skills/deliver-mr/SKILL.md", dir: "/Users/me/.agents/skills/deliver-mr", scope: "user" },
    { name: "ide-agent-team", description: "IDE 组规范", path: "/project/.agents/skills/ide-agent-team/SKILL.md", dir: "/project/.agents/skills/ide-agent-team", scope: "project" },
  ]);
  f.prompt.mockImplementation(async (_cmd, _id, _running, beforeSend) => {
    beforeSend();
    emit({ type: "tool_execution_start", toolName: "read", toolCallId: "r1", args: { path: "/Users/me/.agents/skills/deliver-mr/SKILL.md" } });
    emit({ type: "tool_execution_start", toolName: "read", toolCallId: "r2", args: { path: "src/App.vue" } });
    emit({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: reply } });
    emit({ type: "agent_settled" });
    return { disposition: "started" };
  });
  await developRequest(record);
  expect(f.finish.mock.calls[0].slice(6)).toEqual([["开发会话没有读取技能：ide-agent-team"]]);
});

test("only selected group context is included and an offline repo does not block the task", async () => {
  f.status.mockResolvedValue({ ...status, config: { enabled: true, bindings: [{...binding, includeGitlab: true, taskInstructions: "沿用 qa 分支的主题"}] } });
  f.gitlab.mockImplementation(async root => { if (root === "/plugin") return "https://git.example/tools/plugin"; throw Error("offline"); });
  await developRequest(record);
  expect(f.gitlab.mock.calls.map(([cwd]) => cwd)).toEqual([record.cwd, "/plugin", "/design"]);
  expect(f.prompt.mock.calls[0][0].message).toContain("【项目目录对应的 GitLab 仓库】\n/plugin → https://git.example/tools/plugin");
  expect(f.prompt.mock.calls[0][0].message).toContain("【群绑定的补充说明】\n沿用 qa 分支的主题");
});

test("the group's skills are resolved in the project's catalog and listed by path ahead of the task", async () => {
  f.status.mockResolvedValue({ ...status, config: { enabled: true, defaultSkills: ["deliver-mr", "gone"], bindings: [{ ...binding, skills: ["ide-agent-team"] }] } });
  f.skills.mockResolvedValue([
    { name: "deliver-mr", description: "需求交付", path: "/Users/me/.agents/skills/deliver-mr/SKILL.md", dir: "/Users/me/.agents/skills/deliver-mr", scope: "user" },
    { name: "ide-agent-team", description: "IDE 组规范", path: "/project/.agents/skills/ide-agent-team/SKILL.md", dir: "/project/.agents/skills/ide-agent-team", scope: "project", triage: "- 要改代码的算需求。" },
  ]);
  await developRequest(record);
  expect(f.skills).toHaveBeenCalledExactlyOnceWith(record.cwd, ["/plugin", "/design"]);
  const context = JSON.parse(f.request.mock.calls[1][0].message.replace("/gui-channel-context ", "")).text as string;
  expect(context).toContain("/project/.agents/skills/ide-agent-team/SKILL.md");
  expect(context).not.toContain("deliver-mr", "the group's own choice replaces the default");
  expect(f.prompt.mock.calls[0][0].message).not.toContain("SKILL.md", "the user message is only the task; the skill list is in the system prompt");
});

test.each(["fallback", "detached", "attachment-failure", "stale-claim", "other-account", "already-active", "context-failure"])('%s cannot receive the group prompt', async failure => {
  if (failure === "fallback") state.sessionFile = "/another/session";
  if (failure === "already-active") state.messageCount = 3;
  if (failure === "context-failure") f.request.mockImplementation(async () => state);
  if (failure === "detached") f.roots.mockResolvedValue(undefined);
  if (failure === "attachment-failure") f.roots.mockRejectedValue(new Error("挂载失败"));
  if (failure === "stale-claim") f.inbox.mockResolvedValue([{ ...record, taskSession: task, status: "running", orbitOnly: true, draftRun: "obsolete" }]);
  if (failure === "other-account") f.status.mockResolvedValue({ ...status, auth: { authenticated: true, ownerProfile: "someone-else" } });
  await expect(developRequest(record)).rejects.toThrow();
  expect(f.prompt).not.toHaveBeenCalled();
  expect(f.finish).not.toHaveBeenCalled();
});

test("turning off automatic development during setup leaves the request for the owner", async () => {
  f.status.mockResolvedValueOnce(status).mockResolvedValue({ ...status, config: { ...status.config, bindings: [{ ...binding, allowAutoDevelop: false }] } });
  await expect(developRequest(record)).rejects.toThrow("手动开始开发");
  expect(f.prompt).not.toHaveBeenCalled();
  expect(f.finish).not.toHaveBeenCalled();
});

test("the agent's blocker goes back to the original Orbit record", async () => {
  reply = "CONFIDENCE: 0.92\nREPLY_ACTION: owner_review\n\n复测需要 QA 构建。";
  await expect(developRequest(record)).rejects.toThrow("复测需要 QA 构建");
  expect(f.finish).not.toHaveBeenCalled();
});

test("development sees the selected originating request and accepts a localized success header", async () => {
  f.context.mockResolvedValue({ quoted: "", thread: [{ text: "在 uni-agent 加 aaa.md", reply: "分支已推送" }] });
  reply = "CONFIDENCE: 0.95\nREPLY_ACTION: 回答\n\n完成";
  await developRequest(record);
  const prompt = f.prompt.mock.calls[0][0].message;
  expect(prompt).toContain("【原任务的消息与进度】");
  expect(prompt).toContain("在 uni-agent 加 aaa.md");
  expect(prompt).toContain("分支已推送");
  expect(f.finish).toHaveBeenCalledWith(record.id, record.draftRun, task.sessionPath, "完成", 0.95, null, []);
});

test("a recognized MR retry goes to the host and never opens a write-capable Pi session", async () => {
  const intent = { taskId: "task-1", targetBranch: "dev" };
  f.retryMr.mockResolvedValue({ ...record, status: "drafted", draft: "MR !9 已关闭" });
  await expect(developRequest(record, intent)).resolves.toMatchObject({ draft: "MR !9 已关闭" });
  expect(f.retryMr).toHaveBeenCalledWith(record.id, record.draftRun, ["/plugin", "/design"], intent);
  expect(f.prepare).not.toHaveBeenCalled();
  expect(f.open).not.toHaveBeenCalled();
  f.retryMr.mockRejectedValue(new Error("有多个任务"));
  await expect(developRequest(record, intent)).rejects.toThrow("有多个任务");
  expect(f.open).not.toHaveBeenCalled();
});

test("the develop turn has no deadline: it waits for the session itself", async () => {
  vi.useFakeTimers();
  f.prompt.mockImplementation(async (_cmd, _id, _running, beforeSend) => { beforeSend(); return { disposition: "started" }; });
  let settled = false;
  const run = developRequest(record).finally(() => { settled = true; });
  await vi.advanceTimersByTimeAsync(24 * 3600_000);
  expect(settled).toBe(false);
  expect(f.finish).not.toHaveBeenCalled();
  emit({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: reply } });
  emit({ type: "agent_settled" });
  await run;
  expect(f.finish).toHaveBeenCalledOnce();
});

test("a Pi process that exits mid-task fails the turn instead of leaving it waiting", async () => {
  const live = f.snapshot.getMockImplementation()!;
  let offline = false;
  f.snapshot.mockImplementation(() => ({ ...live(), ...(offline ? { connection: "offline", error: "Pi 进程已退出（1）：killed" } : {}) }));
  let disconnected: () => void = () => {};
  f.watch.mockImplementation((_id, listener: () => void) => { disconnected = listener; return vi.fn(); });
  f.prompt.mockImplementation(async (_cmd, _id, _running, beforeSend) => { beforeSend(); return { disposition: "started" }; });
  const run = developRequest(record);
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(f.prompt).toHaveBeenCalledOnce();
  expect(f.finish).not.toHaveBeenCalled();
  offline = true;
  disconnected();
  await expect(run).rejects.toThrow("Pi 进程已退出（1）：killed");
  expect(f.finish).not.toHaveBeenCalled();
});

afterEach(() => vi.useRealTimers());
