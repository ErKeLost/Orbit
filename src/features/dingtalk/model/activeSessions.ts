import {
  DINGTALK_EVOLUTION_KEY,
  DINGTALK_INBOX_KEY,
  dingtalkMidTurnReply,
  dingtalkReleaseSteered,
  dingtalkSkillReview,
  type DingtalkActiveSessionSummary,
  type DingtalkRecord,
} from "../../../lib/dingtalk";
import { configuredExtraRoots } from "../../../lib/projects";
import { messagePlainText, type DisplayMessage, type UiRequest } from "../../../lib/protocol";
import { answerDialog, connectionSnapshot, queryClient, registerInternalDialogHandler } from "../../../lib/rpc";
import { toast } from "../../../shared/ui/toast";

const DINGTALK_REPLY_DIALOG_TITLE = "orbit:dingtalk-reply";
const STEER_MESSAGE_PREFIX = "【钉钉实时插话（steer）";
const MAX_REJECTED_RECORDS = 200;

type PendingSteerReply = {
  recordId: string;
  bindingId: string;
  conversationId: string;
  groupTitle: string;
  sender: string;
  text: string;
  replied: boolean;
  ackTimer?: ReturnType<typeof setTimeout>;
};

type ActiveDingtalkSession = {
  recordId: string;
  kind: "draft" | "develop";
  phase: "preparing" | "streaming";
  ownerProfile: string;
  bindingId: string;
  conversationId: string;
  groupTitle: string;
  cwd: string;
  connectionId: string;
  sessionPath: string;
  sender: string;
  senderId?: string;
  quotedMessageId?: string;
  ask: string;
  taskBrief?: string;
  branch?: string;
  startedAt: number;
  /** 本轮 prompt 发出前 transcript.messages 的长度，确保实时进度只截取当前轮次，绝不串读长期会话里的上一轮结论。 */
  turnBaseMessageCount?: number;
  pendingReplies: Map<string, PendingSteerReply>;
  readyWaiters: Array<(ready: boolean) => void>;
};

type RecentlySettledDraft = {
  recordId: string;
  ownerProfile: string;
  conversationId: string;
  senderKey: string;
  quotedMessageId: string;
  normalizedText: string;
  settledAt: number;
};

const RECENT_DUPLICATE_SETTLE_MS = 20_000;
const DEV_DUPLICATE_START_WINDOW_MS = 45_000;
const activeSessions = new Map<string, ActiveDingtalkSession>();
const recentlySettledDrafts: RecentlySettledDraft[] = [];
/** 记录曾被某目标会话主动 `handoff` 退回的入站消息，避免重新入队后又被路由回同一个会话死循环。 */
const rejectedSteerTargets = new Map<string, Set<string>>();

function rejectSteerTarget(incomingRecordId: string, targetRecordId: string): void {
  if (!incomingRecordId || !targetRecordId) return;
  let set = rejectedSteerTargets.get(incomingRecordId);
  if (!set) {
    if (rejectedSteerTargets.size >= MAX_REJECTED_RECORDS) {
      const oldest = rejectedSteerTargets.keys().next().value;
      if (oldest) rejectedSteerTargets.delete(oldest);
    }
    set = new Set();
    rejectedSteerTargets.set(incomingRecordId, set);
  }
  set.add(targetRecordId);
}

function isSteerTargetRejected(incomingRecordId: string, targetRecordId: string): boolean {
  return Boolean(incomingRecordId && targetRecordId && rejectedSteerTargets.get(incomingRecordId)?.has(targetRecordId));
}

function clip(text: string, max: number): string {
  const flat = text.trim().replace(/\s+/g, " ");
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function findCurrentTurnStart(messages: readonly DisplayMessage[], turnBaseMessageCount?: number): number {
  if (typeof turnBaseMessageCount === "number" && turnBaseMessageCount >= 0 && turnBaseMessageCount <= messages.length) {
    return turnBaseMessageCount;
  }
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]?.message;
    if (msg?.role !== "user") continue;
    const text = messagePlainText(msg).trim();
    if (!text.startsWith(STEER_MESSAGE_PREFIX)) return i;
  }
  // 没有任何 user 消息时（如单轮合成快照）保留从 0 开始，兼容既有行为。
  return 0;
}

