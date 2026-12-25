import { afterEach, expect, test, vi } from "vitest";
import { connections, dispatchRemoteEvent, fresh, snapshots } from "../../../lib/rpc-core";
import * as dingtalk from "../../../lib/dingtalk";
import * as rpcSession from "../../../lib/rpc-session";
import {
  buildSteerMessage,
  extractLiveProgress,
  findCoalescedDuplicateTarget,
  formatLiveActiveSessionsForPrompt,
  installDingtalkReplyBridge,
  listActiveDingtalkSessions,
  markActiveSessionPreparing,
  markActiveSessionStreaming,
  registerActiveDingtalkSession,
  registerPendingSteerReply,
  releaseUnrepliedSteers,
  resetActiveDingtalkSessions,
  scheduleSteerAck,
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

test("extractLiveProgress strictly isolates current turn and never leaks prior turn output from a reused group session", () => {
  connections.set("conn-shared", { cwd: "/repo/hbuilderx-ai-chat", token: Symbol() });
  snapshots.set("conn-shared", {
    ...fresh(),
    connection: "online",
    transcript: {
      ...fresh().transcript,
      running: true,
      phase: "执行 codemode",
      tools: {
        oldTool: { name: "read", running: false },
        curTool: { name: "codemode", running: true },
      },
      messages: [
        { id: "u1", message: { role: "user", content: "切换会话待办变「已暂停」是怎么回事" } },
        {
          id: "a1",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "看了代码，待办项的显示状态规则是 todoStatus.js 的 resolveTodoDisplayStatus 判成已暂停。" }],
          },
        },
        { id: "u2", message: { role: "user", content: "更新后变暗色不能输入命令，宽度调大可以，变窄不行" } },
        {
          id: "a2",
          message: {
            role: "assistant",
            content: [{ type: "toolCall", id: "curTool", name: "codemode", arguments: { code: "git grep 正在激活中" } }],
          },
        },
      ],
    },
  });

  const unregister = registerActiveDingtalkSession({
    recordId: "draft-narrow",
    kind: "draft",
    ownerProfile: "org:me",
    bindingId: "bind-1",
    conversationId: "cid-1",
    groupTitle: "测试2027",
    cwd: "/repo/hbuilderx-ai-chat",
    connectionId: "conn-shared",
    sessionPath: "/sessions/shared.jsonl",
    sender: "俞波",
    ask: "更新后变暗色不能输入命令，宽度调大可以，变窄不行",
    startedAt: Date.now(),
    turnBaseMessageCount: 2,
  });

  // Both with explicit turnBaseMessageCount and automatic user-turn boundary detection,
  // previous turn's `todoStatus.js / 已暂停` reply and old `read` tool MUST NOT leak!
  const withBase = extractLiveProgress("conn-shared", 2);
  const autoDetected = extractLiveProgress("conn-shared");
  for (const progress of [withBase, autoDetected]) {
    expect(progress).toContain("正在执行工具：codemode");
    expect(progress).not.toContain("todoStatus");
    expect(progress).not.toContain("已暂停");
    expect(progress).not.toContain("read");
  }

  const active = listActiveDingtalkSessions("org:me", "incoming-todo-fix");
  expect(active).toHaveLength(1);
  expect(active[0].liveProgress).not.toContain("已暂停");
  expect(active[0].liveProgress).not.toContain("todoStatus");

  // Once the current turn itself produces assistant text, that text IS reported.
  const snap = snapshots.get("conn-shared")!;
  snapshots.set("conn-shared", {
    ...snap,
    transcript: {
      ...snap.transcript,
      messages: [
        ...snap.transcript.messages,
        { id: "a3", message: { role: "assistant", content: [{ type: "text", text: "定位到 feat/vscode-v2 启动待发队列逻辑。" }] } },
      ],
    },
  });
  expect(extractLiveProgress("conn-shared", 2)).toContain("feat/vscode-v2");
  expect(extractLiveProgress("conn-shared", 2)).not.toContain("已暂停");

  unregister();
});

