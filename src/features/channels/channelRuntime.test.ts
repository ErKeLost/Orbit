import { afterEach, expect, test, vi } from "vitest";
import type { DingtalkRecord, DingtalkRecordPatch, DingtalkTaskRoute } from "../../lib/dingtalk";
import type { Event, RpcSessionState } from "../../lib/protocol";
import { connections, dispatchRemoteEvent, fresh, patch, queryClient, snapshots } from "../../lib/rpc-core";
import { ChannelRuntime, deliverReply, type ChannelAdapter } from "./channelRuntime";
import * as dingtalkTabs from "../shell/use-workspace-tabs";
import { dingtalkDraftAdapter } from "../dingtalk/useDingtalkBridge";
import * as dingtalk from "../../lib/dingtalk";

const mocks = vi.hoisted(() => ({
  // 哪条连接正开着哪个会话文件（`connectionOwningSession`）。
  owners: new Map<string, string>(),
  models: [] as { provider: string; id: string; input?: string[] }[],
  // `/gui-channel-context` 把规范装进系统提示：收到它就把会话状态置为「已装上」，和真扩展一样。
  request: vi.fn(async (command: { type?: string; message?: string }, _timeout?: number, id?: string) => {
    if (command.type === "get_available_models") return { models: mocks.models };
    if (command.message?.startsWith("/gui-channel-context") && id) {
      const core = await import("../../lib/rpc-core");
      const snapshot = core.snapshots.get(id);
      if (snapshot) core.snapshots.set(id, { ...snapshot, statuses: { ...snapshot.statuses, "gui-channel-context": JSON.stringify({ armed: true }) } });
    }
    return { text: "CONFIDENCE: 1\nNEEDS_ME: false\n\n上一轮正文" };
  }),
  sendPrompt: vi.fn(async () => ({ disposition: "started" })),
}));

vi.mock("../../lib/rpc", async () => {
  const core = await import("../../lib/rpc-core");
  return {
    connectionOwningSession: (path: string) => mocks.owners.get(path) ?? "",
    connectionSnapshot: (id: string) => core.snapshots.get(id),
    report: vi.fn(),
    request: mocks.request,
    setSessionRoots: vi.fn(async () => {}),
    subscribeSessionEvents: core.subscribeSessionEvents,
    subscribeSnapshot: (await import("../../lib/rpc-connection")).subscribeSnapshot,
  };
});
vi.mock("../../lib/rpc-session", () => ({ sendPrompt: mocks.sendPrompt }));
vi.mock("../../lib/native", () => ({
  async invoke(_command: string, args: { project: string; command: { type: string; id: string } }) {
    const core = await import("../../lib/rpc-core");
    const { project, command } = args;
    if (command.type !== "get_state") throw new Error(`Unexpected RPC: ${command.type}`);
    core.dispatchRemoteEvent(project, { type: "response", id: command.id, success: true, data: core.snapshots.get(project)?.state });
  },
}));
vi.mock("../shell/use-workspace-tabs", () => ({ workspaceTabs: { openBackground: async () => "background" } }));
vi.mock("../../shared/ui/toast", () => ({ toast: { info: vi.fn(), warning: vi.fn(), success: vi.fn() } }));

test("a full-tool DingTalk group never forces readonly even when a message mentions 沉淀/复盘 or progress", async () => {
  const statusSpy = vi.spyOn(dingtalk, "dingtalkStatus").mockResolvedValue({
    auth: { authenticated: true, ownerProfile: "org:me" },
    config: {
      enabled: true, dwsPath: "", profile: "", mode: "auto", replyStyle: "plain", aiTag: "auto", atSender: true,
      contextMessages: 8, maxRunsPerHour: 20, maxRepliesPerHour: 12, maxMessageAgeSecs: 600, maxReplyChars: 1200,
      minConfidence: 0.7, turnTimeoutSecs: 600, unbound: "inbox", memory: false,
      bindings: [{
        id: "binding-1", conversationId: "conversation-1", title: "测试2027", cwd: "/project", enabled: true,
        mode: "auto", permission: "full", allowedSenders: [], allowCode: true, sessionPath: "",
      }],
    },
  } as Awaited<ReturnType<typeof dingtalk.dingtalkStatus>>);
  const recallSpy = vi.spyOn(dingtalk, "dingtalkMemoryRecall").mockResolvedValue({
    evolvedSkills: [], teamFacts: [], repoBranches: [], awaitingPlans: [], lastError: "",
    historyReviews: [], replies: [], facts: [], work: [], notes: [], thread: [], context: [], personal: [], lessons: [], quoted: "",
  } as unknown as Awaited<ReturnType<typeof dingtalk.dingtalkMemoryRecall>>);
  try {
    const record: DingtalkRecord = {
      ...currentRecord(),
      text: "@俞波 去 gitlab 看看我这三天所有 MR，顺便沉淀一下规范",
      draftRun: "run-1",
    };
    const route = await dingtalkDraftAdapter.routeTask!(record);
    expect(route).toEqual({ action: "standard" });
    const prepared = await dingtalkDraftAdapter.prepare(record, route);
    expect(prepared.target.readonly).toBe(false);
    expect(prepared.target.singleTurnGuard).toBeUndefined();
    const progressPrepared = await dingtalkDraftAdapter.prepare(record, { action: "progress" });
    expect(progressPrepared.target.readonly).toBe(false);
  } finally {
    statusSpy.mockRestore();
    recallSpy.mockRestore();
  }
});

const connectionId = "background";
const sessionFile = "/sessions/current.jsonl";
const draft = "CONFIDENCE: 0.72\nNEEDS_ME: true\n依据：README.md:12\n\n主体做完了，等合并后再确认。";
const emit = (event: Event) => dispatchRemoteEvent(connectionId, event);
const assistant = (stopReason: string, text = "", errorMessage?: string) => emit({
  type: "message_end",
  message: { role: "assistant", stopReason, content: text ? [{ type: "text", text }] : [], errorMessage },
});

function currentRecord(): DingtalkRecord {
  return { id: "record-1", eventKey: "message-1", messageId: "message-1", conversationId: "conversation-1",
    title: "需求", sender: "同事", senderId: "sender-1", ownerProfile: "org:me", text: "现在进度如何？", quoted: "", createdAt: 0,
    receivedAt: 0, status: "queued", bindingId: "binding-1", cwd: "/project", sessionPath: "",
    draft: "", confidence: null, needsHuman: false, reply: "", sentAt: null, auto: false, attempts: 0, notes: [], error: "" };
}