function extractTurnToolNames(turnMessages: readonly DisplayMessage[]): string[] {
  const seen = new Set<string>();
  const names: string[] = [];
  for (const item of turnMessages) {
    const msg = item?.message;
    if (!msg) continue;
    if (msg.role === "assistant" && Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if (part.type === "toolCall" && part.name && !seen.has(part.name)) {
          seen.add(part.name);
          names.push(part.name);
        }
      }
    } else if (msg.role === "toolResult" && msg.toolName && !seen.has(msg.toolName)) {
      seen.add(msg.toolName);
      names.push(msg.toolName);
    }
  }
  return names;
}

/**
 * 从实时内存连接快照里摘出该会话**当前这一轮**的最新状态（当前轮次 assistant 输出 + 正在跑/本轮调用过的工具），
 * 严格按本轮起点隔离，绝不跨轮回退到群长期会话里上一条已结束消息的旧结论，避免误导路由器错配 steer。
 */
export function extractLiveProgress(connectionId: string, turnBaseMessageCount?: number): string {
  const snapshot = connectionSnapshot(connectionId);
  if (!snapshot) return "";
  const parts: string[] = [];
  const transcript = snapshot.transcript;
  if (transcript?.phase && transcript.phase !== "就绪") {
    parts.push(`阶段：${transcript.phase}`);
  }
  const messages = transcript?.messages ?? [];
  const startIdx = findCurrentTurnStart(messages, turnBaseMessageCount);
  const turnMessages = messages.slice(startIdx);
  const allTools = Object.values(transcript?.tools ?? {});
  const runningTools = allTools.filter((t) => t.running).map((t) => t.name);
  if (runningTools.length) {
    parts.push(`正在执行工具：${runningTools.slice(-3).join("、")}`);
  } else {
    const turnTools = extractTurnToolNames(turnMessages);
    if (turnTools.length) {
      parts.push(`本轮调用工具：${turnTools.slice(-3).join("、")}`);
    } else if (turnBaseMessageCount === undefined && !messages.some((item) => item?.message?.role === "user") && allTools.length) {
      parts.push(`最近调用工具：${allTools.slice(-3).map((t) => t.name).join("、")}`);
    }
  }
  for (let i = turnMessages.length - 1; i >= 0; i--) {
    const msg = turnMessages[i]?.message;
    if (msg?.role !== "assistant") continue;
    const text = messagePlainText(msg).trim();
    if (text) {
      parts.push(`最新输出：${clip(text, 340)}`);
      break;
    }
  }
  return parts.join(" | ");
}

function normalizeDuplicateAsk(raw: string): string | null {
  if (!raw || raw.includes("[图片]") || raw.includes("[附件]")) return null;
  const collapsed = raw.trim().replace(/\s+/g, " ");
  return collapsed || null;
}

function senderIdentity(senderId?: string, sender?: string): string {
  return (senderId?.trim() || sender?.trim() || "");
}

function rememberSettledDraft(entry: ActiveDingtalkSession, now = Date.now()): void {
  if (entry.kind !== "draft") return;
  const normalizedText = normalizeDuplicateAsk(entry.ask);
  const senderKey = senderIdentity(entry.senderId, entry.sender);
  if (!normalizedText || !senderKey) return;
  while (recentlySettledDrafts.length > 0 && now - recentlySettledDrafts[0]!.settledAt > RECENT_DUPLICATE_SETTLE_MS) {
    recentlySettledDrafts.shift();
  }
  recentlySettledDrafts.push({
    recordId: entry.recordId,
    ownerProfile: entry.ownerProfile,
    conversationId: entry.conversationId,
    senderKey,
    quotedMessageId: entry.quotedMessageId ?? "",
    normalizedText,
    settledAt: now,
  });
  if (recentlySettledDrafts.length > 40) recentlySettledDrafts.shift();
}