test("dingtalk_reply action=handoff releases misrouted steer, excludes rejecting session from re-routing, and triggers pump", async () => {
  connections.set("conn-draft", { cwd: "/repo/app", token: Symbol() });
  snapshots.set("conn-draft", { ...fresh(), connection: "online" });

  registerActiveDingtalkSession({
    recordId: "draft-topic-b",
    kind: "draft",
    ownerProfile: "org:me",
    bindingId: "bind-1",
    conversationId: "cid-1",
    groupTitle: "测试2027",
    cwd: "/repo/app",
    connectionId: "conn-draft",
    sessionPath: "/sessions/shared.jsonl",
    sender: "俞波",
    ask: "窄宽度输入框变暗不能输入",
    startedAt: Date.now(),
  });
  registerPendingSteerReply("draft-topic-b", {
    recordId: "msg-topic-a-opt",
    bindingId: "bind-1",
    conversationId: "cid-1",
    groupTitle: "测试2027",
    sender: "俞波",
    text: "待办已暂停文案删掉，切会话不能直接变暂停",
  });

  // Draft steer prompt explicitly warns against empty promises and teaches handoff.
  const steerPrompt = buildSteerMessage(
    { id: "msg-topic-a-opt", title: "测试2027", conversationId: "cid-1", sender: "俞波", text: "把待办已暂停优化一下", quoted: "" },
    { kind: "draft", groupTitle: "测试2027", conversationId: "cid-1", ask: "窄宽度输入框变暗不能输入" },
    "误判关联",
  );
  expect(steerPrompt).toContain('action: "handoff"');
  expect(steerPrompt).toContain("无法顺手替另一件事开第二张开发单");

  const answerSpy = vi.spyOn(rpcSession, "answerDialog").mockResolvedValue(undefined);
  const midTurnSpy = vi.spyOn(dingtalk, "dingtalkMidTurnReply");
  const releaseSpy = vi.spyOn(dingtalk, "dingtalkReleaseSteered").mockResolvedValue({ id: "msg-topic-a-opt", status: "queued" } as dingtalk.DingtalkRecord);
  const onHandoff = vi.fn();

  const uninstall = installDingtalkReplyBridge(() => undefined, onHandoff);
  try {
    dispatchRemoteEvent("conn-draft", {
      type: "extension_ui_request",
      id: "req-handoff",
      method: "input",
      title: "orbit:dingtalk-reply",
      placeholder: JSON.stringify({
        recordId: "msg-topic-a-opt",
        action: "handoff",
        reason: "这是另一件事（待办已暂停优化开单），需独立会话受理",
      }),
    });
    await vi.waitFor(() => expect(answerSpy).toHaveBeenCalledTimes(1));

    // Must NOT send an empty mid-turn reply; MUST release back to queue and notify runtime!
    expect(midTurnSpy).not.toHaveBeenCalled();
    expect(releaseSpy).toHaveBeenCalledExactlyOnceWith(
      "msg-topic-a-opt",
      "draft-topic-b",
      "运行中会话主动移交独立会话：这是另一件事（待办已暂停优化开单），需独立会话受理",
    );
    expect(onHandoff).toHaveBeenCalledTimes(1);
    expect(JSON.parse(answerSpy.mock.calls[0][1].value!)).toMatchObject({
      ok: true,
      handedOff: true,
      group: "测试2027",
    });

    // Critical loop prevention: when msg-topic-a-opt re-enters routing while draft-topic-b is still running,
    // draft-topic-b is excluded from candidate active sessions!
    expect(listActiveDingtalkSessions("org:me", "msg-topic-a-opt")).toEqual([]);
    // Other incoming messages still see draft-topic-b normally.
    expect(listActiveDingtalkSessions("org:me", "unrelated-other")).toHaveLength(1);
  } finally {
    uninstall();
  }
});

