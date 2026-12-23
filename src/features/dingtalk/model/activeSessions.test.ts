import { afterEach, expect, test, vi } from "vitest";
import { connections, dispatchRemoteEvent, fresh, snapshots } from "../../../lib/rpc-core";
import * as dingtalk from "../../../lib/dingtalk";
import * as rpcSession from "../../../lib/rpc-session";
import {
  buildSteerMessage,
  extractLiveProgress,
  formatLiveActiveSessionsForPrompt,
  installDingtalkReplyBridge,
  listActiveDingtalkSessions,
  markActiveSessionPreparing,
  markActiveSessionStreaming,
  registerActiveDingtalkSession,
  registerPendingSteerReply,
  releaseUnrepliedSteers,
  resetActiveDingtalkSessions,
  waitForActiveSessionStreaming,
} from "./activeSessions";

vi.mock("../../../shared/ui/toast", () => ({
  toast: { info: vi.fn(), warning: vi.fn(), success: vi.fn() },
}));

afterEach(() => {
  resetActiveDingtalkSessions();
  snapshots.clear();
  connections.clear();
  vi.restoreAllMocks();
});

test("lists live cross-group active sessions with real-time transcript progress", () => {
  connections.set("conn-dev", { cwd: "/repo/hbuilderx-ai-chat", token: Symbol() });
  snapshots.set("conn-dev", {
    ...fresh(),
    connection: "online",
    transcript: {
      ...fresh().transcript,
      running: true,
      phase: "执行工具",
      tools: {
        t1: { name: "edit", running: true },
      },
      messages: [
        {
          id: "m1",
          message: { role: "assistant", content: [{ type: "text", text: "正在修改 git-branch 图标颜色并准备跑单测。" }] },
        },
      ],
    },
  });

  const unregister = registerActiveDingtalkSession({
    recordId: "dev-1",
    kind: "develop",
    ownerProfile: "org:me",
    bindingId: "bind-group-1",
    conversationId: "cid-group-1",
    groupTitle: "测试2027",
    cwd: "/repo/hbuilderx-ai-chat",
    connectionId: "conn-dev",
    sessionPath: "/sessions/dev-1.jsonl",
    sender: "俞波",
    ask: "hbuilder 是实心的么 那我们跟 hbuilder 保持一致吧",
    branch: "fix/unify-branch-icon",
    startedAt: Date.now() - 125_000,
  });

  expect(extractLiveProgress("conn-dev")).toContain("正在执行工具：edit");
  expect(extractLiveProgress("conn-dev")).toContain("正在修改 git-branch 图标颜色");

  const active = listActiveDingtalkSessions("org:me", "incoming-2");
  expect(active).toHaveLength(1);
  expect(active[0]).toMatchObject({
    recordId: "dev-1",
    kind: "develop",
    groupTitle: "测试2027",
    branch: "fix/unify-branch-icon",
  });
  expect(active[0].liveProgress).toContain("正在执行工具：edit");

  const promptBlock = formatLiveActiveSessionsForPrompt("org:me", "incoming-2");
  expect(promptBlock).toContain("【当前正在运行的钉钉会话（跨群实时进展）】");
  expect(promptBlock).toContain("群「测试2027」");
  expect(promptBlock).toContain("分支 fix/unify-branch-icon");

  unregister();
  expect(listActiveDingtalkSessions("org:me")).toEqual([]);
});