/**
 * 检测同群同一发送人连续发送（或因事件流重连延迟紧挨着送达）的一字不差纯文本消息：
 * - 若相同提问此刻正在起草处理中（或刚在 45s 内转入开发），或刚刚在 20s 内答复完毕，返回原记录 ID 以便直接合并跳过，
 *   避免把重复消息 steer 进自身会话导致发出双回执 + 双份一模一样的回复；
 * - 含 `[图片]` / `[附件]` 的消息、不同发送人、不同引用消息一律不合并。
 */
export function findCoalescedDuplicateTarget(
  record: Pick<DingtalkRecord, "id" | "ownerProfile" | "conversationId" | "sender" | "senderId" | "text" | "quotedMessageId">,
  now = Date.now(),
): { targetRecordId: string; alreadySettled: boolean } | null {
  const normalized = normalizeDuplicateAsk(record.text);
  const senderKey = senderIdentity(record.senderId, record.sender);
  const owner = record.ownerProfile ?? "";
  const quote = record.quotedMessageId ?? "";
  if (!normalized || !senderKey || !record.conversationId) return null;

  for (const session of activeSessions.values()) {
    if (session.recordId === record.id) continue;
    if (owner && session.ownerProfile && session.ownerProfile !== owner) continue;
    if (session.conversationId !== record.conversationId) continue;
    if (senderIdentity(session.senderId, session.sender) !== senderKey) continue;
    if ((session.quotedMessageId ?? "") !== quote) continue;
    if (normalizeDuplicateAsk(session.ask) !== normalized) continue;
    if (session.kind === "develop" && now - session.startedAt > DEV_DUPLICATE_START_WINDOW_MS) continue;
    return { targetRecordId: session.recordId, alreadySettled: false };
  }

  for (let i = recentlySettledDrafts.length - 1; i >= 0; i--) {
    const item = recentlySettledDrafts[i]!;
    if (now - item.settledAt > RECENT_DUPLICATE_SETTLE_MS) continue;
    if (item.recordId === record.id) continue;
    if (owner && item.ownerProfile && item.ownerProfile !== owner) continue;
    if (item.conversationId !== record.conversationId) continue;
    if (item.senderKey !== senderKey || item.quotedMessageId !== quote) continue;
    if (item.normalizedText === normalized) {
      return { targetRecordId: item.recordId, alreadySettled: true };
    }
  }
  return null;
}

function flushReadyWaiters(session: ActiveDingtalkSession, ready: boolean): void {
  if (!session.readyWaiters.length) return;
  const waiters = session.readyWaiters.splice(0, session.readyWaiters.length);
  for (const resolve of waiters) resolve(ready);
}

export function registerActiveDingtalkSession(
  input: Omit<ActiveDingtalkSession, "pendingReplies" | "readyWaiters" | "phase"> & {
    phase?: "preparing" | "streaming";
    pendingReplies?: Map<string, PendingSteerReply>;
  },
): () => void {
  const existing = activeSessions.get(input.recordId);
  const phase = input.phase ?? "streaming";
  const entry: ActiveDingtalkSession = {
    ...input,
    phase,
    pendingReplies: input.pendingReplies ?? existing?.pendingReplies ?? new Map(),
    readyWaiters: existing?.readyWaiters ?? [],
  };
  activeSessions.set(input.recordId, entry);
  if (phase === "streaming") flushReadyWaiters(entry, true);
  return () => {
    if (activeSessions.get(input.recordId) === entry) {
      rememberSettledDraft(entry);
      flushReadyWaiters(entry, false);
      activeSessions.delete(input.recordId);
    }
  };
}

/** 登记或切换会话到 `preparing` 阶段（如起草准备中、或刚从起草转入开发正在拉取分支与建 Worktree），确保路由零盲区。 */
export function markActiveSessionPreparing(
  record: Pick<DingtalkRecord, "id" | "ownerProfile" | "bindingId" | "conversationId" | "title" | "cwd" | "sender" | "senderId" | "quotedMessageId" | "text" | "taskBrief" | "taskBranch" | "taskStartedAt">,
  kind: "draft" | "develop",
): () => void {
  return registerActiveDingtalkSession({
    recordId: record.id,
    kind,
    phase: "preparing",
    ownerProfile: record.ownerProfile ?? "",
    bindingId: record.bindingId,
    conversationId: record.conversationId,
    groupTitle: record.title,
    cwd: record.cwd,
    connectionId: "",
    sessionPath: "",
    sender: record.sender,
    senderId: record.senderId,
    quotedMessageId: record.quotedMessageId,
    ask: record.text,
    taskBrief: record.taskBrief,
    branch: record.taskBranch,
    startedAt: record.taskStartedAt ?? Date.now(),
  });
}