async function start(source: ChannelAdapter["source"], { timeoutSecs, auto = false, realDingtalk = false, readonly = false, assignment, text, route }: { timeoutSecs?: number; auto?: boolean; realDingtalk?: boolean; readonly?: boolean; assignment?: DingtalkRecord["assignment"]; text?: string; route?: DingtalkTaskRoute } = {}) {
  let record: DingtalkRecord = { ...currentRecord(), ...(assignment ? { assignment } : {}), ...(text !== undefined && { text }) };
  const update = vi.fn(async (_id: string, changes: DingtalkRecordPatch) => (record = {
    ...record, ...changes, ...(source === "dingtalk" && changes.status === "running" ? { draftRun: "claimed-run" } : {}),
  }));
  const send = vi.fn(async () => record);
  const autoSendBlocker = vi.fn(async (item: DingtalkRecord): Promise<string | null> => auto && !item.needsHuman && item.confidence != null ? null : "等你确认");
  const develop = vi.fn(async (item: DingtalkRecord): Promise<DingtalkRecord> => ({ ...item, status: "drafted", confidence: 1, needsHuman: false, draft: "本地改动已核对。", orbitOnly: false }));
  const runtime = new ChannelRuntime({
    develop,
    source,
    inboxKey: [source, "inbox"],
    statusKey: [source, "status"],
    inbox: async () => [record],
    update,
    send,
    bindingSession: async () => undefined,
    routeTask: route && (async () => route),
    prepare: realDingtalk ? dingtalkDraftAdapter.prepare : async () => ({
      target: { cwd: record.cwd, sessionPath: source === "douyin" ? sessionFile : "", readonly, bindingId: "binding-1" },
      prompt: "起草该消息的回复",
      notes: ["起草时参考了项目资料"],
      timeoutSecs,
    }),
    autoSendBlocker,
    // 真适配器的流程阶段走它自己的 settle，和挂在我们应用里的那份一样。
    settle: realDingtalk ? dingtalkDraftAdapter.settle : undefined,
    dispatch: realDingtalk ? dingtalkDraftAdapter.dispatch : undefined,
    openPanel: () => undefined,
    placeOf: (item) => item.title,
  });
  const state = { sessionFile, sessionId: "s1", isStreaming: false, isCompacting: false } as RpcSessionState;
  connections.set(connectionId, { cwd: record.cwd, token: Symbol() });
  snapshots.set(connectionId, { ...fresh(), state, connection: "online" });
  mocks.owners.set(sessionFile, connectionId);
  await runtime.pump();
  emit({ type: "agent_start" });
  return { record: () => record, update, send, autoSendBlocker, develop };
}

// Socket events, projection updates, and their queued completion run on separate tasks.
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

afterEach(() => {
  queryClient.clear();
  snapshots.clear();
  connections.clear();
  mocks.owners.clear();
  mocks.models = [];
  mocks.request.mockClear();
  mocks.sendPrompt.mockClear();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

test("the production DingTalk adapter observes only its own draft and sends only the reply", async () => {
  vi.spyOn(dingtalk, "dingtalkStatus").mockResolvedValue({ auth: { authenticated: true, ownerProfile: "org:me" }, config: {
    memory: true, learnFromDrafts: true, maxReplyChars: 300, turnTimeoutSecs: 60,
    bindings: [{ id: "binding-1", enabled: true, conversationId: "conversation-1", cwd: "/project", permission: "full" }],
  } } as dingtalk.DingtalkStatusReport);
  const recall = vi.spyOn(dingtalk, "dingtalkMemoryRecall").mockResolvedValue({ personal: [], thread: [], facts: [], replies: [], context: [] });
  const commit = vi.spyOn(dingtalk, "dingtalkFinishDraft").mockImplementation(async (id, changes) => ({ id, ...changes, status: "drafted" }) as DingtalkRecord);
  const userEvent = (e: Event) => dispatchRemoteEvent("ordinary-user-session", e);
  const tool = (sink: (e: Event) => void, text: string) => {
    sink({ type: "tool_execution_start", toolName: "read", toolCallId: "call-1", args: { path: "guide.md", offset: 2 } });
    sink({ type: "tool_execution_end", toolName: "read", toolCallId: "call-1", result: { content: [{ type: "text", text }] } });
  };
  tool(userEvent, "private user work");
  expect(recall).not.toHaveBeenCalled();
  const run = await start("dingtalk", { auto: true, realDingtalk: true });
  expect(recall).toHaveBeenCalledExactlyOnceWith("record-1", []);
  // 规范走系统提示（/gui-channel-context），用户消息只有这一条 @ 的数据。
  const context = mocks.request.mock.calls.find(([command]) => command.message?.startsWith("/gui-channel-context"))?.[0];
  expect(JSON.parse(context.message.replace("/gui-channel-context ", "")).text).toContain("# 钉钉数字员工 · 起草规范");
  expect(mocks.sendPrompt.mock.calls[0][0].message).toContain("【本条消息】\n同事：现在进度如何？");
  expect(mocks.sendPrompt.mock.calls[0][0].message).not.toContain("CONFIDENCE");
  tool(emit, "Read the idle event");
  tool(userEvent, "ordinary session in the same project");
  assistant("stop", "CONFIDENCE: 0.9\nREPLY_ACTION: answer\n依据：guide.md:2 | 核对 idle 事件\n\n结束事件会关闭加载提示。");
  emit({ type: "agent_settled", aborted: false });
  await flush();
  expect(commit).toHaveBeenCalledExactlyOnceWith("record-1", expect.objectContaining({ draft: "结束事件会关闭加载提示。", sessionPath: sessionFile, expectedDraftRun: "claimed-run" }),
    { method: "核对 idle 事件", sources: [{ root: "/project", path: "guide.md", line: 2, text: "Read the idle event" }] }, []);
  expect(run.send).toHaveBeenCalledExactlyOnceWith("record-1", "结束事件会关闭加载提示。", true);
});

test("a confident continuation reaches the original development task without drafting first", async () => {
  const run = await start("dingtalk", { route: { action: "continue", taskId: "original" }, text: "也覆盖 iOS 16" });
  await flush();
  expect(mocks.sendPrompt).not.toHaveBeenCalled();
  expect(run.develop).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: "record-1", taskOriginId: "original", draftRun: "claimed-run" }));
});