test("internal orbit:dingtalk-reply bridge enforces authorization whitelist and delivers cross-group mid-turn reply", async () => {
  connections.set("conn-dev", { cwd: "/repo/app", token: Symbol() });
  snapshots.set("conn-dev", { ...fresh(), connection: "online" });

  registerActiveDingtalkSession({
    recordId: "dev-1",
    kind: "develop",
    ownerProfile: "org:me",
    bindingId: "bind-1",
    conversationId: "cid-1",
    groupTitle: "开发群A",
    cwd: "/repo/app",
    connectionId: "conn-dev",
    sessionPath: "/sessions/dev-1.jsonl",
    sender: "张三",
    ask: "改实心图标",
    startedAt: Date.now(),
  });
  registerPendingSteerReply("dev-1", {
    recordId: "steer-cross-2",
    bindingId: "bind-2",
    conversationId: "cid-2",
    groupTitle: "产品群B",
    sender: "李四",
    text: "那个图标改到哪了？",
  });

  const answerSpy = vi.spyOn(rpcSession, "answerDialog").mockResolvedValue(undefined);
  const midTurnSpy = vi.spyOn(dingtalk, "dingtalkMidTurnReply").mockResolvedValue({
    delivered: "sent",
    reason: "",
    record: { id: "steer-cross-2", status: "sent" } as dingtalk.DingtalkRecord,
  });

  const uninstall = installDingtalkReplyBridge(() => undefined);
  try {
    // 1. Unauthorized recordId is rejected cleanly without touching Rust send or pushing to user dialogs.
    dispatchRemoteEvent("conn-dev", {
      type: "extension_ui_request",
      id: "req-unauth",
      method: "input",
      title: "orbit:dingtalk-reply",
      placeholder: JSON.stringify({ recordId: "hijack-other", text: "偷发", confidence: 0.99 }),
    });
    await vi.waitFor(() => expect(answerSpy).toHaveBeenCalledTimes(1));
    expect(snapshots.get("conn-dev")?.dialogs).toEqual([]);
    expect(midTurnSpy).not.toHaveBeenCalled();
    expect(JSON.parse(answerSpy.mock.calls[0][1].value!)).toMatchObject({ ok: false });

    // 2. Authorized cross-group recordId delivers through Rust and returns receipt to tool.
    dispatchRemoteEvent("conn-dev", {
      type: "extension_ui_request",
      id: "req-ok",
      method: "input",
      title: "orbit:dingtalk-reply",
      placeholder: JSON.stringify({ recordId: "steer-cross-2", text: "刚跑完单测，马上提 MR", confidence: 0.92 }),
    });
    await vi.waitFor(() => expect(answerSpy).toHaveBeenCalledTimes(2));
    expect(snapshots.get("conn-dev")?.dialogs).toEqual([]);
    expect(midTurnSpy).toHaveBeenCalledExactlyOnceWith("steer-cross-2", "dev-1", "刚跑完单测，马上提 MR", 0.92);
    expect(JSON.parse(answerSpy.mock.calls[1][1].value!)).toMatchObject({
      ok: true,
      delivered: "sent",
      group: "产品群B",
    });

    // 3. Releasing unreplied steers skips already-replied record, but releases any still-unreplied record.
    registerPendingSteerReply("dev-1", {
      recordId: "steer-unreplied-3",
      bindingId: "bind-1",
      conversationId: "cid-1",
      groupTitle: "开发群A",
      sender: "王五",
      text: "顺便加个单测",
    });
    const releaseSpy = vi.spyOn(dingtalk, "dingtalkReleaseSteered").mockResolvedValue({ id: "steer-unreplied-3", status: "queued" } as dingtalk.DingtalkRecord);
    const released = await releaseUnrepliedSteers("dev-1", "目标会话结束未回复");
    expect(released).toBe(1);
    expect(releaseSpy).toHaveBeenCalledExactlyOnceWith("steer-unreplied-3", "dev-1", "目标会话结束未回复");
  } finally {
    uninstall();
  }
});

test("buildSteerMessage includes cross-group notice and replyRecordId instructions", () => {
  const text = buildSteerMessage(
    { id: "rec-2", title: "产品群B", conversationId: "cid-2", sender: "李四", text: "实心图标改到哪了", quoted: "" },
    { groupTitle: "开发群A", conversationId: "cid-1" },
    "追问同一个图标开发任务",
  );
  expect(text).toContain("replyRecordId: rec-2");
  expect(text).toContain("跨群消息");
  expect(text).toContain("dingtalk_reply");
});

test("preparing sessions remain visible to router and wake steer waiters as soon as streaming starts", async () => {
  const unregister = markActiveSessionPreparing(
    {
      id: "dev-prep",
      ownerProfile: "org:me",
      bindingId: "bind-1",
      conversationId: "cid-1",
      title: "测试2027",
      cwd: "/repo/app",
      sender: "俞波",
      text: "把分支图标改成实心的",
    },
    "develop",
  );
  const visible = listActiveDingtalkSessions("org:me", "msg-2");
  expect(visible).toHaveLength(1);
  expect(visible[0].liveProgress).toContain("独立开发工作树");

  const waiting = waitForActiveSessionStreaming("dev-prep", 5_000);
  markActiveSessionStreaming("dev-prep", {
    connectionId: "conn-dev-prep",
    sessionPath: "/sessions/dev-prep.jsonl",
    branch: "fix/icon",
  });
  await expect(waiting).resolves.toBe(true);
  unregister();
});