/** 会话准备完毕并开始流式执行时唤醒所有等待 `steer` 的入站消息。 */
export function markActiveSessionStreaming(
  recordId: string,
  patch: { connectionId: string; sessionPath: string; kind?: "draft" | "develop"; branch?: string; taskBrief?: string; turnBaseMessageCount?: number },
): void {
  const entry = activeSessions.get(recordId);
  if (!entry) return;
  entry.connectionId = patch.connectionId;
  entry.sessionPath = patch.sessionPath;
  if (patch.kind) entry.kind = patch.kind;
  if (patch.branch !== undefined) entry.branch = patch.branch;
  if (patch.taskBrief !== undefined) entry.taskBrief = patch.taskBrief;
  if (patch.turnBaseMessageCount !== undefined) entry.turnBaseMessageCount = patch.turnBaseMessageCount;
  entry.phase = "streaming";
  flushReadyWaiters(entry, true);
}

/** 若路由命中一个刚进入准备阶段（正在建 Worktree 或开会话）的目标，等待其进入流式状态后再无缝投递 steer。 */
export function waitForActiveSessionStreaming(recordId: string, timeoutMs = 25_000): Promise<boolean> {
  const entry = activeSessions.get(recordId);
  if (!entry) return Promise.resolve(false);
  if (entry.phase === "streaming" && entry.connectionId) return Promise.resolve(true);
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      resolve(ok);
    };
    const timer = window.setTimeout(() => {
      const idx = entry.readyWaiters.indexOf(finish);
      if (idx >= 0) entry.readyWaiters.splice(idx, 1);
      finish(false);
    }, timeoutMs);
    entry.readyWaiters.push(finish);
  });
}

export function updateActiveDingtalkSession(
  recordId: string,
  patch: Partial<Pick<ActiveDingtalkSession, "connectionId" | "sessionPath" | "kind" | "branch" | "taskBrief">>,
): void {
  const entry = activeSessions.get(recordId);
  if (!entry) return;
  Object.assign(entry, patch);
}

function clearPendingAckTimer(pending: PendingSteerReply | undefined): void {
  if (!pending?.ackTimer) return;
  clearTimeout(pending.ackTimer);
  pending.ackTimer = undefined;
}

function clearSessionAckTimers(session: ActiveDingtalkSession | undefined): void {
  if (!session) return;
  for (const pending of session.pendingReplies.values()) {
    clearPendingAckTimer(pending);
  }
}

export function unregisterActiveDingtalkSession(recordId: string): void {
  const entry = activeSessions.get(recordId);
  if (!entry) return;
  rememberSettledDraft(entry);
  clearSessionAckTimers(entry);
  flushReadyWaiters(entry, false);
  activeSessions.delete(recordId);
}

export function getActiveDingtalkSession(recordId: string): ActiveDingtalkSession | undefined {
  return activeSessions.get(recordId);
}

export function isSessionPathBusy(sessionPath: string): boolean {
  if (!sessionPath) return false;
  const normalized = sessionPath.replace(/\\/g, "/");
  for (const session of activeSessions.values()) {
    if (session.sessionPath && session.sessionPath.replace(/\\/g, "/") === normalized) {
      return true;
    }
  }
  return false;
}