test("scheduleSteerAck fires when target session is busy, and cancels cleanly on fast reply or handoff", async () => {
  connections.set("conn-dev", { cwd: "/repo/app", token: Symbol() });
  snapshots.set("conn-dev", { ...fresh(), connection: "online" });

  registerActiveDingtalkSession({
    recordId: "dev-1",
    kind: "develop",
    ownerProfile: "org:me",
    bindingId: "bind-1",
    conversationId: "cid-1",
    groupTitle: "测试2027",
    cwd: "/repo/app",
    connectionId: "conn-dev",
    sessionPath: "/sessions/dev-1.jsonl",
    sender: "俞波",
    ask: "修复待办已暂停",
    startedAt: Date.now(),
  });

  const sendAck = vi.fn(async () => true);
  const answerSpy = vi.spyOn(rpcSession, "answerDialog").mockResolvedValue(undefined);
  const midTurnSpy = vi.spyOn(dingtalk, "dingtalkMidTurnReply").mockResolvedValue({
    delivered: "sent",
    reason: "",
    record: { id: "steer-fast", status: "sent" } as dingtalk.DingtalkRecord,
  });
  const releaseSpy = vi.spyOn(dingtalk, "dingtalkReleaseSteered").mockResolvedValue({ id: "steer-handoff", status: "queued" } as dingtalk.DingtalkRecord);
  const uninstall = installDingtalkReplyBridge(() => undefined);

  try {
    // 1. Busy target (> 25ms) fires the adaptive ack ONCE so the user does not wait in silence.
    registerPendingSteerReply("dev-1", {
      recordId: "steer-busy",
      bindingId: "bind-1",
      conversationId: "cid-1",
      groupTitle: "测试2027",
      sender: "俞波",
      text: "顺便把录屏也补上",
    });
    scheduleSteerAck("dev-1", "steer-busy", "收到，已同步进正在处理的开发任务，跑完当前步骤马上跟进。", 25, sendAck);
    await vi.waitFor(() => expect(sendAck).toHaveBeenCalledTimes(1));
    expect(sendAck).toHaveBeenCalledWith("steer-busy", "收到，已同步进正在处理的开发任务，跑完当前步骤马上跟进。");

    // 2. Fast mid-turn reply cancels the ack timer (ZERO duplicate ack!).
    registerPendingSteerReply("dev-1", {
      recordId: "steer-fast",
      bindingId: "bind-1",
      conversationId: "cid-1",
      groupTitle: "测试2027",
      sender: "俞波",
      text: "做到哪了？",
    });
    scheduleSteerAck("dev-1", "steer-fast", "不应该发出的重复回执", 60, sendAck);
    dispatchRemoteEvent("conn-dev", {
      type: "extension_ui_request",
      id: "req-fast-reply",
      method: "input",
      title: "orbit:dingtalk-reply",
      placeholder: JSON.stringify({ recordId: "steer-fast", action: "reply", text: "单测全过，马上提 MR", confidence: 0.92 }),
    });
    await vi.waitFor(() => expect(midTurnSpy).toHaveBeenCalledTimes(1));

    // 3. Fast handoff cancels the ack timer (ZERO false "already steered" ack!).
    registerPendingSteerReply("dev-1", {
      recordId: "steer-handoff",
      bindingId: "bind-1",
      conversationId: "cid-1",
      groupTitle: "测试2027",
      sender: "俞波",
      text: "顺便帮我查下另一个仓库的问题",
    });
    scheduleSteerAck("dev-1", "steer-handoff", "不应该发出的误报回执", 60, sendAck);
    dispatchRemoteEvent("conn-dev", {
      type: "extension_ui_request",
      id: "req-fast-handoff",
      method: "input",
      title: "orbit:dingtalk-reply",
      placeholder: JSON.stringify({ recordId: "steer-handoff", action: "handoff", reason: "另一个仓库的独立问题" }),
    });
    await vi.waitFor(() => expect(releaseSpy).toHaveBeenCalledTimes(1));

    // Wait past the 60ms window and verify neither cancelled timer ever fired!
    await new Promise((r) => setTimeout(r, 90));
    expect(sendAck).toHaveBeenCalledTimes(1);
    expect(answerSpy).toHaveBeenCalledTimes(2);
  } finally {
    uninstall();
  }
});

