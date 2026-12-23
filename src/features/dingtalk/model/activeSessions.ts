import {
  DINGTALK_INBOX_KEY,
  dingtalkMidTurnReply,
  dingtalkReleaseSteered,
  type DingtalkActiveSessionSummary,
  type DingtalkRecord,
} from "../../../lib/dingtalk";
import { messagePlainText, type UiRequest } from "../../../lib/protocol";
import { answerDialog, connectionSnapshot, queryClient, registerInternalDialogHandler } from "../../../lib/rpc";
import { toast } from "../../../shared/ui/toast";

const DINGTALK_REPLY_DIALOG_TITLE = "orbit:dingtalk-reply";

type PendingSteerReply = {
  recordId: string;
  bindingId: string;
  conversationId: string;
  groupTitle: string;
  sender: string;
  text: string;
  replied: boolean;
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
  ask: string;
  taskBrief?: string;
  branch?: string;
  startedAt: number;
  pendingReplies: Map<string, PendingSteerReply>;
  readyWaiters: Array<(ready: boolean) => void>;
};

const activeSessions = new Map<string, ActiveDingtalkSession>();

function clip(text: string, max: number): string {
  const flat = text.trim().replace(/\s+/g, " ");
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/**
 * 从实时内存连接快照里摘出该会话此刻的最新状态（最近 assistant 输出 + 正在跑/刚跑完的工具），
 * 比读磁盘 JSONL 更快、更准确，不会漏掉流式进行中的步骤。
 */
export function extractLiveProgress(connectionId: string): string {
  const snapshot = connectionSnapshot(connectionId);
  if (!snapshot) return "";
  const parts: string[] = [];
  const transcript = snapshot.transcript;
  if (transcript?.phase && transcript.phase !== "就绪") {
    parts.push(`阶段：${transcript.phase}`);
  }
  const tools = Object.values(transcript?.tools ?? {});
  const runningTools = tools.filter((t) => t.running).map((t) => t.name);
  if (runningTools.length) {
    parts.push(`正在执行工具：${runningTools.slice(-3).join("、")}`);
  } else if (tools.length) {
    parts.push(`最近调用工具：${tools.slice(-3).map((t) => t.name).join("、")}`);
  }
  const messages = transcript?.messages ?? [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]?.message;
    if (msg?.role !== "assistant") continue;
    const text = messagePlainText(msg).trim();
    if (text) {
      parts.push(`最新输出：${clip(text, 340)}`);
      break;
    }
  }
  return parts.join(" | ");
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
      flushReadyWaiters(entry, false);
      activeSessions.delete(input.recordId);
    }
  };
}

/** 登记或切换会话到 `preparing` 阶段（如起草准备中、或刚从起草转入开发正在拉取分支与建 Worktree），确保路由零盲区。 */
export function markActiveSessionPreparing(
  record: Pick<DingtalkRecord, "id" | "ownerProfile" | "bindingId" | "conversationId" | "title" | "cwd" | "sender" | "text" | "taskBrief" | "taskBranch" | "taskStartedAt">,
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
    ask: record.text,
    taskBrief: record.taskBrief,
    branch: record.taskBranch,
    startedAt: record.taskStartedAt ?? Date.now(),
  });
}