test("a progress inquiry cannot trigger development from a misrouted draft", async () => {
  const run = await start("dingtalk", { route: { action: "progress" } });
  assistant("stop", "CONFIDENCE: 0.99\nREPLY_ACTION: develop\n\n开始开发");
  emit({ type: "agent_settled" });
  await flush();
  expect(run.develop).not.toHaveBeenCalled();
  expect(run.record().status).toBe("needs_you");
});

test("an MR retry reaches the publisher only with the model's selected originating task", async () => {
  vi.spyOn(dingtalk, "dingtalkStatus").mockResolvedValue({
    auth: { authenticated: true, ownerProfile: "org:me" },
    config: { memory: false, bindings: [{ id: "binding-1", enabled: true, conversationId: "conversation-1", cwd: "/project", permission: "full" }] },
  } as dingtalk.DingtalkStatusReport);
  vi.spyOn(dingtalk, "dingtalkMemoryRecall").mockResolvedValue({
    publications: [{ id: "prior-task", request: "给 uni-agent 加空文件", previousReply: "已推分支，发布目标 dev", publication: { project: "https://git.example/uni-agent", source: "add-aaa-md", target: null } }],
    personal: [], thread: [], facts: [], replies: [], context: [],
  });
  const run = await start("dingtalk", { auto: true, realDingtalk: true });
  expect(run.develop).not.toHaveBeenCalled();
  expect(mocks.sendPrompt.mock.calls[0][0].message).toContain("prior-task");
  assistant("stop", "CONFIDENCE: 0.9\nREPLY_ACTION: retry_mr\nTASK_ID: prior-task\nTARGET_BRANCH: dev\n\n续接原发布任务。");
  emit({ type: "agent_settled", aborted: false });
  await flush();
  expect(run.develop).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: "record-1" }), { taskId: "prior-task", targetBranch: "dev" });
  expect(run.send).toHaveBeenCalledOnce();
});

test("DingTalk selects an image-capable model from its configured provider and passes images in order", async () => {
  vi.spyOn(dingtalk, "dingtalkStatus").mockResolvedValue({
    auth: { authenticated: true, ownerProfile: "org:me" },
    config: { memory: false, sessionProvider: "relay", bindings: [{ id: "binding-1", enabled: true, conversationId: "conversation-1", cwd: "/project", permission: "full" }] },
  } as dingtalk.DingtalkStatusReport);
  mocks.models = [
    { provider: "other", id: "other-vision", input: ["text", "image"] },
    { provider: "relay", id: "text-only", input: ["text"] },
    { provider: "relay", id: "vision", input: ["text", "image"] },
  ];
  vi.spyOn(dingtalk, "dingtalkMemoryRecall").mockResolvedValue({ personal: [], thread: [], facts: [], replies: [], context: [] });
  const images = [
    { type: "image", mimeType: "image/png", data: "first" },
    { type: "image", mimeType: "image/jpeg", data: "second" },
  ] as const;
  const fetchImages = vi.spyOn(dingtalk, "dingtalkImages").mockResolvedValue({ images: [...images], notes: [] });
  await start("dingtalk", { realDingtalk: true, text: "[图片]这两张图有什么区别？[图片]" });
  expect(fetchImages).toHaveBeenCalledExactlyOnceWith("record-1", "claimed-run");
  expect(mocks.request).toHaveBeenCalledWith({ type: "set_model", provider: "relay", modelId: "vision" }, 30_000, connectionId);
  expect(mocks.sendPrompt.mock.calls[0][0]).toMatchObject({
    message: expect.stringContaining("这两张图有什么区别"),
    images,
  });
  assistant("stop", "CONFIDENCE: 0.9\nREPLY_ACTION: answer\n\n第二张显示了错误提示。");
  emit({ type: "agent_settled", aborted: false });
  await flush();
});

test("the model can dispatch a workflow with selected stages and the plan stays out of group replies", async () => {
  vi.spyOn(dingtalk, "dingtalkStatus").mockResolvedValue({
    auth: { authenticated: true, ownerProfile: "org:me" },
    config: { memory: false, bindings: [{ id: "binding-1", enabled: true, conversationId: "conversation-1", cwd: "/project", permission: "full" }] },
  } as dingtalk.DingtalkStatusReport);
  vi.spyOn(dingtalk, "dingtalkMemoryRecall").mockResolvedValue({
    workflows: { revision: 3, flows: [{ index: 0, name: "评审", hints: ["核对影响"], stages: [{ index: 0, title: "影响梳理", condition: "" }, { index: 1, title: "技术方案", condition: "对方要求方案" }] }] },
    personal: [], thread: [], facts: [], replies: [], context: [],
  });
  const dispatch = vi.spyOn(dingtalk, "dingtalkEmployee").mockResolvedValue({ ...currentRecord(), status: "needs_you" });
  const run = await start("dingtalk", { auto: true, realDingtalk: true });
  expect(mocks.sendPrompt.mock.calls[0][0].message).toContain("群流程候选");
  assistant("stop", 'CONFIDENCE: 0.9\nREPLY_ACTION: workflow\nWORKFLOW: {"revision":3,"flow":0,"stages":[0]}\n\n先核对影响。');
  emit({ type: "agent_settled", aborted: false });
  await flush();
  expect(dispatch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ bindingId: "binding-1" }), {
    op: "dispatch", id: "record-1", run: "claimed-run", plan: { revision: 3, flow: 0, stages: [0] },
  });
  expect(run.send).not.toHaveBeenCalled();
  expect(run.develop).not.toHaveBeenCalled();
});

function queuedAdapter(prepare: ChannelAdapter["prepare"], record: DingtalkRecord) {
  const update = vi.fn(async (_id: string, patch: DingtalkRecordPatch) => ({ ...record, ...patch, draftRun: "run" }));
  const adapter: ChannelAdapter = {
    source: "dingtalk", statusKey: ["d"], inboxKey: ["i"], inbox: async () => [record], update, send: async () => record,
    bindingSession: async () => undefined, prepare, autoSendBlocker: async () => "等你确认", openPanel: () => undefined, placeOf: () => "群",
  };
  return { adapter, update };
}