test("internal orbit:dingtalk-reply bridge forwards optional files (images/videos) and reports sentFiles", async () => {
  connections.set("conn-media", { cwd: "/repo/app", token: Symbol() });
  snapshots.set("conn-media", { ...fresh(), connection: "online" });
  registerActiveDingtalkSession({
    recordId: "dev-media",
    kind: "develop",
    ownerProfile: "org:me",
    bindingId: "bind-1",
    conversationId: "cid-1",
    groupTitle: "测试2027",
    cwd: "/repo/app",
    connectionId: "conn-media",
    sessionPath: "/sessions/dev-media.jsonl",
    sender: "俞波",
    ask: "补录切换会话视频",
    startedAt: Date.now(),
  });
  registerPendingSteerReply("dev-media", {
    recordId: "steer-want-video",
    bindingId: "bind-1",
    conversationId: "cid-1",
    groupTitle: "测试2027",
    sender: "俞波",
    text: "先把刚录好的视频和截图发我看看",
  });

  const answerSpy = vi.spyOn(rpcSession, "answerDialog").mockResolvedValue(undefined);
  const midTurnSpy = vi.spyOn(dingtalk, "dingtalkMidTurnReply").mockResolvedValue({
    delivered: "sent",
    reason: "",
    sentFiles: 2,
    record: { id: "steer-want-video", status: "sent", attachments: ["demo.mp4", "after.png"] } as dingtalk.DingtalkRecord,
  });
  const uninstall = installDingtalkReplyBridge(() => undefined);
  try {
    dispatchRemoteEvent("conn-media", {
      type: "extension_ui_request",
      id: "req-media-reply",
      method: "input",
      title: "orbit:dingtalk-reply",
      placeholder: JSON.stringify({
        recordId: "steer-want-video",
        action: "reply",
        text: "刚录完，视频和截图发群里了：",
        files: ["/tmp/demo.mp4", "/tmp/after.png"],
        confidence: 0.94,
      }),
    });
    await vi.waitFor(() => expect(answerSpy).toHaveBeenCalledTimes(1));
    expect(midTurnSpy).toHaveBeenCalledWith(
      "steer-want-video",
      "dev-media",
      "刚录完，视频和截图发群里了：",
      0.94,
      ["/tmp/demo.mp4", "/tmp/after.png"],
      [],
    );
    expect(JSON.parse(answerSpy.mock.calls[0][1].value!)).toMatchObject({
      ok: true,
      delivered: "sent",
      sentFiles: 2,
      group: "测试2027",
    });
  } finally {
    uninstall();
  }
});

test("findCoalescedDuplicateTarget merges identical same-sender in-flight and just-settled questions without touching media or other senders", () => {
  const unregister = registerActiveDingtalkSession({
    recordId: "rec-1",
    kind: "draft",
    ownerProfile: "org:me",
    bindingId: "bind-1",
    conversationId: "cid-1",
    groupTitle: "测试2027",
    cwd: "/repo/app",
    connectionId: "conn-1",
    sessionPath: "/sessions/1.jsonl",
    sender: "俞波",
    senderId: "u-yubo",
    quotedMessageId: "",
    ask: "@俞波(俞波)  现在有一个问题啊 现在还有你没做完的任务么？",
    startedAt: 10_000,
  });

  expect(
    findCoalescedDuplicateTarget(
      {
        id: "rec-2",
        ownerProfile: "org:me",
        conversationId: "cid-1",
        sender: "俞波",
        senderId: "u-yubo",
        quotedMessageId: "",
        text: "@俞波(俞波) 现在有一个问题啊   现在还有你没做完的任务么？",
      },
      11_000,
    ),
  ).toEqual({ targetRecordId: "rec-1", alreadySettled: false });

  expect(
    findCoalescedDuplicateTarget(
      {
        id: "rec-other-user",
        ownerProfile: "org:me",
        conversationId: "cid-1",
        sender: "李四",
        senderId: "u-lisi",
        quotedMessageId: "",
        text: "@俞波(俞波) 现在有一个问题啊 现在还有你没做完的任务么？",
      },
      11_000,
    ),
  ).toBeNull();

  const settleTime = Date.now();
  unregister();
  expect(
    findCoalescedDuplicateTarget(
      {
        id: "rec-delayed",
        ownerProfile: "org:me",
        conversationId: "cid-1",
        sender: "俞波",
        senderId: "u-yubo",
        quotedMessageId: "",
        text: "@俞波(俞波) 现在有一个问题啊 现在还有你没做完的任务么？",
      },
      settleTime + 5_000,
    ),
  ).toEqual({ targetRecordId: "rec-1", alreadySettled: true });
  expect(
    findCoalescedDuplicateTarget(
      {
        id: "rec-later",
        ownerProfile: "org:me",
        conversationId: "cid-1",
        sender: "俞波",
        senderId: "u-yubo",
        quotedMessageId: "",
        text: "@俞波(俞波) 现在有一个问题啊 现在还有你没做完的任务么？",
      },
      settleTime + 25_000,
    ),
  ).toBeNull();

  registerActiveDingtalkSession({
    recordId: "rec-img-1",
    kind: "draft",
    ownerProfile: "org:me",
    bindingId: "bind-1",
    conversationId: "cid-1",
    groupTitle: "测试2027",
    cwd: "/repo/app",
    connectionId: "conn-2",
    sessionPath: "/sessions/2.jsonl",
    sender: "俞波",
    senderId: "u-yubo",
    ask: "@俞波(俞波) [图片] 帮我看下",
    startedAt: 20_000,
  });
  expect(
    findCoalescedDuplicateTarget(
      {
        id: "rec-img-2",
        ownerProfile: "org:me",
        conversationId: "cid-1",
        sender: "俞波",
        senderId: "u-yubo",
        text: "@俞波(俞波) [图片] 帮我看下",
      },
      20_500,
    ),
  ).toBeNull();
});

