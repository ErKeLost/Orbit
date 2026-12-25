import { afterEach, expect, test, vi } from "vitest";
import type { DingtalkBinding, DingtalkRecord, DingtalkRecordPatch } from "../../../lib/dingtalk";
import type { Event, RpcSessionState, UiRequest } from "../../../lib/protocol";
import { connections, dispatchRemoteEvent, fresh, queryClient, snapshots } from "../../../lib/rpc-core";
import * as rpcSession from "../../../lib/rpc-session";
import * as dingtalk from "../../../lib/dingtalk";
import * as workspaceTabsModule from "../../shell/use-workspace-tabs";
import { ChannelRuntime } from "../../channels/channelRuntime";
import { dingtalkDraftAdapter } from "../useDingtalkBridge";
import { installDingtalkReplyBridge, resetActiveDingtalkSessions } from "./activeSessions";
import { registerChannelContext } from "../../../../src-tauri/resources/channel-context";
import { DINGTALK_REPLY_DIALOG_TITLE, DINGTALK_REPLY_TOOL, registerDingtalkReply } from "../../../../src-tauri/resources/dingtalk-reply";
import { registerSessionGuard } from "../../../../src-tauri/resources/session-guard";

/**
 * 端到端全链路仿真测试：
 * 用真实的 `ChannelRuntime` + `dingtalkDraftAdapter` + `activeSessions` + `installDingtalkReplyBridge`
 * + `developRequest` + 真实的 `dingtalk-reply.ts` / `session-guard.ts` / `channel-context.ts` 扩展，
 * 模拟 2 个钉钉群并发涌入 7 条消息，交替触发：
 *   1. 起草 → 开发交接（含建 Worktree 准备窗口）
 *   2. 准备窗口期到达的相关追补 → 无缝等待开发流式启动后 steer 进开发会话
 *   3. 开发进行中到达的同群不相关提问 → 不排队，直接并行新开起草会话（并带入实时跨群进度）
 *   4. 起草进行中到达的相关补充 → 精准路由 steer 进正在跑的「起草会话」
 *   5. 跨群到达的开发进度追问 → 精准跨群 steer 进正在跑的「开发会话」
 *   6. 起草会话与开发会话分别调用真实 `dingtalk_reply` 工具做中途回复（跨群精准回发原群 + 拦截跨会话越权）
 *   7. 开发会话结束时仍有 1 条未调 `dingtalk_reply` 的被引导消息 → 自动释放回队并开独立会话补回
 *   8. 竞态场景：路由命中正在收尾的会话（isStreaming=false）→ 自动退回新开独立会话，不丢消息
 */

const rpcState = vi.hoisted(() => ({
  owners: new Map<string, string>(),
  streaming: new Map<string, boolean>(),
  steers: [] as Array<{ connectionId: string; message: string; images?: unknown[] }>,
  prompts: [] as Array<{ connectionId: string; message: string }>,
  errors: [] as unknown[],
  request: vi.fn(),
  sendPrompt: vi.fn(),
  answerDialog: vi.fn(),
  api: {
    status: vi.fn(),
    inbox: vi.fn(),
    inboxClaim: vi.fn(),
    inboxUpdate: vi.fn(),
    bindingSession: vi.fn(),
    memoryRecall: vi.fn(),
    images: vi.fn(),
    files: vi.fn(),
    skills: vi.fn(),
    taskContext: vi.fn(),
    taskPrepare: vi.fn(),
    taskFinish: vi.fn(),
    taskContinue: vi.fn(),
    send: vi.fn(),
    sendAck: vi.fn(),
    sendAgentFiles: vi.fn(),
    markSteered: vi.fn(),
    midTurnReply: vi.fn(),
    releaseSteered: vi.fn(),
    routeIncoming: vi.fn(),
    learnFacts: vi.fn().mockResolvedValue(1),
    skillReview: vi.fn().mockResolvedValue(true),
  },
}));

vi.mock("../../../lib/dingtalk", async (original) => ({
  ...await original<typeof import("../../../lib/dingtalk")>(),
  dingtalkStatus: rpcState.api.status,
  dingtalkInbox: rpcState.api.inbox,
  dingtalkInboxClaim: rpcState.api.inboxClaim,
  dingtalkInboxUpdate: rpcState.api.inboxUpdate,
  dingtalkBindingSession: rpcState.api.bindingSession,
  dingtalkMemoryRecall: rpcState.api.memoryRecall,
  dingtalkImages: rpcState.api.images,
  dingtalkFiles: rpcState.api.files,
  dingtalkSkills: rpcState.api.skills,
  dingtalkTaskContext: rpcState.api.taskContext,
  dingtalkTaskPrepare: rpcState.api.taskPrepare,
  dingtalkTaskFinish: rpcState.api.taskFinish,
  dingtalkTaskContinue: rpcState.api.taskContinue,
  dingtalkSend: rpcState.api.send,
  dingtalkSendAck: rpcState.api.sendAck,
  dingtalkSendAgentFiles: rpcState.api.sendAgentFiles,
  dingtalkMarkSteered: rpcState.api.markSteered,
  dingtalkMidTurnReply: rpcState.api.midTurnReply,
  dingtalkReleaseSteered: rpcState.api.releaseSteered,
  dingtalkRouteIncoming: rpcState.api.routeIncoming,
  dingtalkLearnTeamFacts: rpcState.api.learnFacts,
  dingtalkSkillReview: rpcState.api.skillReview,
}));

vi.mock("../../../lib/rpc", async () => {
  const core = await import("../../../lib/rpc-core");
  return {
    answerDialog: rpcState.answerDialog,
    closeWorkspaceConnection: vi.fn(async () => undefined),
    connectionCwd: (id: string) => core.connections.get(id)?.cwd ?? "",
    connectionOwningSession: (path: string) => rpcState.owners.get(path) ?? "",
    connectionSnapshot: (id: string) => core.snapshots.get(id),
    queryClient: core.queryClient,
    markIsolatedRootConnection: vi.fn(),
    registerInternalDialogHandler: core.registerInternalDialogHandler,
    report: (err: unknown) => { rpcState.errors.push(err); },
    request: rpcState.request,
    setSessionRoots: vi.fn(async (roots: string[], id: string) => {
      const snap = core.snapshots.get(id);
      if (snap) {
        core.snapshots.set(id, {
          ...snap,
          statuses: { ...snap.statuses, "gui-workspace": JSON.stringify({ roots }) },
        });
      }
    }),
    subscribeSessionEvents: core.subscribeSessionEvents,
    subscribeSnapshot: (await import("../../../lib/rpc-connection")).subscribeSnapshot,
  };
});

vi.mock("../../../lib/rpc-session", async (original) => ({
  ...await original<typeof import("../../../lib/rpc-session")>(),
  sendPrompt: rpcState.sendPrompt,
  answerDialog: rpcState.answerDialog,
}));

vi.mock("../../../shared/ui/toast", () => ({
  toast: { info: vi.fn(), warning: vi.fn(), success: vi.fn() },
}));

vi.mock("../../../lib/worktree-projects", () => ({
  rememberWorktreeProjects: vi.fn(),
}));

vi.mock("../../../lib/projects", async (original) => ({
  ...await original<typeof import("../../../lib/projects")>(),
  configuredExtraRoots: () => [],
}));

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 15));

function makeBinding(id: string, conversationId: string, title: string, cwd: string, mode: "auto" | "draft"): DingtalkBinding {
  return {
    id,
    conversationId,
    title,
    cwd,
    enabled: true,
    mode,
    allowAutoDevelop: true,
    permission: "full",
    allowedSenders: [],
    allowCode: true,
    sessionPath: "",
  };
}

function makeRecord(overrides: Partial<DingtalkRecord> & Pick<DingtalkRecord, "id" | "conversationId" | "bindingId" | "title" | "cwd" | "sender" | "text">): DingtalkRecord {
  const now = Date.now();
  return {
    eventKey: `evt-${overrides.id}`,
    messageId: `msg-${overrides.id}`,
    senderId: `uid-${overrides.sender}`,
    quoted: "",
    ownerProfile: "org:me",
    createdAt: now,
    receivedAt: now,
    status: "queued",
    sessionPath: "",
    draft: "",
    confidence: null,
    needsHuman: false,
    reply: "",
    sentAt: null,
    auto: false,
    attempts: 0,
    notes: [],
    error: "",
    ...overrides,
  };
}