test("a group keeps one ongoing session: an @ continues the session the binding already has instead of opening another", async () => {
  const { bindingId, conversationId, cwd } = currentRecord();
  const groupSession = "/sessions/group-测试2027.jsonl";
  vi.spyOn(dingtalk, "dingtalkStatus").mockResolvedValue({ auth: { authenticated: true, ownerProfile: "org:me" }, config: {
    memory: false, maxReplyChars: 300, turnTimeoutSecs: 60, sessionProvider: "relay", sessionModel: "team-model",
    bindings: [{ id: bindingId, enabled: true, conversationId, cwd, permission: "full", sessionPath: groupSession }],
  } } as dingtalk.DingtalkStatusReport);
  vi.spyOn(dingtalk, "dingtalkMemoryRecall").mockResolvedValue({ personal: [], thread: [], facts: [], replies: [], context: [] });
  const open = vi.spyOn(dingtalkTabs.workspaceTabs, "openBackground");
  const previousModel = { provider: "relay", id: "previous-model", input: ["text"] };
  mocks.models = [previousModel, { provider: "relay", id: "team-model" }];
  // 这个会话已经在侧栏里开着：即使 Provider 没变，也要切到指定的模型。
  mocks.owners.set(groupSession, "group-connection");
  snapshots.set("group-connection", { ...fresh(), state: { sessionFile: groupSession, sessionId: "s-group", isStreaming: false, isCompacting: false, model: { ...previousModel, name: "Previous", reasoning: false, contextWindow: 1, maxTokens: 1 } }, connection: "online" });
  const live = queuedAdapter(dingtalkDraftAdapter.prepare, currentRecord());
  await new ChannelRuntime(live.adapter).pump();
  await flush();
  expect(open).not.toHaveBeenCalled();
  expect(mocks.request).toHaveBeenCalledWith({ type: "set_model", provider: "relay", modelId: "team-model" }, 30_000, "group-connection");
  const modelSwitch = mocks.request.mock.calls.findIndex(([command]) => command.type === "set_model");
  expect(mocks.request.mock.invocationCallOrder[modelSwitch]).toBeLessThan(mocks.sendPrompt.mock.invocationCallOrder[0]);
  expect(mocks.sendPrompt.mock.calls.at(-1)?.[1]).toBe("group-connection");
  // 没开着：打开它；打不开就退回新会话并记一笔。
  mocks.owners.clear();
  const freshFile = "/sessions/fresh.jsonl";
  open.mockRejectedValueOnce(new Error("会话无法读取")).mockImplementation(async () => {
    snapshots.set("fresh", { ...fresh(), state: { sessionFile: freshFile, sessionId: "s-fresh", isStreaming: false, isCompacting: false }, connection: "online" });
    return "fresh";
  });
  const fallback = queuedAdapter(dingtalkDraftAdapter.prepare, { ...currentRecord(), id: "record-2" });
  await new ChannelRuntime(fallback.adapter).pump();
  await flush();
  expect(open).toHaveBeenNthCalledWith(1, cwd, { sessionPath: groupSession, isolateModes: true });
  expect(open).toHaveBeenLastCalledWith(cwd, { isolateModes: true });
  expect(mocks.request).toHaveBeenCalledWith({ type: "set_model", provider: "relay", modelId: "team-model" }, 30_000, "fresh");
  dispatchRemoteEvent("fresh", { type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "CONFIDENCE: 0.9\nREPLY_ACTION: answer\n依据：无\n\n好" }] } });
  dispatchRemoteEvent("fresh", { type: "agent_settled", aborted: false });
  await flush();
  expect(fallback.update.mock.calls.some(([, patch]) => patch.notes?.some((note) => note.startsWith("群的会话打不开")))).toBe(true);
});

test("DingTalk leaves a message for review if the configured provider has no available model", async () => {
  const record = currentRecord();
  const { adapter, update } = queuedAdapter(async () => ({
    target: { cwd: record.cwd, sessionPath: sessionFile, provider: "missing", readonly: false, bindingId: record.bindingId },
    prompt: record.text,
  }), record);
  mocks.owners.set(sessionFile, connectionId);
  mocks.models = [{ provider: "other", id: "model" }];

  await new ChannelRuntime(adapter).pump();

  expect(mocks.sendPrompt).not.toHaveBeenCalled();
  expect(update).toHaveBeenLastCalledWith(record.id, expect.objectContaining({ status: "needs_you", error: expect.stringContaining("Provider「missing」没有可用模型") }));
});

test("a preparation failure leaves the next message from the same group runnable", async () => {
  const first = currentRecord();
  const second = { ...first, id: "record-2", receivedAt: 1 };
  const records = [first, second];
  const { adapter } = queuedAdapter(async (record) => {
    if (record.id === first.id) throw new Error("准备失败");
    return { target: { cwd: record.cwd, sessionPath: sessionFile, readonly: false, bindingId: record.bindingId }, prompt: record.text };
  }, first);
  adapter.inbox = async () => records;
  adapter.update = async (id, patch) => Object.assign(records.find(row => row.id === id)!, patch, { draftRun: "run" });
  mocks.owners.set(sessionFile, connectionId);
  snapshots.set(connectionId, { ...fresh(), connection: "online", state: { sessionFile, sessionId: "s-group", isStreaming: false, isCompacting: false } });

  await new ChannelRuntime(adapter).pump();
  expect(first).toMatchObject({ status: "needs_you", error: "准备失败" });
  expect(second.status).toBe("running");
  expect(mocks.sendPrompt).toHaveBeenCalledOnce();
  assistant("stop", "CONFIDENCE: 1\nREPLY_ACTION: answer\n\n可以。");
  emit({ type: "agent_settled", aborted: false });
  await vi.waitFor(() => expect(second.status).toBe("drafted"));
});

test("two @s from the same group take turns in the group session: the second waits for the first to settle", async () => {
  const groupSession = "/sessions/group.jsonl";
  const first = { ...currentRecord(), id: "record-a", receivedAt: 1 };
  const second = { ...currentRecord(), id: "record-b", receivedAt: 2 };
  const update = vi.fn(async (id: string, patch: DingtalkRecordPatch) => ({ ...(id === "record-a" ? first : second), ...patch, draftRun: "run" }));
  const adapter: ChannelAdapter = {
    source: "dingtalk", statusKey: ["d"], inboxKey: ["i"], inbox: async () => [first, second], update, send: async () => first,
    bindingSession: async () => undefined, prepare: async () => ({ target: { cwd: "/project", sessionPath: groupSession, readonly: false, bindingId: "b" }, prompt: "数据" }),
    autoSendBlocker: async () => "等你确认", openPanel: () => undefined, placeOf: () => "群",
  };
  let opened = 0;
  vi.spyOn(dingtalkTabs.workspaceTabs, "openBackground").mockImplementation(async () => {
    opened++;
    mocks.owners.set(groupSession, "background");
    snapshots.set("background", { ...fresh(), state: { sessionFile: groupSession, sessionId: "s-group", isStreaming: false, isCompacting: false }, connection: "online" });
    return "background";
  });
  await new ChannelRuntime(adapter).pump();
  await flush();
  expect(opened).toBe(1);
  expect(mocks.sendPrompt).toHaveBeenCalledTimes(1);
  emit({ type: "agent_settled", aborted: false });
  await flush();
  await flush();
  expect(opened).toBe(1);
  expect(mocks.sendPrompt).toHaveBeenCalledTimes(2);
  expect(mocks.sendPrompt.mock.calls.every(([, id]) => id === "background")).toBe(true);
});