/** 会话准备完毕并开始流式执行时唤醒所有等待 `steer` 的入站消息。 */
export function markActiveSessionStreaming(
  recordId: string,
  patch: { connectionId: string; sessionPath: string; kind?: "draft" | "develop"; branch?: string; taskBrief?: string },
): void {
  const entry = activeSessions.get(recordId);
  if (!entry) return;
  entry.connectionId = patch.connectionId;
  entry.sessionPath = patch.sessionPath;
  if (patch.kind) entry.kind = patch.kind;
  if (patch.branch !== undefined) entry.branch = patch.branch;
  if (patch.taskBrief !== undefined) entry.taskBrief = patch.taskBrief;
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

export function unregisterActiveDingtalkSession(recordId: string): void {
  const entry = activeSessions.get(recordId);
  if (!entry) return;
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
    if (excludeRecordId && session.recordId === excludeRecordId) continue;
    const snapshot = session.connectionId ? connectionSnapshot(session.connectionId) : undefined;
    if (session.phase === "streaming" && snapshot && snapshot.connection === "offline") continue;
    const liveProgress = session.phase === "preparing"
      ? (session.kind === "develop" ? "正在拉取分支并准备独立开发工作树…" : "正在准备上下文并启动起草会话…")
      : extractLiveProgress(session.connectionId);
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
    const mins = Math.floor(item.elapsedSecs / 60);
    const elapsed = mins >= 1 ? `已运行 ${mins} 分钟` : `已运行 ${item.elapsedSecs} 秒`;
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
  activeSessions.get(targetRecordId)?.pendingReplies.delete(replyRecordId);
}

/**
 * 在目标会话结束（`agent_settled` 或异常退出）时检查是否还有被 `steer` 进来却未调 `dingtalk_reply`
 * 中途回复的消息；如果有，自动释放回队列由独立新会话补发回复，确保每条消息必有交代。
 */
export async function releaseUnrepliedSteers(targetRecordId: string, reason: string): Promise<number> {
  const session = activeSessions.get(targetRecordId);
  if (!session || session.pendingReplies.size === 0) return 0;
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

/** 构造 `steer` 注入给正在运行会话的实时插话文案：清晰附带 replyRecordId、来源群、发送人及中途回复指引。 */
export function buildSteerMessage(
  incoming: Pick<DingtalkRecord, "id" | "title" | "conversationId" | "sender" | "text" | "quoted">,
  target: Pick<ActiveDingtalkSession, "groupTitle" | "conversationId">,
  routeReason: string,
  attachmentLines: readonly string[] = [],
): string {
  const crossGroup = Boolean(incoming.conversationId && target.conversationId && incoming.conversationId !== target.conversationId);
  const fromGroup = incoming.title || "钉钉群";
  return [
    "【钉钉实时插话（steer）· 请先调用 dingtalk_reply 中途回复对方，再继续当前主任务】",
    `replyRecordId: ${incoming.id}`,
    `来源群：${fromGroup}${crossGroup ? `（跨群消息；本会话主群为「${target.groupTitle || "原群"}」，调用 dingtalk_reply 会精准回复到「${fromGroup}」，不会发错群）` : ""}`,
    `发送人：${incoming.sender}`,
    ...(routeReason ? [`路由关联理由：${routeReason}`] : []),
    ...(incoming.quoted?.trim() ? [`> 引用：${incoming.quoted.trim()}`] : []),
    `消息内容：${incoming.text.trim()}`,
    ...attachmentLines,
    "",
    "处理要求：",
    `1. 请立刻结合你当前真实进度或调整计划，调用 \`dingtalk_reply({ recordId: "${incoming.id}", text: "...", confidence: 0.9 })\` 给对方发一条简短、真实的中途回复（例如汇报你现在改到哪个文件/跑完什么测试、确认收到补充并马上按新要求调整、或说明情况）。`,
    "2. 如果对方追加/修改了需求或给出了新方向，请把这些变化直接融入当前正在执行的工作中；如果对方明确叫停，再按要求停下。",
    "3. **不要因为回复这条插话而提前终止你原本的主任务**——调完 `dingtalk_reply` 之后立刻继续把主任务做完并照常交付最终结果。",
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
 * 接住运行中 Pi 会话调 `dingtalk_reply` 发出的内部 UI 请求，核验白名单并调用 Rust 安全发送/落草稿，
 * 然后把真实回执返回给工具，整个过程不会在聊天窗里弹窗。
 */
export function installDingtalkReplyBridge(openPanel: () => void): () => void {
  return registerInternalDialogHandler((connectionId: string, req: UiRequest) => {
    if (req.method !== "input" || req.title !== DINGTALK_REPLY_DIALOG_TITLE) return false;
    void (async () => {
      const answer = async (payload: Record<string, unknown>) => {
        await answerDialog(req, { value: JSON.stringify(payload) }, connectionId).catch(() => undefined);
      };
      try {
        const raw = typeof req.placeholder === "string" ? req.placeholder : "";
        const parsed = JSON.parse(raw) as { recordId?: unknown; text?: unknown; confidence?: unknown };
        const recordId = typeof parsed.recordId === "string" ? parsed.recordId.trim() : "";
        const text = typeof parsed.text === "string" ? parsed.text.trim() : "";
        const confidence = typeof parsed.confidence === "number" && Number.isFinite(parsed.confidence) ? parsed.confidence : undefined;
        if (!recordId || !text) {
          await answer({ ok: false, error: "缺少 recordId 或回复正文" });
          return;
        }
        const match = findAuthorizedTarget(connectionId, recordId);
        if (!match) {
          await answer({ ok: false, error: "当前会话未获授权回复该钉钉消息 ID" });
          return;
        }
        if (match.pending.replied) {
          await answer({ ok: true, delivered: "sent", group: match.pending.groupTitle, reason: "该消息已完成中途回复" });
          return;
        }
        const outcome = await dingtalkMidTurnReply(recordId, match.session.recordId, text, confidence);
        match.pending.replied = true;
        void queryClient.invalidateQueries({ queryKey: DINGTALK_INBOX_KEY });
        const where = match.pending.groupTitle || "钉钉群";
        if (outcome.delivered === "sent") {
          toast.success(`已中途回复 ${where}`, {
            description: clip(text, 80),
            action: { label: "查看", onClick: openPanel },
          });
        } else {
          toast.info(`中途回复草稿就绪：${where}`, {
            description: outcome.reason || clip(text, 80),
            action: { label: "去确认", onClick: openPanel },
          });
        }
        await answer({
          ok: true,
          delivered: outcome.delivered,
          group: where,
          reason: outcome.reason,
        });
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
  activeSessions.clear();
}