/** 列出当前账号下所有正在运行的钉钉会话（允许跨群），附带实时进度供路由模型与新起草会话参考。 */
export function listActiveDingtalkSessions(
  ownerProfile: string,
  excludeRecordId?: string,
  now = Date.now(),
): DingtalkActiveSessionSummary[] {
  const out: DingtalkActiveSessionSummary[] = [];
  for (const session of activeSessions.values()) {
    if (ownerProfile && session.ownerProfile && session.ownerProfile !== ownerProfile) continue;
    if (excludeRecordId && (session.recordId === excludeRecordId || isSteerTargetRejected(excludeRecordId, session.recordId))) continue;
    const snapshot = session.connectionId ? connectionSnapshot(session.connectionId) : undefined;
    if (session.phase === "streaming" && snapshot && snapshot.connection === "offline") continue;
    const liveProgress = session.phase === "preparing"
      ? (session.kind === "develop" ? "正在拉取分支并准备独立开发工作树…" : "正在准备上下文并启动起草会话…")
      : extractLiveProgress(session.connectionId, session.turnBaseMessageCount);
    out.push({
      recordId: session.recordId,
      kind: session.kind,
      groupTitle: session.groupTitle,
      conversationId: session.conversationId,
      bindingId: session.bindingId,
      cwd: session.cwd,
      sender: session.sender,
      ask: session.ask,
      taskBrief: session.taskBrief ?? "",
      branch: session.branch ?? "",
      liveProgress,
      elapsedSecs: Math.max(0, Math.floor((now - session.startedAt) / 1000)),
    });
  }
  return out;
}

/** 格式化为新开起草/分析会话可读的跨群实时活跃会话上下文。 */
export function formatLiveActiveSessionsForPrompt(ownerProfile: string, excludeRecordId?: string): string {
  const active = listActiveDingtalkSessions(ownerProfile, excludeRecordId);
  if (!active.length) return "";
  const lines = active.map((item, idx) => {
    const hours = Math.floor(item.elapsedSecs / 3600);
    const mins = Math.floor((item.elapsedSecs % 3600) / 60);
    const elapsed = hours >= 1
      ? `已运行 ${hours} 小时${mins > 0 ? ` ${mins} 分钟` : ""}`
      : mins >= 1
        ? `已运行 ${mins} 分钟`
        : `已运行 ${item.elapsedSecs} 秒`;
    const kind = item.kind === "develop" ? "开发中" : "起草分析中";
    const project = item.cwd.replace(/[\\/]+$/, "").split(/[\\/]/).at(-1) || item.cwd;
    const details = [
      item.groupTitle ? `群「${item.groupTitle}」` : "",
      `项目 ${project}`,
      item.branch ? `分支 ${item.branch}` : "",
      elapsed,
      item.liveProgress ? `当前进度：${item.liveProgress}` : "",
    ].filter(Boolean).join(" · ");
    return `[LIVE-${idx + 1}] ${kind}「${clip(item.ask, 140)}」(${clip(item.sender, 40)}) · ${details}`;
  });
  return `【当前正在运行的钉钉会话（跨群实时进展）】\n${lines.join("\n")}`;
}

export function registerPendingSteerReply(targetRecordId: string, pending: Omit<PendingSteerReply, "replied">): boolean {
  const session = activeSessions.get(targetRecordId);
  if (!session) return false;
  session.pendingReplies.set(pending.recordId, { ...pending, replied: false });
  return true;
}

export function removePendingSteerReply(targetRecordId: string, replyRecordId: string): void {
  const session = activeSessions.get(targetRecordId);
  const pending = session?.pendingReplies.get(replyRecordId);
  clearPendingAckTimer(pending);
  session?.pendingReplies.delete(replyRecordId);
}

/**
 * 为已 `steer` 插入运行中会话的消息设置自适应即时回执定时器：
 * - 若目标会话在 `delayMs` 内快速调用 `dingtalk_reply`（回复真实进度）或 `handoff`（主动退回新会话），
 *   定时器立即取消，零重复、零误报；
 * - 若目标会话正忙于长耗时工具调用（单测/编译/录屏等），超过 `delayMs` 后立刻向钉钉群发一条自然受理回执，
 *   避免用户在群里干等，同时不影响目标会话稍后通过 `dingtalk_reply` 发送具体进度。
 */