test("an @ the agent judges not worth answering is recorded as ignored with its reason, nothing is sent, and it is marked not worth remembering", async () => {
  const run = await start("dingtalk", { auto: true });
  const { id } = run.record();
  assistant("stop", "CONFIDENCE: 0.95\nREPLY_ACTION: ignore\n依据：无\n记忆：skip\n\n没有交流内容");
  emit({ type: "agent_settled", aborted: false });
  await flush();
  expect(run.record()).toMatchObject({ status: "ignored", draft: "", needsHuman: false, memoryWorth: false, notes: expect.arrayContaining([expect.stringContaining("AI 判断无需回应：没有交流内容")]) });
  expect(run.send).not.toHaveBeenCalledWith(id, expect.anything(), true);
  expect(run.autoSendBlocker).not.toHaveBeenCalled();
});

test("an ignore decision is left for review when the DingTalk setting is off", async () => {
  vi.spyOn(dingtalk, "dingtalkStatus").mockResolvedValue({ auth: { authenticated: true, ownerProfile: "org:me" }, config: {
    junkFilter: false,
    bindings: [{ id: "binding-1", enabled: true, conversationId: "conversation-1", cwd: "/project", permission: "full" }],
  } } as dingtalk.DingtalkStatusReport);
  vi.spyOn(dingtalk, "dingtalkMemoryRecall").mockResolvedValue({ personal: [], thread: [], facts: [], replies: [], context: [] });
  const run = await start("dingtalk", { auto: true, realDingtalk: true });
  assistant("stop", "CONFIDENCE: 0.95\nREPLY_ACTION: ignore\n\n没有交流内容");
  emit({ type: "agent_settled", aborted: false });
  await flush();
  expect(run.record()).toMatchObject({ status: "needs_you", draft: "", orbitOnly: true, error: expect.stringContaining("已关闭「跳过无意义消息」") });
  expect(run.send).not.toHaveBeenCalled();
});

test("the agent's memory judgment travels with an answer's draft", async () => {
  const run = await start("dingtalk", { auto: false });
  assistant("stop", "CONFIDENCE: 0.9\nREPLY_ACTION: answer\n依据：无\n记忆：keep\n\n在 dev 分支上");
  emit({ type: "agent_settled", aborted: false });
  await flush();
  expect(run.record()).toMatchObject({ status: "drafted", memoryWorth: true, draft: "在 dev 分支上" });
});

test.each([
  ["ask_sender", 0.99, "auto", "needs_you", false],
  ["answer", 0.65, "auto", "drafted", true],
  ["answer", 0.64, "auto", "drafted", false],
  ["answer", 0.99, "draft", "drafted", false],
  ["owner_review", 0.99, "auto", "needs_you", false],
] as const)("DingTalk routes %s at %s in group mode %s", async (action, confidence, mode, status, shouldSend) => {
  const run = await start("dingtalk");
  const { id, bindingId, conversationId, cwd } = run.record();
  vi.spyOn(dingtalk, "dingtalkStatus").mockResolvedValue({ config: {
    mode: "draft", minConfidence: 0.65, bindings: [{ id: bindingId, conversationId, cwd, enabled: true, mode }],
  } } as dingtalk.DingtalkStatusReport);
  run.autoSendBlocker.mockImplementation(dingtalkDraftAdapter.autoSendBlocker);
  const replies = {
    ask_sender: "蓝色背景块想放在页面哪一块？可以在截图上圈一下位置和大概范围。",
    answer: "可以用 git status 查看存在合并冲突的文件。",
    owner_review: "两边改了同一个开关的默认值，需要确认这次应保留哪一边。",
  };
  const body = replies[action];
  assistant("stop", `CONFIDENCE: ${confidence}\nREPLY_ACTION: ${action}\n依据：无\n\n${body}`);
  emit({ type: "agent_settled", aborted: false });
  await flush();
  if (action === "answer") expect(run.record()).toMatchObject({ status, draft: body, needsHuman: false });
  else expect(run.record()).toMatchObject({ status, draft: "", orbitOnly: true, error: body, needsHuman: true });
  if (shouldSend) expect(run.send).toHaveBeenCalledExactlyOnceWith(id, body, true);
  else expect(run.send).not.toHaveBeenCalled();
});

test.each([true, false])("clear requirements go to development before any send; completed=%s", async (completed) => {
  const run = await start("dingtalk", { auto: true });
  if (!completed) run.develop.mockRejectedValueOnce(new Error("项目测试未通过"));
  assistant("stop", "CONFIDENCE: 0.95\nREPLY_ACTION: develop\n依据：无\n\n按页面现有布局添加蓝色背景块。");
  emit({ type: "agent_settled" });
  emit({ type: "agent_settled" });
  await flush();
  expect(run.develop).toHaveBeenCalledOnce();
  if (completed) expect(run.send).toHaveBeenCalledExactlyOnceWith("record-1", "本地改动已核对。", true);
  else {
    expect(run.record()).toMatchObject({ status: "needs_you", orbitOnly: true, draft: "", error: "项目测试未通过" });
    expect(run.send).not.toHaveBeenCalled();
  }
});

test("DingTalk stops before submitting the prompt when the readonly guard did not arm", async () => {
  const run = await start("dingtalk", { readonly: true });
  expect(mocks.sendPrompt).not.toHaveBeenCalled();
  expect(run.record()).toMatchObject({ status: "needs_you", orbitOnly: true, error: expect.stringContaining("只读保护") });
});