afterEach(() => {
  delete dingtalkDraftAdapter.ackDelays;
  resetActiveDingtalkSessions();
  queryClient.clear();
  snapshots.clear();
  connections.clear();
  rpcState.owners.clear();
  rpcState.streaming.clear();
  rpcState.steers.length = 0;
  rpcState.prompts.length = 0;
  rpcState.errors.length = 0;
  rpcState.request.mockReset();
  rpcState.sendPrompt.mockReset();
  rpcState.answerDialog.mockReset();
  for (const fn of Object.values(rpcState.api)) fn.mockReset();
  vi.restoreAllMocks();
});

test("multi-session cross-group E2E: steers into BOTH developing and drafting sessions, delivers mid-turn replies, handles worktree handoff & unreplied fallback", async () => {
  const bindingDev = makeBinding("bind-dev", "cid-dev", "测试2027", "/repo/hbuilderx-ai-chat", "auto");
  const bindingProd = makeBinding("bind-prod", "cid-prod", "产品评审群", "/repo/product-docs", "auto");
  const inbox = new Map<string, DingtalkRecord>();
  const sentLog: Array<{ id: string; conversationId: string; text: string; auto: boolean; midTurn?: boolean }> = [];
  const routerCalls: Array<{ incomingId: string; seenActiveIds: string[]; seenKinds: Record<string, string> }> = [];
  const dialogReplies = new Map<string, string>();
  let devPrepareGate!: () => void;
  const devPreparePromise = new Promise<void>((resolve) => { devPrepareGate = resolve; });
  let connSeq = 0;

  const emitTo = (connectionId: string, event: Event) => dispatchRemoteEvent(connectionId, event);
  const openFakeSession = (cwd: string, sessionPath?: string) => {
    const id = `conn-${++connSeq}`;
    const file = sessionPath || `/sessions/${id}.jsonl`;
    const state = { sessionFile: file, sessionId: id, isStreaming: false, isCompacting: false, messageCount: 0 } as RpcSessionState;
    connections.set(id, { cwd, token: Symbol() });
    snapshots.set(id, {
      ...fresh(),
      state,
      connection: "online",
      statuses: { "gui-tools": JSON.stringify({ active: ["read", "bash", "edit", "write"], tools: [{ name: "read" }, { name: "bash" }, { name: "edit" }, { name: "write" }] }) },
    });
    rpcState.owners.set(file, id);
    rpcState.streaming.set(id, false);
    return { id, file };
  };

  // Wire fake Pi RPC transport backing `ChannelRuntime` + `developRequest` + `routeIncoming`.
  vi.spyOn(workspaceTabsModule.workspaceTabs, "openBackground").mockImplementation(async (cwd, opts) => {
    return openFakeSession(cwd, opts?.sessionPath).id;
  });

  rpcState.request.mockImplementation(async (cmd: { type?: string; message?: string; images?: unknown[] }, _timeout?: number, id?: string) => {
    const connId = id ?? "";
    const snap = snapshots.get(connId);
    if (cmd.type === "get_state") {
      return { ...(snap?.state ?? {}), isStreaming: rpcState.streaming.get(connId) === true, isCompacting: false, messageCount: snap?.state?.messageCount ?? 0 };
    }
    if (cmd.type === "get_available_models") return { models: [] };
    if (cmd.type === "steer") {
      rpcState.steers.push({ connectionId: connId, message: cmd.message ?? "", images: cmd.images });
      return {};
    }
    if (cmd.type === "prompt" && cmd.message?.startsWith("/gui-session-guard")) {
      const args = JSON.parse(cmd.message.slice("/gui-session-guard ".length));
      if (snap) snapshots.set(connId, { ...snap, statuses: { ...snap.statuses, "gui-session-guard": JSON.stringify({ armed: true, ...args }) } });
      return {};
    }
    if (cmd.type === "prompt" && cmd.message?.startsWith("/gui-channel-context")) {
      const args = JSON.parse(cmd.message.slice("/gui-channel-context ".length));
      if (snap) snapshots.set(connId, { ...snap, statuses: { ...snap.statuses, "gui-channel-context": JSON.stringify({ armed: true, dingtalkReply: args.dingtalkReply === true }) } });
      return {};
    }
    return {};
  });

  rpcState.sendPrompt.mockImplementation(async (cmd: { message?: string }, id: string) => {
    rpcState.prompts.push({ connectionId: id, message: cmd.message ?? "" });
    rpcState.streaming.set(id, true);
    const snap = snapshots.get(id);
    if (snap?.state) snapshots.set(id, { ...snap, state: { ...snap.state, isStreaming: true } });
    emitTo(id, { type: "agent_start" });
    return { disposition: "started" };
  });

  rpcState.answerDialog.mockImplementation(async (req: UiRequest, ans: { value?: string }) => {
    dialogReplies.set(req.id, ans.value ?? "");
  });

  // Wire fake Rust DingTalk backend state machine.
  rpcState.api.status.mockImplementation(async () => ({
    supported: true,
    dws: { installed: true, path: "dws", managed: false, version: "1.0", error: "" },
    auth: { authenticated: true, ownerProfile: "org:me", message: "", who: "俞波", failed: false },
    login: { state: "idle", message: "" },
    install: { state: "idle", message: "" },
    listener: { state: "online", since: 0, lastEventAt: Date.now(), error: "", retryIn: null, pid: 1 },
    counts: { waiting: 0, working: 0, unbound: 0 },
    config: {
      enabled: true, dwsPath: "", profile: "", mode: "auto", replyStyle: "plain", atSender: true, aiTag: "auto",
      contextMessages: 8, maxMessageAgeSecs: 600, maxRunsPerHour: 50, maxRepliesPerHour: 50, minConfidence: 0.6,
      maxReplyChars: 1200, turnTimeoutSecs: 600, unbound: "inbox", memory: false, bindings: [bindingDev, bindingProd],
    },
  }));
  rpcState.api.inbox.mockImplementation(async () => [...inbox.values()]);
  rpcState.api.inboxClaim.mockImplementation(async (busy: string[], attempted: string[]) => {
    const next = [...inbox.values()]
      .filter((r) => r.status === "queued" && !attempted.includes(r.id) && !busy.includes(r.bindingId))
      .sort((a, b) => a.receivedAt - b.receivedAt)[0];
    if (!next) return null;
    const claimed: DingtalkRecord = { ...next, status: "running", draftRun: `run-${next.id}-${Date.now()}` };
    inbox.set(claimed.id, claimed);
    return claimed;
  });
  rpcState.api.inboxUpdate.mockImplementation(async (id: string, patch: DingtalkRecordPatch) => {
    const cur = inbox.get(id)!;
    const next: DingtalkRecord = {
      ...cur,
      ...patch,
      ...(patch.status && patch.status !== "running" ? { draftRun: "" } : {}),
    };
    inbox.set(id, next);
    return next;
  });
  rpcState.api.bindingSession.mockResolvedValue(undefined);
  rpcState.api.memoryRecall.mockResolvedValue({
    replies: [], facts: [], thread: [], context: [], personal: [], work: [], notes: [], quoted: "",
  });
  rpcState.api.images.mockResolvedValue({ images: [], notes: [] });
  rpcState.api.files.mockResolvedValue({ files: [], notes: [] });
  rpcState.api.skills.mockResolvedValue([]);
  rpcState.api.taskContext.mockResolvedValue({ quoted: "", thread: [] });
  rpcState.api.taskPrepare.mockImplementation(async (id: string) => {
    // Pause worktree preparation so we can inject Msg 2 right inside the draft→dev handoff window!
    if (id === "msg-1-dev") await devPreparePromise;
    const rec = inbox.get(id)!;
    const worktreeCwd = `/worktrees/${id}`;
    const sessionPath = `/sessions/dev-${id}.jsonl`;
    const updated: DingtalkRecord = {
      ...rec,
      taskSession: { cwd: worktreeCwd, sessionPath },
      taskWorkspaces: [{
        root: rec.cwd,
        baseBranch: "dev",
        worktree: { id: `wt-${id}`, project: rec.cwd, source: rec.cwd, tree: worktreeCwd, cwd: worktreeCwd, branch: "fix/unify-branch-icon", base: "abc123", sessionPath },
      }],
    };
    inbox.set(id, updated);
    return { cwd: worktreeCwd, sessionPath, workspaces: updated.taskWorkspaces! };
  });
  rpcState.api.taskFinish.mockImplementation(async (id: string, _run: string, _session: string, reply: string, confidence: number | null, _basis: string | null, _notes: string[], _cand: unknown, _roots: string[], options?: { needsHuman?: boolean; warning?: string }) => {
    const cur = inbox.get(id)!;
    const next: DingtalkRecord = {
      ...cur,
      status: options?.needsHuman ? "needs_you" : "drafted",
      orbitOnly: false,
      needsHuman: Boolean(options?.needsHuman),
      draft: reply,
      confidence,
      error: options?.warning ?? "",
      draftRun: "",
    };
    inbox.set(id, next);
    return next;
  });
  rpcState.api.sendAck.mockResolvedValue(true);
  rpcState.api.send.mockImplementation(async (id: string, text: string, auto: boolean) => {
    const cur = inbox.get(id)!;
    const next: DingtalkRecord = { ...cur, status: "sent", reply: text, auto, sentAt: Date.now(), orbitOnly: false, needsHuman: false, draftRun: "" };
    inbox.set(id, next);
    sentLog.push({ id, conversationId: cur.conversationId, text, auto, midTurn: cur.midTurnReply });
    return next;
  });
  rpcState.api.markSteered.mockImplementation(async (id: string, _run: string, targetRecordId: string, reason: string) => {
    const cur = inbox.get(id)!;
    const next: DingtalkRecord = { ...cur, steeredIntoId: targetRecordId, notes: [...cur.notes, `steered->${targetRecordId}:${reason}`] };
    inbox.set(id, next);
    return next;
  });
  rpcState.api.midTurnReply.mockImplementation(async (id: string, targetRecordId: string, text: string, confidence?: number) => {
    const cur = inbox.get(id)!;
    if (cur.steeredIntoId !== targetRecordId) throw new Error("unauthorized");
    const next: DingtalkRecord = {
      ...cur,
      status: "sent",
      draft: text,
      reply: text,
      confidence: confidence ?? 0.9,
      midTurnReply: true,
      auto: true,
      sentAt: Date.now(),
      draftRun: "",
    };
    inbox.set(id, next);
    sentLog.push({ id, conversationId: cur.conversationId, text, auto: true, midTurn: true });
    return { delivered: "sent", reason: "", record: next };
  });
  rpcState.api.releaseSteered.mockImplementation(async (id: string, targetRecordId: string, note: string) => {
    const cur = inbox.get(id)!;
    if (cur.steeredIntoId !== targetRecordId || cur.status !== "running") return null;
    const next: DingtalkRecord = { ...cur, status: "queued", steeredIntoId: "", draftRun: "", notes: [...cur.notes, note] };
    inbox.set(id, next);
    return next;
  });

  // Semantic router LLM double: inspects the REAL `activeSessions` list produced by `activeSessions.ts`.
  rpcState.api.routeIncoming.mockImplementation(async (id: string, _run: string, activeSessions: Array<{ recordId: string; kind: string }>) => {
    routerCalls.push({
      incomingId: id,
      seenActiveIds: activeSessions.map((s) => s.recordId),
      seenKinds: Object.fromEntries(activeSessions.map((s) => [s.recordId, s.kind])),
    });
    if (id === "msg-2-steer-dev-preparing" && activeSessions.some((s) => s.recordId === "msg-1-dev")) {
      return { action: "steer", targetRecordId: "msg-1-dev", confidence: 0.93, reason: "追补同一个分支图标任务" };
    }
    if (id === "msg-4-steer-draft" && activeSessions.some((s) => s.recordId === "msg-3-draft")) {
      return { action: "steer", targetRecordId: "msg-3-draft", confidence: 0.94, reason: "补充当前 markdown 分析范围" };
    }
    if (id === "msg-5-crossgroup-steer-dev" && activeSessions.some((s) => s.recordId === "msg-1-dev")) {
      return { action: "steer", targetRecordId: "msg-1-dev", confidence: 0.91, reason: "跨群追问分支图标开发进度" };
    }
    if (id === "msg-7-race-settled" && activeSessions.some((s) => s.recordId === "msg-3-draft")) {
      // Simulate the target stopping streaming RIGHT as the router returns!
      rpcState.streaming.set(connDraft3, false);
      return { action: "steer", targetRecordId: "msg-3-draft", confidence: 0.9, reason: "追问 markdown" };
    }
    return { action: "new_session", confidence: 0.89, reason: "独立新话题" };
  });

  const uninstallBridge = installDingtalkReplyBridge(() => undefined);
  const runtime = new ChannelRuntime(dingtalkDraftAdapter);
  let connDraft3 = "";
  try {
    // ── Step 1: Msg 1 arrives in 测试2027 → 0 active sessions → skips router → opens draft session conn-1
    inbox.set("msg-1-dev", makeRecord({
      id: "msg-1-dev", conversationId: "cid-dev", bindingId: "bind-dev", title: "测试2027",
      cwd: "/repo/hbuilderx-ai-chat", sender: "俞波", text: "把分支图标改成和 hbuilder 一致", receivedAt: 100,
    }));
    await runtime.pump();
    expect(routerCalls).toHaveLength(0);
    const connDraft1 = rpcState.prompts[0].connectionId;

    // Msg 1's draft concludes `REPLY_ACTION: develop` → hands off to dev worktree (held at devPreparePromise).
    rpcState.streaming.set(connDraft1, false);
    emitTo(connDraft1, {
      type: "message_end",
      message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "CONFIDENCE: 0.92\nREPLY_ACTION: develop\n\n统一分支图标样式。" }] },
    });
    emitTo(connDraft1, { type: "agent_settled", aborted: false });
    await flush();

    // ── Step 2: Msg 2 arrives DURING THE `draft → develop` WORKTREE PREP WINDOW!
    inbox.set("msg-2-steer-dev-preparing", makeRecord({
      id: "msg-2-steer-dev-preparing", conversationId: "cid-dev", bindingId: "bind-dev", title: "测试2027",
      cwd: "/repo/hbuilderx-ai-chat", sender: "俞波", text: "顺便检查一下深色主题 hover 态", receivedAt: 200,
    }));
    const pump2 = runtime.pump();
    await flush();
    // Router ALREADY saw msg-1-dev as kind="develop" even while worktree was still being prepared!
    expect(routerCalls[0]).toMatchObject({ incomingId: "msg-2-steer-dev-preparing", seenActiveIds: ["msg-1-dev"], seenKinds: { "msg-1-dev": "develop" } });

    // Now finish worktree setup → dev session conn-dev starts streaming → Msg 2 seamlessly steers into it!
    devPrepareGate();
    await pump2;
    await flush();
    expect(inbox.get("msg-1-dev")?.error).toBe("");
    expect(rpcState.errors).toEqual([]);
    const connDev1 = rpcState.prompts.find((p) => p.connectionId !== connDraft1 && p.message.includes("把分支图标改成和 hbuilder 一致"))?.connectionId;
    expect(connDev1).toBeDefined();
    expect(rpcState.steers).toHaveLength(1);
    expect(rpcState.steers[0].connectionId).toBe(connDev1);
    expect(rpcState.steers[0].message).toContain("replyRecordId: msg-2-steer-dev-preparing");

    // ── Step 3: Msg 3 (unrelated!) arrives in THE SAME GROUP 测试2027 while connDev1 is developing → ZERO QUEUING!
    inbox.set("msg-3-draft", makeRecord({
      id: "msg-3-draft", conversationId: "cid-dev", bindingId: "bind-dev", title: "测试2027",
      cwd: "/repo/hbuilderx-ai-chat", sender: "俞波", text: "分析一下我们 chat 区域 markdown 现在是怎么做的", receivedAt: 300,
    }));
    await runtime.pump();
    const prompt3 = rpcState.prompts.find((p) => p.message.includes("chat 区域 markdown"));
    expect(prompt3).toBeDefined();
    connDraft3 = prompt3!.connectionId;
    expect(connDraft3).not.toBe(connDev1);
    // The new draft session prompt ALSO received the live cross-group active session summary!
    expect(prompt3!.message).toContain("【当前正在运行的钉钉会话（跨群实时进展）】");
    expect(prompt3!.message).toContain("fix/unify-branch-icon");

    // ── Step 4: Msg 4 (supplement to Msg 3) arrives while BOTH connDev1 (develop) & connDraft3 (draft) are running!
    inbox.set("msg-4-steer-draft", makeRecord({
      id: "msg-4-steer-draft", conversationId: "cid-dev", bindingId: "bind-dev", title: "测试2027",
      cwd: "/repo/hbuilderx-ai-chat", sender: "俞波", text: "重点帮我看下数学公式和代码块高亮", receivedAt: 400,
    }));
    await runtime.pump();
    const route4 = routerCalls.find((c) => c.incomingId === "msg-4-steer-draft")!;
    expect(route4.seenActiveIds.sort()).toEqual(["msg-1-dev", "msg-3-draft"]);
    expect(route4.seenKinds).toEqual({ "msg-1-dev": "develop", "msg-3-draft": "draft" });
    // Steer landed directly in the RUNNING DRAFT SESSION `connDraft3`!
    const steer4 = rpcState.steers.find((s) => s.message.includes("replyRecordId: msg-4-steer-draft"));
    expect(steer4?.connectionId).toBe(connDraft3);

    // ── Step 5: Msg 5 arrives CROSS-GROUP (from 产品评审群!) asking about Msg 1's dev progress!
    inbox.set("msg-5-crossgroup-steer-dev", makeRecord({
      id: "msg-5-crossgroup-steer-dev", conversationId: "cid-prod", bindingId: "bind-prod", title: "产品评审群",
      cwd: "/repo/product-docs", sender: "产品同学", text: "那个分支图标改到哪了？", receivedAt: 500,
    }));
    await runtime.pump();
    const steer5 = rpcState.steers.find((s) => s.message.includes("replyRecordId: msg-5-crossgroup-steer-dev"));
    expect(steer5?.connectionId).toBe(connDev1);
    expect(steer5?.message).toContain("跨群消息");

    // ── Step 6: Mid-turn replies via `orbit:dingtalk-reply`!
    // 6a. `connDraft3` replies mid-turn to Msg 4 (while continuing its main analysis!).
    emitTo(connDraft3, {
      type: "extension_ui_request",
      id: "ui-reply-4",
      method: "input",
      title: DINGTALK_REPLY_DIALOG_TITLE,
      placeholder: JSON.stringify({ recordId: "msg-4-steer-draft", text: "收到，已经把数学公式和代码块高亮一起纳入排查。", confidence: 0.92 }),
    });
    // 6b. `connDev1` replies mid-turn CROSS-GROUP to Msg 5 (goes to cid-prod!).
    emitTo(connDev1, {
      type: "extension_ui_request",
      id: "ui-reply-5",
      method: "input",
      title: DINGTALK_REPLY_DIALOG_TITLE,
      placeholder: JSON.stringify({ recordId: "msg-5-crossgroup-steer-dev", text: "正在跑最后一组单测，马上提 MR。", confidence: 0.95 }),
    });
    // 6c. `connDev1` tries unauthorized cross-session reply to Msg 4 → MUST BE REJECTED!
    emitTo(connDev1, {
      type: "extension_ui_request",
      id: "ui-reply-unauth",
      method: "input",
      title: DINGTALK_REPLY_DIALOG_TITLE,
      placeholder: JSON.stringify({ recordId: "msg-4-steer-draft", text: "越权回复", confidence: 0.99 }),
    });
    await flush();

    expect(JSON.parse(dialogReplies.get("ui-reply-4")!)).toMatchObject({ ok: true, delivered: "sent", group: "测试2027" });
    expect(JSON.parse(dialogReplies.get("ui-reply-5")!)).toMatchObject({ ok: true, delivered: "sent", group: "产品评审群" });
    expect(JSON.parse(dialogReplies.get("ui-reply-unauth")!)).toMatchObject({ ok: false });
    expect(sentLog.find((s) => s.id === "msg-4-steer-draft")).toMatchObject({ conversationId: "cid-dev", midTurn: true });
    expect(sentLog.find((s) => s.id === "msg-5-crossgroup-steer-dev")).toMatchObject({ conversationId: "cid-prod", midTurn: true });

    // ── Step 7: Msg 7 arrives right as `connDraft3` stops streaming (race condition!) → degrades cleanly to new_session!
    inbox.set("msg-7-race-settled", makeRecord({
      id: "msg-7-race-settled", conversationId: "cid-dev", bindingId: "bind-dev", title: "测试2027",
      cwd: "/repo/hbuilderx-ai-chat", sender: "俞波", text: "顺便看看 markdown 表格滚动条", receivedAt: 700,
    }));
    await runtime.pump();
    // Must NOT steer into stopped connDraft3; must open a brand new draft session!
    expect(rpcState.steers.some((s) => s.message.includes("msg-7-race-settled"))).toBe(false);
    expect(rpcState.prompts.some((p) => p.message.includes("markdown 表格滚动条"))).toBe(true);

    // ── Step 8: `connDev1` finishes Msg 1 WITHOUT calling dingtalk_reply for Msg 2 → automatic fallback re-queues & drafts Msg 2!
    rpcState.streaming.set(connDev1, false);
    emitTo(connDev1, {
      type: "message_end",
      message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "CONFIDENCE: 0.96\nREPLY_ACTION: answer\n\nMR !744 已提交，全量单测通过。" }] },
    });
    emitTo(connDev1, { type: "agent_settled", aborted: false });
    await flush();

    // Msg 1 auto-sent its final MR reply!
    expect(sentLog.find((s) => s.id === "msg-1-dev")).toMatchObject({ conversationId: "cid-dev", text: "MR !744 已提交，全量单测通过。" });
    // Msg 2 (unreplied during dev) was released back to queue, immediately re-claimed by pump(), and opened its own independent draft session!
    expect(inbox.get("msg-2-steer-dev-preparing")?.steeredIntoId).toBe("");
    const fallbackPrompt2 = rpcState.prompts.find((p) => p.message.includes("深色主题 hover 态"));
    expect(fallbackPrompt2).toBeDefined();

    // Complete fallback session for Msg 2 and verify it replies cleanly too!
    rpcState.streaming.set(fallbackPrompt2!.connectionId, false);
    emitTo(fallbackPrompt2!.connectionId, {
      type: "message_end",
      message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "CONFIDENCE: 0.91\nREPLY_ACTION: answer\n\n深色主题 hover 态也已一并确认无底色残留。" }] },
    });
    emitTo(fallbackPrompt2!.connectionId, { type: "agent_settled", aborted: false });
    await flush();
    expect(sentLog.find((s) => s.id === "msg-2-steer-dev-preparing")).toMatchObject({
      conversationId: "cid-dev",
      text: "深色主题 hover 态也已一并确认无底色残留。",
    });
    expect(rpcState.errors).toEqual([]);
  } finally {
    uninstallBridge();
  }
});

