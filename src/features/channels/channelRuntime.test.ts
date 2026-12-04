import { afterEach, expect, test, vi } from "vitest";
import type { DingtalkRecord, DingtalkRecordPatch } from "../../lib/dingtalk";
import type { Event, RpcSessionState } from "../../lib/protocol";
import { connections, dispatchRemoteEvent, fresh, patch, queryClient, snapshots } from "../../lib/rpc-core";
import { ChannelRuntime, type ChannelAdapter } from "./channelRuntime";

const mocks = vi.hoisted(() => ({
  request: vi.fn(async () => ({ text: "CONFIDENCE: 1\nNEEDS_ME: false\n\n上一轮正文" })),
  sendPrompt: vi.fn(async () => ({ disposition: "started" })),
}));

vi.mock("../../lib/rpc", async () => {
  const core = await import("../../lib/rpc-core");
  return {
    connectionOwningSession: () => undefined,
    connectionSnapshot: (id: string) => core.snapshots.get(id),
    report: vi.fn(),
    request: mocks.request,
    subscribeSessionEvents: core.subscribeSessionEvents,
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

const connectionId = "background";
const sessionFile = "/sessions/current.jsonl";
const draft = "CONFIDENCE: 0.72\nNEEDS_ME: true\n依据：README.md:12\n\n主体做完了，等合并后再确认。";
const emit = (event: Event) => dispatchRemoteEvent(connectionId, event);
const assistant = (stopReason: string, text = "", errorMessage?: string) => emit({
  type: "message_end",
  message: { role: "assistant", stopReason, content: text ? [{ type: "text", text }] : [], errorMessage },
});

async function start(source: ChannelAdapter["source"], { timeoutSecs, auto = false }: { timeoutSecs?: number; auto?: boolean } = {}) {
  let record: DingtalkRecord = {
    id: "record-1", eventKey: "message-1", messageId: "message-1", conversationId: "conversation-1",
    title: "需求", sender: "同事", senderId: "sender-1", text: "现在进度如何？", quoted: "", createdAt: 0,
    receivedAt: 0, status: "queued", bindingId: "binding-1", cwd: "/project", sessionPath: "",
    draft: "", confidence: null, needsHuman: false, reply: "", sentAt: null, auto: false, attempts: 0, notes: [], error: "",
  };
  const update = vi.fn(async (_id: string, changes: DingtalkRecordPatch) => (record = { ...record, ...changes }));
  const send = vi.fn(async () => record);
  const autoSendBlocker = vi.fn(async (item: DingtalkRecord) => auto && !item.needsHuman && item.confidence != null ? null : "等你确认");
  const runtime = new ChannelRuntime({
    source,
    inboxKey: [source, "inbox"],
    statusKey: [source, "status"],
    inbox: async () => [record],
    update,
    send,
    bindingSession: async () => undefined,
    prepare: async () => ({
      target: { cwd: record.cwd, sessionPath: source === "douyin" ? sessionFile : "", readonly: false, bindingId: "binding-1" },
      prompt: "起草该消息的回复",
      notes: ["起草时参考了项目资料"],
      timeoutSecs,
    }),
    autoSendBlocker,
    openPanel: () => undefined,
    placeOf: (item) => item.title,
  });
  const state = { sessionFile, sessionId: "s1", isStreaming: false, isCompacting: false } as RpcSessionState;
  connections.set(connectionId, { cwd: record.cwd, token: Symbol() });
  snapshots.set(connectionId, { ...fresh(), state, connection: "online" });
  await runtime.pump();
  emit({ type: "agent_start" });
  return { record: () => record, update, send, autoSendBlocker };
}

// Socket events, projection updates, and their queued completion run on separate tasks.
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

afterEach(() => {
  queryClient.clear();
  snapshots.clear();
  connections.clear();
  mocks.request.mockClear();
  mocks.sendPrompt.mockClear();
  vi.useRealTimers();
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
  expect(run.record()).toMatchObject({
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
  expect(run.record()).toMatchObject({ status: "failed", error: "Provider retries exhausted", draft: "" });
  expect(run.send).not.toHaveBeenCalled();
});

test("a late completion after the configured deadline cannot write or send a draft", async () => {
  vi.useFakeTimers();
  const run = await start("dingtalk", { timeoutSecs: 75, auto: true });
  await vi.advanceTimersByTimeAsync(74_999);
  expect(run.record().status).toBe("running");
  await vi.advanceTimersByTimeAsync(1);
  expect(run.record()).toMatchObject({ status: "failed", error: expect.stringContaining("75 秒内没有答完") });
  const updates = run.update.mock.calls.length;
  assistant("stop", draft.replace("true", "false"));
  emit({ type: "agent_settled", aborted: false });
  await vi.advanceTimersByTimeAsync(0);
  expect(run.update).toHaveBeenCalledTimes(updates);
  expect(run.send).not.toHaveBeenCalled();
});

test("a config lookup failure leaves the completed draft ready for review", async () => {
  const run = await start("dingtalk", { auto: true });
  run.autoSendBlocker.mockRejectedValueOnce(new Error("Settings temporarily unavailable"));
  assistant("stop", draft.replace("true", "false"));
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