test.each(["dingtalk", "douyin"] as const)("%s waits for Pi after an idle projection during provider retry", async (source) => {
  const run = await start(source);
  assistant("error", "", "Provider connection timed out");
  emit({ type: "agent_end", willRetry: true });
  emit({ type: "auto_retry_start", attempt: 1, maxAttempts: 2, delayMs: 4_000 });

  const earlySettle = vi.fn();
  window.addEventListener("orbit-turn-settled", earlySettle, { once: true });
  const current = snapshots.get(connectionId)!.transcript;
  patch(connectionId, { transcript: { ...current, running: false } });
  expect(earlySettle).toHaveBeenCalledOnce();
  expect(run.record()).toMatchObject({ status: "running", draft: "", error: "" });

  // The final message and agent_settled can arrive while the UI still looks idle.
  assistant("stop", draft);
  emit({ type: "agent_settled", aborted: false });
  await flush();
  if (source === "dingtalk") expect(run.record()).toMatchObject({ status: "needs_you", orbitOnly: true, draft: "", error: "主体做完了，等合并后再确认。" });
  else expect(run.record()).toMatchObject({
    status: "needs_you", confidence: 0.72, needsHuman: true, sessionPath: sessionFile, error: "",
    draft: "主体做完了，等合并后再确认。", notes: ["起草时参考了项目资料", "依据：README.md:12"],
  });
  expect(run.send).not.toHaveBeenCalled();
  expect(mocks.request).not.toHaveBeenCalledWith({ type: "get_last_assistant_text" }, expect.any(Number), connectionId);
});

test("a tools-only run never reuses the previous reply from a resumed session", async () => {
  const run = await start("douyin", { auto: true });
  assistant("toolUse", "正在查看作品信息");
  emit({ type: "agent_settled", aborted: false });
  await flush();
  expect(run.record()).toMatchObject({ status: "failed", error: "agent 没有给出回复正文", draft: "" });
  expect(run.send).not.toHaveBeenCalled();
});

test("settle reports the last provider error and never saves a partial response", async () => {
  const run = await start("dingtalk", { auto: true });
  assistant("error", draft, "Provider retries exhausted");
  emit({ type: "agent_settled", aborted: false });
  await flush();
  expect(run.record()).toMatchObject({ status: "needs_you", orbitOnly: true, error: "Provider retries exhausted", draft: "" });
  expect(run.send).not.toHaveBeenCalled();
});

test("a DingTalk draft has no deadline: it is collected whenever the agent settles", async () => {
  vi.useFakeTimers();
  const run = await start("dingtalk", { timeoutSecs: 75, auto: true });
  await vi.advanceTimersByTimeAsync(24 * 3600_000);
  expect(run.record().status).toBe("running");
  assistant("stop", "CONFIDENCE: 0.9\nREPLY_ACTION: answer\n依据：无\n\n主体做完了，等合并后再确认。");
  emit({ type: "agent_settled", aborted: false });
  await vi.advanceTimersByTimeAsync(0);
  expect(run.record()).toMatchObject({ status: "drafted", draft: "主体做完了，等合并后再确认。", error: "" });
  expect(run.send).toHaveBeenCalledExactlyOnceWith("record-1", "主体做完了，等合并后再确认。", true);
});

test("a Pi process that exits mid-draft fails the record instead of leaving it running", async () => {
  const run = await start("dingtalk", { auto: true });
  patch(connectionId, { connection: "offline", error: "Pi 进程已退出（1）：killed" });
  await flush();
  expect(run.record()).toMatchObject({ status: "needs_you", orbitOnly: true, draft: "", error: "Pi 进程已退出（1）：killed" });
  expect(run.send).not.toHaveBeenCalled();
  const updates = run.update.mock.calls.length;
  assistant("stop", draft.replace("true", "false"));
  emit({ type: "agent_settled", aborted: false });
  await flush();
  expect(run.update).toHaveBeenCalledTimes(updates);
  expect(run.send).not.toHaveBeenCalled();
});

test("a Douyin draft still gives up at its configured deadline", async () => {
  vi.useFakeTimers();
  const run = await start("douyin", { timeoutSecs: 75, auto: true });
  await vi.advanceTimersByTimeAsync(74_999);
  expect(run.record().status).toBe("running");
  await vi.advanceTimersByTimeAsync(1);
  expect(run.record()).toMatchObject({ status: "failed", error: "agent 在 75 秒内没有答完，会话还在侧栏里跑着" });
  const updates = run.update.mock.calls.length;
  assistant("stop", draft.replace("true", "false"));
  emit({ type: "agent_settled", aborted: false });
  await vi.advanceTimersByTimeAsync(0);
  expect(run.update).toHaveBeenCalledTimes(updates);
  expect(run.send).not.toHaveBeenCalled();
});

test.each([
  ["length", "CONFIDENCE: 0.9\nNEEDS_ME: false"],
  ["stop", "CONFIDENCE: 0.9"],
  ["stop", "CONFIDENCE: 1000\nNEEDS_ME: false"],
  ["stop", "CONFIDENCE: 0.9\nNEEDS_ME: false\nNEEDS_ME: true"],
])("DingTalk keeps incomplete or ambiguous replies for confirmation (%s %s)", async (reason, headers) => {
  const run = await start("dingtalk", { auto: true });
  assistant(reason, `${headers}\n\n请补充构建号。`);
  emit({ type: "agent_settled", aborted: false });
  await flush();
  expect(run.record()).toMatchObject({ status: "needs_you", needsHuman: true, orbitOnly: true, draft: "", error: expect.stringContaining("请补充构建号。") });
  expect(run.send).not.toHaveBeenCalled();
});

test("a config lookup failure leaves the completed draft ready for review", async () => {
  const run = await start("dingtalk", { auto: true });
  run.autoSendBlocker.mockRejectedValueOnce(new Error("Settings temporarily unavailable"));
  assistant("stop", draft.replace("NEEDS_ME: true", "REPLY_ACTION: answer"));
  emit({ type: "agent_settled", aborted: false });
  await flush();
  expect(run.record()).toMatchObject({ status: "drafted", draft: "主体做完了，等合并后再确认。", error: "" });
  expect(run.send).not.toHaveBeenCalled();
});

test("duplicate settle events write and send at most once", async () => {
  const run = await start("douyin", { auto: true });
  assistant("stop", draft.replace("true", "false"));
  emit({ type: "agent_settled", aborted: false });
  emit({ type: "agent_settled", aborted: false });
  await flush();
  expect(run.send).toHaveBeenCalledExactlyOnceWith("record-1", "主体做完了，等合并后再确认。", true);
});