test("real Pi extension harness: dingtalk_reply is hidden in normal chats, active & allowed in readonly DingTalk sessions, blocks headless question popups, and returns formatted receipt", async () => {
  const registeredTools = new Map<string, { defaultActive?: boolean; execute: (...args: unknown[]) => Promise<unknown> }>();
  const commands = new Map<string, (args: string, ctx: unknown) => Promise<void>>();
  const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>();
  const allBuiltinTools = ["read", "grep", "find", "ls", "bash", "edit", "write", "question"];
  let activeTools = [...allBuiltinTools];

  const fakePi = {
    registerTool: (tool: { name: string; defaultActive?: boolean; execute: (...args: unknown[]) => Promise<unknown> }) => {
      registeredTools.set(tool.name, tool);
      if (tool.defaultActive) activeTools.push(tool.name);
    },
    registerCommand: (name: string, spec: { handler: (args: string, ctx: unknown) => Promise<void> }) => {
      commands.set(name, spec.handler);
    },
    on: (event: string, fn: (...args: unknown[]) => unknown) => {
      const list = listeners.get(event) ?? [];
      list.push(fn);
      listeners.set(event, list);
    },
    getAllTools: () => [...new Set([...allBuiltinTools, ...registeredTools.keys()])].map((name) => ({ name })),
    getActiveTools: () => [...activeTools],
    setActiveTools: (next: string[]) => { activeTools = [...next]; },
  };

  registerSessionGuard(fakePi as never);
  registerChannelContext(fakePi as never);
  registerDingtalkReply(fakePi as never);

  // Normal chat session: dingtalk_reply must NOT be active by default.
  expect(activeTools).not.toContain(DINGTALK_REPLY_TOOL);

  const uiInputs: Array<{ title: string; placeholder: string }> = [];
  const fakeCtx = {
    cwd: process.cwd(),
    waitForIdle: async () => undefined,
    ui: {
      setStatus: () => undefined,
      input: async (title: string, placeholder: string) => {
        uiInputs.push({ title, placeholder });
        return JSON.stringify({ ok: true, delivered: "sent", group: "测试2027" });
      },
    },
  };

  // Arm readonly DingTalk guard + channel context with dingtalkReply=true.
  await commands.get("gui-session-guard")!(JSON.stringify({ level: "readonly", root: process.cwd(), roots: [], allowDingtalkReply: true }), fakeCtx);
  await commands.get("gui-channel-context")!(JSON.stringify({ text: "钉钉起草规范", dingtalkReply: true }), fakeCtx);

  expect(activeTools).toContain(DINGTALK_REPLY_TOOL);
  expect(activeTools).not.toContain("bash");
  expect(activeTools).not.toContain("question");

  // Guard allows `dingtalk_reply`, still blocks `bash` AND hard-blocks headless desktop `question` modal!
  const toolCallHooks = listeners.get("tool_call") ?? [];
  expect(toolCallHooks.map((fn) => fn({ toolName: DINGTALK_REPLY_TOOL, input: { recordId: "r1", text: "hi" } }, fakeCtx)).filter(Boolean)).toEqual([]);
  expect(toolCallHooks.map((fn) => fn({ toolName: "bash", input: { command: "ls" } }, fakeCtx)).filter(Boolean)[0]).toMatchObject({ block: true });
  expect(toolCallHooks.map((fn) => fn({ toolName: "question", input: { questions: [] } }, fakeCtx)).filter(Boolean)[0]).toMatchObject({ block: true });

  // Execute the real `dingtalk_reply` tool!
  const tool = registeredTools.get(DINGTALK_REPLY_TOOL)!;
  const result = await tool.execute("call-1", { recordId: "rec-9", text: "正在排查，预计 1 分钟答复", confidence: 0.9 }, undefined, undefined, fakeCtx) as {
    content: Array<{ text: string }>;
    details: { delivered: string; group: string };
  };
  expect(uiInputs).toHaveLength(1);
  expect(uiInputs[0].title).toBe(DINGTALK_REPLY_DIALOG_TITLE);
  expect(JSON.parse(uiInputs[0].placeholder)).toEqual({ recordId: "rec-9", action: "reply", text: "正在排查，预计 1 分钟答复", confidence: 0.9 });
  expect(result.content[0].text).toContain("已中途直接回复到钉钉群「测试2027」");
  expect(result.content[0].text).toContain("继续完成你原本的主任务");
  expect(result.details).toMatchObject({ delivered: "sent", group: "测试2027" });

  // Execute real `dingtalk_reply` tool with `action: "handoff"` (bouncing an unrelated task to a fresh session)!
  const handoffCtx = {
    ...fakeCtx,
    ui: {
      setStatus: () => undefined,
      input: async (title: string, placeholder: string) => {
        uiInputs.push({ title, placeholder });
        return JSON.stringify({ ok: true, handedOff: true, group: "测试2027", reason: "另一件独立开单需求" });
      },
    },
  };
  const handoffResult = await tool.execute(
    "call-2",
    { recordId: "rec-10", action: "handoff", reason: "另一件独立开单需求" },
    undefined,
    undefined,
    handoffCtx,
  ) as {
    content: Array<{ text: string }>;
    details: { handedOff: boolean; group: string; reason: string };
  };
  expect(uiInputs).toHaveLength(2);
  expect(JSON.parse(uiInputs[1].placeholder)).toEqual({ recordId: "rec-10", action: "handoff", reason: "另一件独立开单需求" });
  expect(handoffResult.content[0].text).toContain("移交 Orbit 立即新开独立会话受理");
  expect(handoffResult.content[0].text).toContain("请勿在当前回复里承诺替它开单");
  expect(handoffResult.details).toMatchObject({ handedOff: true, group: "测试2027", reason: "另一件独立开单需求" });

  // Execute real `dingtalk_reply` tool with `files` (video + screenshot)!
  const mediaCtx = {
    ...fakeCtx,
    ui: {
      setStatus: () => undefined,
      input: async (title: string, placeholder: string) => {
        uiInputs.push({ title, placeholder });
        return JSON.stringify({ ok: true, delivered: "sent", sentFiles: 2, group: "测试2027" });
      },
    },
  };
  const mediaResult = await tool.execute(
    "call-3",
    { recordId: "rec-11", action: "reply", text: "实机录屏和截图发你了", files: ["/tmp/demo.mp4", "/tmp/after.png"], confidence: 0.92 },
    undefined,
    undefined,
    mediaCtx,
  ) as {
    content: Array<{ text: string }>;
    details: { delivered: string; sentFiles: number };
  };
  expect(JSON.parse(uiInputs[2].placeholder)).toEqual({
    recordId: "rec-11",
    action: "reply",
    text: "实机录屏和截图发你了",
    confidence: 0.92,
    files: ["/tmp/demo.mp4", "/tmp/after.png"],
  });
  expect(mediaResult.content[0].text).toContain("附带发出 2 份媒体/文件");
  expect(mediaResult.details).toMatchObject({ delivered: "sent", sentFiles: 2 });

  // Also arm a `"worktree"` background dev session and verify `question` popup is STILL hard-blocked while `evolveLesson` flows through!
  await commands.get("gui-session-guard")!(JSON.stringify({ level: "worktree", root: process.cwd(), roots: [], allowDingtalkReply: true }), fakeCtx);
  expect(toolCallHooks.map((fn) => fn({ toolName: "question", input: { questions: [] } }, fakeCtx)).filter(Boolean)[0]).toMatchObject({
    block: true,
    reason: expect.stringContaining("question"),
  });
  const evolveCtx = {
    ...fakeCtx,
    ui: {
      setStatus: () => undefined,
      input: async (title: string, placeholder: string) => {
        uiInputs.push({ title, placeholder });
        return JSON.stringify({ ok: true, delivered: "sent", evolved: true, group: "测试2027" });
      },
    },
  };
  const evolveResult = await tool.execute(
    "call-4",
    {
      recordId: "rec-12",
      action: "reply",
      text: "这次没先复现出主症状就改代码，我已经吸取教训并沉淀进长期规范。",
      evolveLesson: "UI/滚动问题开工前必须先复现用户核心症状并分段打点，未复现主症状前严禁盲目改代码",
      confidence: 0.94,
    },
    undefined,
    undefined,
    evolveCtx,
  ) as { content: Array<{ text: string }> };
  expect(JSON.parse(uiInputs[3].placeholder)).toMatchObject({
    recordId: "rec-12",
    evolveLesson: "UI/滚动问题开工前必须先复现用户核心症状并分段打点，未复现主症状前严禁盲目改代码",
  });
  expect(evolveResult.content[0].text).toContain("已触发 Orbit 自进化引擎把本次教训沉淀进长期 Skill");
});