export function scheduleSteerAck(
  targetRecordId: string,
  replyRecordId: string,
  ackText: string,
  delayMs: number,
  sendAck: (id: string, text: string) => Promise<boolean>,
): void {
  const session = activeSessions.get(targetRecordId);
  const pending = session?.pendingReplies.get(replyRecordId);
  const clean = ackText.trim();
  if (!session || !pending || pending.replied || !clean) return;
  clearPendingAckTimer(pending);
  const fire = () => {
    pending.ackTimer = undefined;
    if (pending.replied || activeSessions.get(targetRecordId) !== session) return;
    void sendAck(replyRecordId, clean).catch((error) => {
      console.warn("dingtalk: steer progress ack skipped", replyRecordId, error);
    });
  };
  if (delayMs <= 0) {
    fire();
    return;
  }
  pending.ackTimer = setTimeout(fire, delayMs);
}

/**
 * 在目标会话结束（`agent_settled` 或异常退出）时检查是否还有被 `steer` 进来却未调 `dingtalk_reply`
 * 中途回复的消息；如果有，自动释放回队列由独立新会话补发回复，确保每条消息必有交代。
 */
export async function releaseUnrepliedSteers(targetRecordId: string, reason: string): Promise<number> {
  const session = activeSessions.get(targetRecordId);
  if (!session || session.pendingReplies.size === 0) return 0;
  clearSessionAckTimers(session);
  const unreplied = [...session.pendingReplies.values()].filter((item) => !item.replied);
  session.pendingReplies.clear();
  if (!unreplied.length) return 0;
  let released = 0;
  for (const item of unreplied) {
    try {
      const result = await dingtalkReleaseSteered(item.recordId, targetRecordId, reason);
      if (result) released += 1;
    } catch (error) {
      console.warn("dingtalk: release unreplied steer failed", item.recordId, error);
    }
  }
  if (released > 0) {
    void queryClient.invalidateQueries({ queryKey: DINGTALK_INBOX_KEY });
  }
  return released;
}

/** 构造 `steer` 注入给正在运行会话的实时插话文案：清晰附带 replyRecordId、来源群、发送人及中途回复/移交指引。 */
export function buildSteerMessage(
  incoming: Pick<DingtalkRecord, "id" | "title" | "conversationId" | "sender" | "text" | "quoted">,
  target: Pick<ActiveDingtalkSession, "groupTitle" | "conversationId"> & Partial<Pick<ActiveDingtalkSession, "kind" | "ask">>,
  routeReason: string,
  attachmentLines: readonly string[] = [],
): string {
  const crossGroup = Boolean(incoming.conversationId && target.conversationId && incoming.conversationId !== target.conversationId);
  const fromGroup = incoming.title || "钉钉群";
  const isDraft = target.kind === "draft";
  const currentTaskHint = target.ask?.trim() ? `（当前主任务：「${clip(target.ask, 90)}」）` : "";
  const handoffGuidance = isDraft
    ? `2. **重要边界（当前为起草分析会话，非开发会话）**：本轮结束后只能对原主消息输出一次结论，**无法顺手替另一件事开第二张开发单**。如果这条插话实际上针对的是**另一件事**（例如引用更早的历史分析要求优化/开单、独立新需求、或与当前正在查的问题无关），**绝不要回复「我接了/查完就开单」**——请立刻调用 \`dingtalk_reply({ recordId: "${incoming.id}", action: "handoff", reason: "简短说明这是另一件事，需独立会话受理" })\` 把它退回 Orbit 立即新开独立会话处理！`
    : `2. **独立任务边界**：如果对方追加/修改的是当前开发任务本身的细节，请直接融入当前代码改动中继续交付；如果对方明确叫停，按要求停下。如果这条插话其实是**另一件不相关的独立需求/需要另开分支和 MR 的新任务**，**绝不要口头承诺「改完这个一起改」或把两件事混在同一个分支里**——请立刻调用 \`dingtalk_reply({ recordId: "${incoming.id}", action: "handoff", reason: "简短说明需独立分支与会话处理" })\` 交回 Orbit 另开独立会话！`;
  return [
    "【钉钉实时插话（steer）· 请先通过 dingtalk_reply 决定中途回复或移交独立会话，再继续当前主任务】",
    `replyRecordId: ${incoming.id}`,
    `来源群：${fromGroup}${crossGroup ? `（跨群消息；本会话主群为「${target.groupTitle || "原群"}」，调用 dingtalk_reply 会精准回复到「${fromGroup}」，不会发错群）` : ""}`,
    `发送人：${incoming.sender}`,
    ...(routeReason ? [`路由关联理由：${routeReason}`] : []),
    ...(incoming.quoted?.trim() ? [`> 引用：${incoming.quoted.trim()}`] : []),
    `消息内容：${incoming.text.trim()}`,
    ...attachmentLines,
    "",
    `处理要求${currentTaskHint}：`,
    `1. 若这条插话确实针对当前正在进行的同一件事（追问进度、补充细节、要求发截图/录屏、纠正方向、批评失误要求反思、或叫停当前任务），请立刻调用 \`dingtalk_reply({ recordId: "${incoming.id}", action: "reply", text: "...", confidence: 0.9 })\` 发一条简短、真实的中途回复（用真人同事日常聊天的大白话回答，照顾不懂技术的群友，不要提「会话 / 工作树 / steer / 钩子」等内部词；如需顺便发本机截图、录屏 mp4 或文件，可传 \`files: ["路径"]\`；**若对方是在批评失误、要求反思复盘、吸取教训或定下长期规矩，必须同时传入 \`evolveLesson: "失误根因 + 未来所有新会话通用的硬性规避步骤与止损线"\`，触发 Orbit 自进化引擎升级长期 Skill，让未来所有新会话永久规避同类问题**），然后把变化融入当前工作。`,
    handoffGuidance,
    "3. **不要因为处理这条插话而提前终止你原本的主任务**——调完 `dingtalk_reply` 之后立刻继续把主任务做完并照常交付最终结果。",
  ].join("\n");
}