test("a workflow stage's result goes back through settle instead of the reply parser; a queued next stage sends nothing", async () => {
  vi.spyOn(dingtalk, "dingtalkStatus").mockResolvedValue({ config: {
    memory: true, maxReplyChars: 300, turnTimeoutSecs: 60,
    bindings: [{ id: "binding-1", enabled: true, conversationId: "conversation-1", cwd: "/project", permission: "full" }],
  }, auth: { authenticated: true, ownerProfile: "org:me" } } as dingtalk.DingtalkStatusReport);
  vi.spyOn(dingtalk, "dingtalkMemoryRecall").mockResolvedValue({ personal: [], thread: [], facts: [], replies: [], context: [{ sender: "李四", text: "刚说的是 v2", at: null }] });
  const employee = vi.spyOn(dingtalk, "dingtalkEmployee").mockImplementation(async (scope, action) => {
    expect(scope).toEqual({ owner: "org:me", bindingId: "binding-1", conversationId: "conversation-1", cwd: "/project" });
    if (action.op === "next") return { flow: "评审", cursor: 1, total: 2, stage: { title: "技术评审", instruction: "给出方案", worker: "研发", when: "", confirm: false },
      worker: { name: "研发", duty: "实现与评审" }, references: [{ title: "交付约定", content: "MR 提到 dev", source: "", worker: "", member: "" }],
      history: [{ stage: "需求梳理", author: "协调", text: "三条风险" }], input: "评审登录接口的需求", sender: "同事", quoted: "" };
    return { id: "record-1", status: "queued", draft: "", draftRun: "", assignment: { ...assignment!, cursor: 2 } } as DingtalkRecord;
  });
  const assignment: DingtalkRecord["assignment"] = { flow: "评审", revision: 1, source: "群消息", cursor: 1, total: 2, waiting: "", history: [], finished: false, trace: [] };
  const run = await start("dingtalk", { auto: true, realDingtalk: true, assignment });
  const context = mocks.request.mock.calls.find(([command]) => command.message?.startsWith("/gui-channel-context"))?.[0];
  expect(context.message).toContain("岗位「研发」");
  expect(context.message).toContain("WAIT_INPUT");
  const prompt = mocks.sendPrompt.mock.calls[0][0].message;
  expect(prompt).toContain("【任务】发起人：同事\n评审登录接口的需求");
  expect(prompt).toContain("李四：刚说的是 v2");
  expect(prompt).toContain("【本阶段任务】给出方案");
  expect(prompt).toContain("三条风险");
  expect(prompt).toContain("交付约定：MR 提到 dev");
  assistant("stop", "方案：幂等键 + 回滚脚本");
  emit({ type: "agent_settled", aborted: false });
  await vi.waitFor(() => expect(employee.mock.calls.map(([, action]) => action.op)).toEqual(["next", "commit"]));
  expect(employee).toHaveBeenLastCalledWith(expect.anything(), { op: "commit", id: "record-1", run: "claimed-run", cursor: 1, text: "方案：幂等键 + 回滚脚本", question: null });
  expect(run.send).not.toHaveBeenCalled();
});

test("a finished flow never auto-sends even in an auto group, and a worker's question is handed to the person", async () => {
  vi.spyOn(dingtalk, "dingtalkStatus").mockResolvedValue({ config: {
    memory: false, maxReplyChars: 300, turnTimeoutSecs: 60,
    bindings: [{ id: "binding-1", enabled: true, conversationId: "conversation-1", cwd: "/project", permission: "full" }],
  }, auth: { authenticated: true, ownerProfile: "org:me" } } as dingtalk.DingtalkStatusReport);
  vi.spyOn(dingtalk, "dingtalkMemoryRecall").mockResolvedValue({ personal: [], thread: [], facts: [], replies: [], context: [] });
  const assignment: DingtalkRecord["assignment"] = { flow: "发布", revision: 1, source: "手动发起", cursor: 0, total: 1, waiting: "", history: [], finished: false, trace: [] };
  let outcome: "finished" | "question" = "finished";
  const employee = vi.spyOn(dingtalk, "dingtalkEmployee").mockImplementation(async (_scope, action) => {
    if (action.op === "next") return { flow: "发布", cursor: 0, total: 1, stage: { title: "检查", instruction: "查清单", worker: "协调", when: "", confirm: false },
      worker: { name: "协调", duty: "汇总" }, references: [], history: [], input: "准备发布检查", sender: "我", quoted: "" };
    return { id: "record-1", draftRun: "", assignment: { ...assignment, finished: outcome === "finished" } } as DingtalkRecord;
  });
  const toast = await import("../../shared/ui/toast");
  const run = await start("dingtalk", { auto: true, realDingtalk: true, assignment });
  assistant("stop", "检查完成：清单通过");
  emit({ type: "agent_settled", aborted: false });
  await vi.waitFor(() => expect(employee).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ op: "commit", text: "检查完成：清单通过", question: null })));
  expect(run.send).not.toHaveBeenCalled();
  expect(toast.toast.success).not.toHaveBeenCalledWith(expect.stringContaining("替你回复"), expect.anything());

  outcome = "question";
  const asked = await start("dingtalk", { auto: true, realDingtalk: true, assignment });
  assistant("stop", "WAIT_INPUT\n哪个分支？");
  emit({ type: "agent_settled", aborted: false });
  await vi.waitFor(() => expect(employee).toHaveBeenLastCalledWith(expect.anything(), { op: "commit", id: "record-1", run: "claimed-run", cursor: 0, text: "", question: "哪个分支？" }));
  expect(asked.send).not.toHaveBeenCalled();
});

test("回复先发正文再补附件，正文失败就不发附件", async () => {
  const order: string[] = [];
  const adapter = {
    send: vi.fn(async (_id: string, text: string) => { order.push(`text:${text}`); return {} as DingtalkRecord; }),
    sendFiles: vi.fn(async (_id: string, paths: string[]) => { order.push(`files:${paths.join(",")}`); return {} as DingtalkRecord; }),
  };
  await expect(deliverReply(adapter, "r1", "  报告在附件里  ", ["/tmp/报告.pdf"])).resolves.toEqual({ sentText: true, sentFiles: 1 });
  expect(order).toEqual(["text:报告在附件里", "files:/tmp/报告.pdf"]);

  // 只有附件：不硬发一个空正文。
  order.length = 0;
  await expect(deliverReply(adapter, "r1", "   ", ["/tmp/a.zip", "/tmp/b.zip"])).resolves.toEqual({ sentText: false, sentFiles: 2 });
  expect(order).toEqual(["files:/tmp/a.zip,/tmp/b.zip"]);

  // 正文发失败：附件一个都不能出去。
  order.length = 0;
  adapter.send.mockRejectedValueOnce(new Error("群不存在"));
  await expect(deliverReply(adapter, "r1", "在吗", ["/tmp/c.pdf"])).rejects.toThrow("群不存在");
  expect(order).toEqual([]);
  expect(adapter.sendFiles).toHaveBeenCalledTimes(2);
});