test("instant feedback E2E: immediate ack on develop & continue_task, adaptive ack on busy steer & slow new_session, zero spam on fast reply or handoff", async () => {
  const bindingDev = makeBinding("bind-dev", "cid-dev", "测试2027", "/repo/hbuilderx-ai-chat", "auto");
  const inbox = new Map<string, DingtalkRecord>();
  const ackLog: Array<{ id: string; text: string }> = [];
  const sentLog: Array<{ id: string; text: string; midTurn?: boolean }> = [];
  let connSeq = 0;

  const emitTo = (connectionId: string, event: Event) => dispatchRemoteEvent(connectionId, event);
  const openFakeSession = (cwd: string, sessionPath?: string) => {
    const id = `ack-conn-${++connSeq}`;
    const file = sessionPath || `/sessions/${id}.jsonl`;
    const state = { sessionFile: file, sessionId: id, isStreaming: false, isCompacting: false, messageCount: 0 } as RpcSessionState;
    connections.set(id, { cwd, token: Symbol() });
    snapshots.set(id, {
      ...fresh(),
      state,
      connection: "online",
      statuses: { "gui-tools": JSON.stringify({ active: ["read", "bash", "edit", "write"], tools: [{ name: "read" }, { name: "bash" }, { name: "edit" }, { name: "write" }] }) },
    });
    rpcState.owners.set(file, id);
    rpcState.streaming.set(id, false);
    return { id, file };
  };

  vi.spyOn(workspaceTabsModule.workspaceTabs, "openBackground").mockImplementation(async (cwd, opts) => {
    return openFakeSession(cwd, opts?.sessionPath).id;
  });

  rpcState.request.mockImplementation(async (cmd: { type?: string; message?: string; images?: unknown[] }, _timeout?: number, id?: string) => {
    const connId = id ?? "";
    const snap = snapshots.get(connId);
    if (cmd.type === "get_state") {
      return { ...(snap?.state ?? {}), isStreaming: rpcState.streaming.get(connId) === true, isCompacting: false, messageCount: snap?.state?.messageCount ?? 0 };
    }
    if (cmd.type === "get_available_models") return { models: [] };
    if (cmd.type === "steer") {
      rpcState.steers.push({ connectionId: connId, message: cmd.message ?? "", images: cmd.images });
      return {};
    }
    if (cmd.type === "prompt" && cmd.message?.startsWith("/gui-session-guard")) {
      const args = JSON.parse(cmd.message.slice("/gui-session-guard ".length));
      if (snap) snapshots.set(connId, { ...snap, statuses: { ...snap.statuses, "gui-session-guard": JSON.stringify({ armed: true, ...args }) } });
      return {};
    }
    if (cmd.type === "prompt" && cmd.message?.startsWith("/gui-channel-context")) {
      const args = JSON.parse(cmd.message.slice("/gui-channel-context ".length));
      if (snap) snapshots.set(connId, { ...snap, statuses: { ...snap.statuses, "gui-channel-context": JSON.stringify({ armed: true, dingtalkReply: args.dingtalkReply === true }) } });
      return {};
    }
    return {};
  });

  rpcState.sendPrompt.mockImplementation(async (cmd: { message?: string }, id: string) => {
    rpcState.prompts.push({ connectionId: id, message: cmd.message ?? "" });
    rpcState.streaming.set(id, true);
    const snap = snapshots.get(id);
    if (snap?.state) snapshots.set(id, { ...snap, state: { ...snap.state, isStreaming: true } });
    emitTo(id, { type: "agent_start" });
    return { disposition: "started" };
  });
  rpcState.answerDialog.mockResolvedValue(undefined);

  rpcState.api.status.mockImplementation(async () => ({
    supported: true,
    dws: { installed: true, path: "dws", managed: false, version: "1.0", error: "" },
    auth: { authenticated: true, ownerProfile: "org:me", message: "", who: "俞波", failed: false },
    login: { state: "idle", message: "" },
    install: { state: "idle", message: "" },
    listener: { state: "online", since: 0, lastEventAt: Date.now(), error: "", retryIn: null, pid: 1 },
    counts: { waiting: 0, working: 0, unbound: 0 },
    config: {
      enabled: true, dwsPath: "", profile: "", mode: "auto", replyStyle: "plain", atSender: true, aiTag: "auto",
      contextMessages: 8, maxMessageAgeSecs: 600, maxRunsPerHour: 50, maxRepliesPerHour: 50, minConfidence: 0.6,
      maxReplyChars: 1200, turnTimeoutSecs: 600, unbound: "inbox", memory: false, bindings: [bindingDev],
    },
  }));
  rpcState.api.inbox.mockImplementation(async () => [...inbox.values()]);
  rpcState.api.inboxClaim.mockImplementation(async (busy: string[], attempted: string[]) => {
    const next = [...inbox.values()]
      .filter((r) => r.status === "queued" && !attempted.includes(r.id) && !busy.includes(r.bindingId))
      .sort((a, b) => a.receivedAt - b.receivedAt)[0];
    if (!next) return null;
    const claimed: DingtalkRecord = { ...next, status: "running", draftRun: `run-${next.id}-${Date.now()}` };
    inbox.set(claimed.id, claimed);
    return claimed;
  });
  rpcState.api.inboxUpdate.mockImplementation(async (id: string, patch: DingtalkRecordPatch) => {
    const cur = inbox.get(id)!;
    const next: DingtalkRecord = { ...cur, ...patch, ...(patch.status && patch.status !== "running" ? { draftRun: "" } : {}) };
    inbox.set(id, next);
    return next;
  });
  rpcState.api.bindingSession.mockResolvedValue(undefined);
  rpcState.api.memoryRecall.mockImplementation(async () => ({
    replies: [], facts: [], thread: [], context: [], personal: [], notes: [], quoted: "",
    work: [{ id: "rec-dev-1", ask: "修复切会话待办已暂停", sender: "俞波", state: "已回复", branch: "fix/todo-active", reply: "MR !750", receivedAt: 100 }],
  }));
  rpcState.api.images.mockResolvedValue({ images: [], notes: [] });
  rpcState.api.files.mockResolvedValue({ files: [], notes: [] });
  rpcState.api.skills.mockResolvedValue([]);
  rpcState.api.taskContext.mockResolvedValue({ quoted: "", thread: [] });
  rpcState.api.taskContinue.mockImplementation(async (id: string, _run: string, taskId: string) => {
    const cur = inbox.get(id)!;
    inbox.set(id, { ...cur, taskOriginId: taskId });
    return { action: "continue", taskId };
  });
  rpcState.api.taskPrepare.mockImplementation(async (id: string) => {
    const rec = inbox.get(id)!;
    const originId = rec.taskOriginId || id;
    const worktreeCwd = `/worktrees/${originId}`;
    const sessionPath = `/sessions/dev-${originId}.jsonl`;
    const updated: DingtalkRecord = {
      ...rec,
      taskSession: { cwd: worktreeCwd, sessionPath },
      taskWorkspaces: [{
        root: rec.cwd,
        baseBranch: "dev",
        worktree: { id: `wt-${originId}`, project: rec.cwd, source: rec.cwd, tree: worktreeCwd, cwd: worktreeCwd, branch: "fix/todo-active", base: "abc123", sessionPath },
      }],
    };
    inbox.set(id, updated);
    return { cwd: worktreeCwd, sessionPath, workspaces: updated.taskWorkspaces };
  });
  rpcState.api.taskFinish.mockImplementation(async (id: string, _run: string, _session: string, reply: string, confidence: number, _basis?: string | null, _notes?: string[], _cand?: unknown, _roots?: string[], opts?: { attachments?: string[] }) => {
    const cur = inbox.get(id)!;
    const next: DingtalkRecord = { ...cur, status: "drafted", orbitOnly: false, needsHuman: false, draft: reply, confidence, draftRun: "", ...(opts?.attachments?.length && { pendingAttachments: opts.attachments }) };
    inbox.set(id, next);
    return next;
  });
  const sentAgentFilesLog: Array<{ id: string; paths: string[] }> = [];
  rpcState.api.sendAgentFiles.mockImplementation(async (id: string, paths: string[]) => {
    const cur = inbox.get(id)!;
    sentAgentFilesLog.push({ id, paths });
    const next: DingtalkRecord = { ...cur, attachments: [...(cur.attachments ?? []), ...paths.map((p) => p.split("/").pop() ?? p)], pendingAttachments: [] };
    inbox.set(id, next);
    return next;
  });
  rpcState.api.sendAck.mockImplementation(async (id: string, text: string) => {
    const cur = inbox.get(id);
    if (!cur || cur.status !== "running" || cur.ackSent) return false;
    inbox.set(id, { ...cur, ackSent: true });
    ackLog.push({ id, text });
    return true;
  });
  rpcState.api.send.mockImplementation(async (id: string, text: string) => {
    const cur = inbox.get(id)!;
    const next: DingtalkRecord = { ...cur, status: "sent", reply: text, sentAt: Date.now() };
    inbox.set(id, next);
    sentLog.push({ id, text });
    return next;
  });
  rpcState.api.markSteered.mockImplementation(async (id: string, _run: string, targetRecordId: string) => {
    const cur = inbox.get(id)!;
    const next: DingtalkRecord = { ...cur, steeredIntoId: targetRecordId };
    inbox.set(id, next);
    return next;
  });
  rpcState.api.midTurnReply.mockImplementation(async (id: string, _targetRecordId: string, text: string) => {
    const cur = inbox.get(id)!;
    const next: DingtalkRecord = { ...cur, status: "sent", reply: text, midTurnReply: true, draftRun: "" };
    inbox.set(id, next);
    sentLog.push({ id, text, midTurn: true });
    return { delivered: "sent", reason: "", record: next };
  });
  rpcState.api.releaseSteered.mockImplementation(async (id: string) => {
    const cur = inbox.get(id)!;
    const next: DingtalkRecord = { ...cur, status: "queued", steeredIntoId: "", draftRun: "" };
    inbox.set(id, next);
    return next;
  });

  // Short adaptive delays for deterministic fast testing.
  dingtalkDraftAdapter.ackDelays = { steerMs: 45, parallelDraftMs: 50, slowDraftMs: 500 };

  rpcState.api.routeIncoming.mockImplementation(async (id: string, _run: string, active: Array<{ recordId: string }>) => {
    const rec = inbox.get(id)!;
    if (rec.text.includes("反思自己") && active.some((a) => a.recordId === "rec-cont-1")) {
      return {
        action: "steer",
        targetRecordId: "rec-cont-1",
        confidence: 0.96,
        reason: "针对正在运行任务的复盘反思要求",
        ack: "收到，你说的这个问题我记下了，马上复盘改进。",
      };
    }
    if (rec.text.includes("录屏进度") && active.some((a) => a.recordId === "rec-cont-1")) {
      return {
        action: "steer",
        targetRecordId: "rec-cont-1",
        confidence: 0.94,
        reason: "追问正在补录视频的任务进度",
        ack: "收到，你问的录屏进度我看到了，手头这步跑完马上跟你说。",
      };
    }
    if (rec.text.includes("误判的新问题") && active.some((a) => a.recordId === "rec-cont-1")) {
      return {
        action: "steer",
        targetRecordId: "rec-cont-1",
        confidence: 0.85,
        reason: "误判为相关",
        ack: "不应发出的误报回执",
      };
    }
    return {
      action: "new_session",
      confidence: 0.91,
      reason: "独立新排查问题",
      ack: "好嘞，Markdown 这块我先帮你看一眼，马上回你。",
    };
  });

  const runtime = new ChannelRuntime(dingtalkDraftAdapter);
  const uninstallBridge = installDingtalkReplyBridge(() => undefined, () => runtime.notify());
  try {
    // 1. Reproduces exact 19:34 screenshot: continue_task opens dev worktree AND immediately sends natural ACK!
    inbox.set("rec-cont-1", makeRecord({
      id: "rec-cont-1", conversationId: "cid-dev", bindingId: "bind-dev", title: "测试2027",
      cwd: "/repo/hbuilderx-ai-chat", sender: "俞波", text: "你为啥不录屏 必须录屏或者截图不然不算交付！", receivedAt: 100,
    }));
    await runtime.pump();
    const draftConn1 = rpcState.prompts.at(-1)!.connectionId;
    rpcState.streaming.set(draftConn1, false);
    emitTo(draftConn1, {
      type: "message_end",
      message: {
        role: "assistant",
        stopReason: "stop",
        content: [{
          type: "text",
          text: "CONFIDENCE: 0.92\nREPLY_ACTION: continue_task\nTASK_ID: W1\nACK: 你说得对，!750 漏了录屏确实不算交付，我已经切回原工作树补录前后对比视频并更新 MR。\n\n去 HBuilderX-Dev 补录切走再切回的对比视频并更新 MR !750 描述。",
        }],
      },
    });
    emitTo(draftConn1, { type: "agent_settled", aborted: false });
    await vi.waitFor(() => expect(ackLog.some((a) => a.id === "rec-cont-1")).toBe(true));
    expect(ackLog.find((a) => a.id === "rec-cont-1")?.text).toContain("已经切回原工作树补录前后对比视频");
    const devConn1 = rpcState.prompts.find((p) => p.connectionId !== draftConn1)!.connectionId;

    // 2. Live steer while devConn1 is busy (> 45ms) → fires adaptive steer ACK so user doesn't wait, THEN mid-turn reply still succeeds!
    inbox.set("rec-steer-busy", makeRecord({
      id: "rec-steer-busy", conversationId: "cid-dev", bindingId: "bind-dev", title: "测试2027",
      cwd: "/repo/hbuilderx-ai-chat", sender: "俞波", text: "录屏进度怎么样了？", receivedAt: 200,
    }));
    await runtime.pump();
    await vi.waitFor(() => expect(ackLog.some((a) => a.id === "rec-steer-busy")).toBe(true));
    expect(ackLog.find((a) => a.id === "rec-steer-busy")?.text).toContain("你问的录屏进度我看到了");
    // Later devConn1 finishes its tool call and calls dingtalk_reply with concrete progress.
    dispatchRemoteEvent(devConn1, {
      type: "extension_ui_request",
      id: "req-busy-midturn",
      method: "input",
      title: "orbit:dingtalk-reply",
      placeholder: JSON.stringify({ recordId: "rec-steer-busy", action: "reply", text: "刚录完切走再切回的视频，正在上传更新 MR !750。", confidence: 0.93 }),
    });
    await vi.waitFor(() => expect(sentLog.some((s) => s.id === "rec-steer-busy" && s.midTurn)).toBe(true));

    // 3. Misrouted steer gets bounced via fast `action: "handoff"` (< 45ms) → ZERO false ack, immediately opens independent session!
    inbox.set("rec-handoff-fast", makeRecord({
      id: "rec-handoff-fast", conversationId: "cid-dev", bindingId: "bind-dev", title: "测试2027",
      cwd: "/repo/hbuilderx-ai-chat", sender: "俞波", text: "误判的新问题：帮我看下打包脚本", receivedAt: 300,
    }));
    await runtime.pump();
    dispatchRemoteEvent(devConn1, {
      type: "extension_ui_request",
      id: "req-fast-handoff-e2e",
      method: "input",
      title: "orbit:dingtalk-reply",
      placeholder: JSON.stringify({ recordId: "rec-handoff-fast", action: "handoff", reason: "打包脚本是独立问题" }),
    });
    // Handoff immediately wakes runtime.notify() and opens a brand-new independent session (without re-routing back into devConn1!).
    await vi.waitFor(() => expect(rpcState.prompts.some((p) => p.message.includes("帮我看下打包脚本"))).toBe(true));
    // Wait past 45ms and confirm the cancelled steer ack NEVER fired!
    await new Promise((r) => setTimeout(r, 70));
    expect(ackLog.some((a) => a.id === "rec-handoff-fast")).toBe(false);

    // 4. Independent parallel new_session takes > 50ms → fires router's contextual new_session ACK!
    // AND if the same sender sends the EXACT same question a second time right away (like the 12:07 double-send),
    // the duplicate is coalesced cleanly as `ignored` with ZERO extra router call, ZERO second ack, and ZERO duplicate reply!
    inbox.set("rec-parallel-slow", makeRecord({
      id: "rec-parallel-slow", conversationId: "cid-dev", bindingId: "bind-dev", title: "测试2027",
      cwd: "/repo/hbuilderx-ai-chat", sender: "俞波", senderId: "u-yubo", text: "分析一下 chat 区域 markdown 是怎么渲染的", receivedAt: 400,
    }));
    await runtime.pump();
    const routerCallsBeforeDup = rpcState.api.routeIncoming.mock.calls.length;
    inbox.set("rec-parallel-dup", makeRecord({
      id: "rec-parallel-dup", conversationId: "cid-dev", bindingId: "bind-dev", title: "测试2027",
      cwd: "/repo/hbuilderx-ai-chat", sender: "俞波", senderId: "u-yubo", text: "分析一下   chat 区域 markdown 是怎么渲染的", receivedAt: 401,
    }));
    await runtime.pump();
    expect(rpcState.api.routeIncoming.mock.calls.length).toBe(routerCallsBeforeDup);
    expect(inbox.get("rec-parallel-dup")?.status).toBe("ignored");
    expect(inbox.get("rec-parallel-dup")?.notes.some((n) => n.includes("已合并由前一条统一回复"))).toBe(true);
    expect(ackLog.some((a) => a.id === "rec-parallel-dup")).toBe(false);

    await vi.waitFor(() => expect(ackLog.some((a) => a.id === "rec-parallel-slow")).toBe(true));
    expect(ackLog.find((a) => a.id === "rec-parallel-slow")?.text).toContain("Markdown 这块我先帮你看一眼");

    // 5. While devConn1 is STILL running, user sends a live reflection critique ("反思自己 吸取这次的教训") →
    //    steers into devConn1, devConn1 calls `dingtalk_reply` with `evolveLesson`, delivering mid-turn reply AND triggering closed-loop Skill Evolution!
    rpcState.api.learnFacts.mockResolvedValue(1);
    rpcState.api.skillReview.mockResolvedValue(true);
    inbox.set("rec-steer-reflect", makeRecord({
      id: "rec-steer-reflect", conversationId: "cid-dev", bindingId: "bind-dev", title: "测试2027",
      cwd: "/repo/hbuilderx-ai-chat", sender: "俞波", senderId: "u-yubo",
      text: "你跑了一整天连问题都没找到 你需要反思自己 吸取这次的教训和汲取经验", receivedAt: 450,
    }));
    await runtime.pump();
    await vi.waitFor(() => expect(rpcState.steers.some((s) => s.message.includes("吸取这次的教训"))).toBe(true));
    dispatchRemoteEvent(devConn1, {
      type: "extension_ui_request",
      id: "req-reflect-midturn",
      method: "input",
      title: "orbit:dingtalk-reply",
      placeholder: JSON.stringify({
        recordId: "rec-steer-reflect",
        action: "reply",
        text: "你说得对，这次没先把长列表空白+滚不动的主症状复现出来就急着改代码，我已经把这个教训记成长期规则，现在先按截图把主症状复现准再动手。",
        confidence: 0.95,
        evolveLesson: "UI/滚动异常开工前必须先在虚拟列表长会话复现用户截图的主症状并分段打点，未复现核心症状前严禁拿局部偏差盲改代码",
      }),
    });
    await vi.waitFor(() => expect(sentLog.some((s) => s.id === "rec-steer-reflect" && s.midTurn)).toBe(true));
    await vi.waitFor(() =>
      expect(rpcState.api.skillReview).toHaveBeenCalledWith(
        "rec-steer-reflect",
        "org:me",
        "UI/滚动异常开工前必须先在虚拟列表长会话复现用户截图的主症状并分段打点，未复现核心症状前严禁拿局部偏差盲改代码",
      ),
    );

    // 6. Complete rec-cont-1 dev session WITH ATTACH video + screenshot → final delivery sends BOTH text AND agent media!
    rpcState.streaming.set(devConn1, false);
    emitTo(devConn1, {
      type: "message_end",
      message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "CONFIDENCE: 0.95\nREPLY_ACTION: answer\nATTACH: /tmp/todo-switch.mp4, /tmp/after.png\n\n切换前后录屏已补齐并更新到 MR !750。" }] },
    });
    emitTo(devConn1, { type: "agent_settled", aborted: false });
    await vi.waitFor(() => expect(sentAgentFilesLog.some((f) => f.id === "rec-cont-1")).toBe(true));
    expect(sentLog.find((s) => s.id === "rec-cont-1")?.text).toContain("MR !750");
    expect(sentAgentFilesLog.find((f) => f.id === "rec-cont-1")?.paths).toEqual(["/tmp/todo-switch.mp4", "/tmp/after.png"]);

    // 7. Standalone draft reflection rule ("以后改界面没录屏不准提 MR") → outputs FACT_LEARN + EVOLVE_LESSON →
    //    auto-sends plain-Chinese reply AND persists BOTH L2 team fact and Evolved Skill!
    inbox.set("rec-draft-evolve", makeRecord({
      id: "rec-draft-evolve", conversationId: "cid-dev", bindingId: "bind-dev", title: "测试2027",
      cwd: "/repo/hbuilderx-ai-chat", sender: "俞波", senderId: "u-yubo",
      text: "记住这条死规矩：以后所有界面和交互修复，没附实机录屏或对比图一律不准提 MR，吸取这次教训", receivedAt: 600,
    }));
    await runtime.pump();
    const evolveDraftPrompt = await vi.waitFor(() => {
      const found = rpcState.prompts.find((p) => p.message.includes("记住这条死规矩"));
      expect(found).toBeDefined();
      return found!;
    });
    rpcState.streaming.set(evolveDraftPrompt.connectionId, false);
    emitTo(evolveDraftPrompt.connectionId, {
      type: "message_end",
      message: {
        role: "assistant",
        stopReason: "stop",
        content: [{
          type: "text",
          text: [
            "CONFIDENCE: 0.96",
            "REPLY_ACTION: answer",
            "FACT_LEARN: convention | 界面修复交付红线 | 凡涉及界面与交互改动，提 MR 前必须附实机录屏或前后对比图",
            "EVOLVE_LESSON: 凡涉及 UI 样式或交互修复，交付提 MR 前必须完成实机录屏或前后对比截图；未完成实机视觉取证前严禁声称交付完成",
            "",
            "记下了，这条我已经沉淀成长期规矩了，以后凡是改界面或交互，一定先把实机录屏或对比图准备好再提 MR。",
          ].join("\n"),
        }],
      },
    });
    emitTo(evolveDraftPrompt.connectionId, { type: "agent_settled", aborted: false });
    await vi.waitFor(() => expect(sentLog.some((s) => s.id === "rec-draft-evolve")).toBe(true));
    expect(rpcState.api.learnFacts).toHaveBeenCalledWith("rec-draft-evolve", [
      "convention | 界面修复交付红线 | 凡涉及界面与交互改动，提 MR 前必须附实机录屏或前后对比图",
    ]);
    expect(rpcState.api.skillReview).toHaveBeenCalledWith(
      "rec-draft-evolve",
      "org:me",
      "凡涉及 UI 样式或交互修复，交付提 MR 前必须完成实机录屏或前后对比截图；未完成实机视觉取证前严禁声称交付完成",
    );
    expect(rpcState.errors).toEqual([]);
  } finally {
    uninstallBridge();
  }
});