function findAuthorizedTarget(connectionId: string, replyRecordId: string): { session: ActiveDingtalkSession; pending: PendingSteerReply } | null {
  for (const session of activeSessions.values()) {
    if (session.connectionId !== connectionId) continue;
    const pending = session.pendingReplies.get(replyRecordId);
    if (pending) return { session, pending };
  }
  return null;
}

/**
 * 挂载 Orbit 内部的 `orbit:dingtalk-reply` 回执桥接器：
 * 接住运行中 Pi 会话调 `dingtalk_reply` 发出的内部 UI 请求，核验白名单并执行：
 * - `action: "reply"`：走 Rust 安全发送/落草稿，返回真实投递回执；
 * - `action: "handoff"`：将误入或独立的新事项退回队列（并排除当前会话防死循环），立即触发新会话受理。
 * 整个过程不会在聊天窗里弹窗。
 */
export function installDingtalkReplyBridge(openPanel: () => void, onHandoff?: () => void): () => void {
  return registerInternalDialogHandler((connectionId: string, req: UiRequest) => {
    if (req.method !== "input" || req.title !== DINGTALK_REPLY_DIALOG_TITLE) return false;
    void (async () => {
      const answer = async (payload: Record<string, unknown>) => {
        await answerDialog(req, { value: JSON.stringify(payload) }, connectionId).catch(() => undefined);
      };
      try {
        const raw = typeof req.placeholder === "string" ? req.placeholder : "";
        const parsed = JSON.parse(raw) as { recordId?: unknown; action?: unknown; text?: unknown; reason?: unknown; confidence?: unknown; files?: unknown; evolveLesson?: unknown };
        const recordId = typeof parsed.recordId === "string" ? parsed.recordId.trim() : "";
        const action = typeof parsed.action === "string" && parsed.action.trim().toLowerCase() === "handoff" ? "handoff" : "reply";
        const text = typeof parsed.text === "string" ? parsed.text.trim() : "";
        const reason = typeof parsed.reason === "string" ? parsed.reason.trim() : "";
        const evolveLesson = typeof parsed.evolveLesson === "string" ? parsed.evolveLesson.trim() : "";
        const files = Array.isArray(parsed.files)
          ? parsed.files.filter((item): item is string => typeof item === "string" && item.trim().length > 0).map((item) => item.trim()).slice(0, 5)
          : [];
        const confidence = typeof parsed.confidence === "number" && Number.isFinite(parsed.confidence) ? parsed.confidence : undefined;
        if (!recordId || (action === "reply" && !text)) {
          await answer({ ok: false, error: "缺少 recordId 或回复正文" });
          return;
        }
        const match = findAuthorizedTarget(connectionId, recordId);
        if (!match) {
          await answer({ ok: false, error: "当前会话未获授权回复该钉钉消息 ID" });
          return;
        }
        if (action === "handoff") {
          if (match.pending.replied) {
            await answer({ ok: true, handedOff: true, group: match.pending.groupTitle, reason: "该消息已处理" });
            return;
          }
          clearPendingAckTimer(match.pending);
          const why = reason || text || "当前会话判断为独立事项，已交由新会话处理";
          rejectSteerTarget(recordId, match.session.recordId);
          match.pending.replied = true;
          match.session.pendingReplies.delete(recordId);
          await dingtalkReleaseSteered(recordId, match.session.recordId, `运行中会话主动移交独立会话：${why}`);
          void queryClient.invalidateQueries({ queryKey: DINGTALK_INBOX_KEY });
          onHandoff?.();
          toast.info(`已转独立会话处理 · ${match.pending.groupTitle || "钉钉群"}`, {
            description: clip(why, 80),
            action: { label: "查看", onClick: openPanel },
          });
          await answer({ ok: true, handedOff: true, group: match.pending.groupTitle, reason: why });
          return;
        }
        if (match.pending.replied) {
          await answer({ ok: true, delivered: "sent", group: match.pending.groupTitle, reason: "该消息已完成中途回复" });
          return;
        }
        clearPendingAckTimer(match.pending);
        const roots = files.length ? configuredExtraRoots(match.session.cwd) : undefined;
        const outcome = files.length
          ? await dingtalkMidTurnReply(recordId, match.session.recordId, text, confidence, files, roots)
          : await dingtalkMidTurnReply(recordId, match.session.recordId, text, confidence);
        match.pending.replied = true;
        void queryClient.invalidateQueries({ queryKey: DINGTALK_INBOX_KEY });
        const where = match.pending.groupTitle || "钉钉群";
        if (outcome.delivered === "sent") {
          toast.success(
            outcome.sentFiles ? `已中途回复 ${where}（附 ${outcome.sentFiles} 份媒体/文件）` : `已中途回复 ${where}`,
            {
              description: clip(text, 80),
              action: { label: "查看", onClick: openPanel },
            },
          );
        } else {
          toast.info(`中途回复草稿就绪：${where}`, {
            description: outcome.reason || clip(text, 80),
            action: { label: "去确认", onClick: openPanel },
          });
        }
        await answer({
          ok: true,
          delivered: outcome.delivered,
          evolved: Boolean(evolveLesson),
          sentFiles: outcome.sentFiles ?? 0,
          group: where,
          reason: outcome.reason,
        });
        if (evolveLesson) {
          const ownerProfile = match.session.ownerProfile || undefined;
          void dingtalkSkillReview(recordId, ownerProfile, evolveLesson)
            .then((evolved) => {
              if (!evolved) return;
              void queryClient.invalidateQueries({ queryKey: DINGTALK_EVOLUTION_KEY });
              void queryClient.invalidateQueries({ queryKey: DINGTALK_INBOX_KEY });
              toast.success(`已吸取教训升级长期 Skill · ${where}`, {
                description: clip(evolveLesson, 80),
                action: { label: "查看", onClick: openPanel },
              });
            })
            .catch((err) => console.warn("dingtalk: reflection skill evolution skipped", err));
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        await answer({ ok: false, error: message });
      }
    })();
    return true;
  });
}

/** 仅供单测清理状态。 */
export function resetActiveDingtalkSessions(): void {
  for (const session of activeSessions.values()) {
    clearSessionAckTimers(session);
  }
  activeSessions.clear();
  rejectedSteerTargets.clear();
  recentlySettledDrafts.length = 0;
}