test("develop forwards converged taskBrief and stops cleanly when host pauses for base branch confirmation", async () => {
  const run = await start("dingtalk", { auto: true });
  run.update.mockImplementationOnce(async (_id, patch) => ({
    ...run.record(),
    ...patch,
    requestedBaseBranch: "dev",
  }));
  assistant("stop", "CONFIDENCE: 0.9\nREPLY_ACTION: develop\nBASE_BRANCH: qa\nROOTS: hbuilderx-ai-chat\n依据：MessageItem.vue:1094\n\n调大用户气泡与时间戳间距。");
  emit({ type: "agent_settled" });
  await flush();
  expect(run.update).toHaveBeenCalledWith("record-1", expect.objectContaining({
    taskBrief: "调大用户气泡与时间戳间距。",
    requestedBaseBranch: "qa",
    targetRoots: ["hbuilderx-ai-chat"],
  }));
  // Honors Rust's resolved fallback branch (`dev`) and passes `taskBrief` to adapter.develop.
  expect(run.develop).toHaveBeenCalledWith(
    expect.objectContaining({ id: "record-1", taskBrief: "调大用户气泡与时间戳间距。", requestedBaseBranch: "dev" }),
    undefined,
    "dev",
  );

  // When Rust pauses into `needs_you` with `baseBranchPrompt`, runtime must NOT call adapter.develop.
  const paused = await start("dingtalk", { auto: true });
  paused.update.mockImplementationOnce(async (_id, patch) => ({
    ...paused.record(),
    ...patch,
    status: "needs_you",
    orbitOnly: true,
    needsHuman: true,
    error: "无法从本条需求核实指定的基线分支「qa」，请在 Orbit 中确认。",
    baseBranchPrompt: { requested: "qa", defaultBranch: "dev", candidates: ["release/qa", "dev"] },
  }));
  assistant("stop", "CONFIDENCE: 0.9\nREPLY_ACTION: develop\nBASE_BRANCH: qa\n依据：无\n\n修复样式。");
  emit({ type: "agent_settled" });
  await flush();
  expect(paused.develop).not.toHaveBeenCalled();
  expect(paused.send).not.toHaveBeenCalled();
});

test("development handoff releases draft concurrency immediately and concurrent same-group messages route without queuing", async () => {
  let resolveDev!: (record: DingtalkRecord) => void;
  const devPromise = new Promise<DingtalkRecord>((resolve) => { resolveDev = resolve; });
  const records: DingtalkRecord[] = [
    { ...currentRecord(), id: "rec-dev", text: "把图标改成实心的", receivedAt: 100 },
    { ...currentRecord(), id: "rec-ask", text: "分析一下 chat 区域 markdown 怎么做的", receivedAt: 200 },
    { ...currentRecord(), id: "rec-steer", text: "顺便也看看深色主题图标", receivedAt: 300 },
  ];
  const opened: string[] = [];
  let openSeq = 0;
  vi.spyOn(dingtalkTabs.workspaceTabs, "openBackground").mockImplementation(async () => {
    const id = `bg-${++openSeq}`;
    opened.push(id);
    const state = { sessionFile: `/sessions/${id}.jsonl`, sessionId: id, isStreaming: false, isCompacting: false } as RpcSessionState;
    connections.set(id, { cwd: "/project", token: Symbol() });
    snapshots.set(id, { ...fresh(), state, connection: "online" });
    return id;
  });

  const routeIncoming = vi.fn(async (record: DingtalkRecord) => {
    if (record.id === "rec-steer") return { action: "steered" as const, targetRecordId: "rec-dev", reason: "追补同一个图标改动" };
    return { action: "new_session" as const, reason: "独立分析任务" };
  });
  const develop = vi.fn(() => devPromise);
  const runtime = new ChannelRuntime({
    source: "dingtalk",
    allowConcurrentSameBinding: true,
    statusKey: ["dingtalk", "status"],
    inboxKey: ["dingtalk", "inbox"],
    inbox: async () => records,
    update: async (id, patch) => {
      const idx = records.findIndex((r) => r.id === id);
      records[idx] = { ...records[idx], ...patch, ...(patch.status === "running" ? { draftRun: `run-${id}` } : {}) };
      return records[idx];
    },
    send: async (id) => records.find((r) => r.id === id)!,
    bindingSession: async () => undefined,
    routeIncoming,
    develop,
    prepare: async (record) => ({
      target: { cwd: record.cwd, sessionPath: "/sessions/shared-group.jsonl", readonly: false, bindingId: record.bindingId },
      prompt: `处理：${record.text}`,
    }),
    autoSendBlocker: async () => "等你确认",
    openPanel: () => undefined,
    placeOf: (r) => r.title,
  });

  await runtime.pump();
  // All 3 messages in the SAME group were claimed immediately without blocking on each other:
  // rec-dev & rec-ask opened 2 concurrent independent sessions; rec-steer was routed via steer without opening a 3rd session!
  expect(routeIncoming).toHaveBeenCalledTimes(3);
  expect(opened).toEqual(["bg-1", "bg-2"]);

  // Transition rec-dev into a long-running development session: finish() must NOT block while devPromise is pending.
  dispatchRemoteEvent("bg-1", {
    type: "message_end",
    message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "CONFIDENCE: 0.9\nREPLY_ACTION: develop\n\n改图标。" }] },
  });
  dispatchRemoteEvent("bg-1", { type: "agent_settled", aborted: false });
  await flush();
  expect(develop).toHaveBeenCalledTimes(1);

  // Even while rec-dev's development is still running (devPromise unresolved), a 4th message in the SAME group starts immediately!
  records.push({ ...currentRecord(), id: "rec-4", text: "再查一下快捷键配置", receivedAt: 400 });
  await runtime.pump();
  expect(opened).toEqual(["bg-1", "bg-2", "bg-3"]);

  resolveDev({ ...records[0], status: "drafted", draft: "已完成", confidence: 0.9, orbitOnly: false });
  await flush();
});