test("mid-turn dingtalk_reply with evolveLesson triggers background Skill Evolution for future sessions", async () => {
  connections.set("conn-reflect", { cwd: "/repo/app", token: Symbol() });
  snapshots.set("conn-reflect", { ...fresh(), connection: "online" });
  registerActiveDingtalkSession({
    recordId: "dev-scroll",
    kind: "develop",
    ownerProfile: "org:me",
    bindingId: "bind-1",
    conversationId: "cid-1",
    groupTitle: "测试2027",
    cwd: "/repo/app",
    connectionId: "conn-reflect",
    sessionPath: "/sessions/dev-scroll.jsonl",
    sender: "俞波",
    ask: "那个问题呢？",
    startedAt: Date.now(),
  });
  registerPendingSteerReply("dev-scroll", {
    recordId: "steer-reflect-1",
    bindingId: "bind-1",
    conversationId: "cid-1",
    groupTitle: "测试2027",
    sender: "俞波",
    text: "你跑了一整天连问题都没找到，你需要反思自己吸取这次的教训和汲取经验",
  });

  const answerSpy = vi.spyOn(rpcSession, "answerDialog").mockResolvedValue(undefined);
  vi.spyOn(dingtalk, "dingtalkMidTurnReply").mockResolvedValue({
    delivered: "sent",
    reason: "",
    sentFiles: 0,
    record: { id: "steer-reflect-1", status: "sent" } as dingtalk.DingtalkRecord,
  });
  const evolveSpy = vi.spyOn(dingtalk, "dingtalkSkillReview").mockResolvedValue(true);
  const uninstall = installDingtalkReplyBridge(() => undefined);
  try {
    dispatchRemoteEvent("conn-reflect", {
      type: "extension_ui_request",
      id: "req-reflect",
      method: "input",
      title: "orbit:dingtalk-reply",
      placeholder: JSON.stringify({
        recordId: "steer-reflect-1",
        action: "reply",
        text: "你说得对，我没先复现出大片空白和滚不动就急着改代码了。我现在重新对准虚拟列表长会话复现，并把这条教训沉淀进长期规范。",
        evolveLesson: "UI/交互 Bug 必须先复现用户描述的主症状再改代码，只看到局部偏差或遇到无关单测阻塞时立刻汇报止损。",
        confidence: 0.92,
      }),
    });
    await vi.waitFor(() => expect(evolveSpy).toHaveBeenCalledTimes(1));
    expect(evolveSpy).toHaveBeenCalledWith(
      "steer-reflect-1",
      "org:me",
      "UI/交互 Bug 必须先复现用户描述的主症状再改代码，只看到局部偏差或遇到无关单测阻塞时立刻汇报止损。",
    );
    expect(JSON.parse(answerSpy.mock.calls[0]![1].value!)).toMatchObject({
      ok: true,
      delivered: "sent",
      evolved: true,
    });
  } finally {
    uninstall();
  }
});
