import { dingtalkInbox, dingtalkStatus, dingtalkTaskContext, dingtalkTaskFinish, dingtalkTaskPrepare, dingtalkTaskRetryMr, type DingtalkBinding, type DingtalkConfig, type DingtalkImage, type DingtalkPublicationIntent, type DingtalkRecord } from "../../../lib/dingtalk";
import { normalizeProjectPath, sessionPathKey } from "../../../lib/projects";
import { messagePlainText, type PiMessage, type RpcSessionState } from "../../../lib/protocol";
import { closeWorkspaceConnection, connectionCwd, connectionOwningSession, connectionSnapshot, request, subscribeSessionEvents, subscribeSnapshot } from "../../../lib/rpc";
import { sendPrompt } from "../../../lib/rpc-session";
import { workspaceTabs } from "../../shell/use-workspace-tabs";
import { rememberWorktreeProjects } from "../../../lib/worktree-projects";
import { taskInScope } from "./development";
import { parseDraft } from "./draft";
import { DraftReads } from "./learning";
import { attachTaskRoots, rootsAttached, taskParts, taskRoots, workspaceBelongsTo, workspaceRoots } from "./taskWorkspace";
import { armContext } from "../../channels/channelContext";
import { applySessionProvider } from "../../channels/sessionProvider";
import { markActiveSessionPreparing, markActiveSessionStreaming, releaseUnrepliedSteers } from "./activeSessions";

/**
 * 开发轮不设时限：做多久由会话决定，这里只看它的状态。等 `agent_settled`；Pi 进程退出或连接被关，
 * 这一轮就不会再有 `agent_settled`，按失败收尾。会话本身留着，产物都在里面。
 *
 * 同一台机器同时并行开发的独立 Worktree 上限设为 3 个，既支持领导一次派多件事并行开工，
 * 又避免过多并发开发进程与测试任务打爆本机内存。
 */
const MAX_PARALLEL_DEV_WORKTREES = 3;
let activeDevSlots = 0;
const devWaiters: Array<() => void> = [];

async function withDevSlot<T>(task: () => Promise<T>): Promise<T> {
  while (activeDevSlots >= MAX_PARALLEL_DEV_WORKTREES) {
    await new Promise<void>((resolve) => devWaiters.push(resolve));
  }
  activeDevSlots++;
  try {
    return await task();
  } finally {
    activeDevSlots--;
    const next = devWaiters.shift();
    if (next) next();
  }
}

function hasRunningSubagents(snapshot: ReturnType<typeof connectionSnapshot>): boolean {
  const raw = snapshot?.statuses?.["gui-agents"];
  if (!raw) return false;
  try {
    const parsed = JSON.parse(raw) as { active?: Array<{ status?: string }> };
    return Array.isArray(parsed?.active) && parsed.active.some((node) => node.status === "running" || node.status === "queued");
  } catch {
    return false;
  }
}

const developing = new Map<string, Promise<DingtalkRecord>>();

export function developRequest(record: DingtalkRecord, publication?: DingtalkPublicationIntent, baseBranch?: string): Promise<DingtalkRecord> {
  if (publication) return runDevelopment(record, publication);
  const taskId = record.taskOriginId ?? record.id;
  const last = developing.get(taskId);
  const next = (last ? last.catch(() => undefined) : Promise.resolve()).then(() =>
    withDevSlot(() => runDevelopment(record, undefined, baseBranch))
  );
  developing.set(taskId, next);
  const release = () => { if (developing.get(taskId) === next) developing.delete(taskId); };
  void next.then(release, release);
  return next;
}

async function runDevelopment(record: DingtalkRecord, publication?: DingtalkPublicationIntent, baseBranch?: string): Promise<DingtalkRecord> {
  const run = record.draftRun;
  if (!run || !record.ownerProfile) throw new Error("找不到这次需求所属的账号或处理轮次");
  const extraRoots = taskRoots(record);
  if (publication) return dingtalkTaskRetryMr(record.id, run, extraRoots, publication);
  // 从进入开发准备阶段就持续登记活跃会话，确保建 Worktree / 拉取分支的几秒内路由器也能看见它、无缝衔接 steer。
  const unregisterActive = markActiveSessionPreparing(record, "develop");
  let task: Awaited<ReturnType<typeof dingtalkTaskPrepare>>;
  let context: Awaited<ReturnType<typeof dingtalkTaskContext>>;
  let cwd = "";
  let file = "";
  let roots: string[] = [];
  let fileKey = "";
  let cwdKey = "";
  let existingId = "";
  let id = "";
  let binding!: DingtalkBinding;
  let config!: DingtalkConfig;
  let systemPrompt = "";
  let message = "";
  let images: DingtalkImage[] | undefined;
  let skillPaths: string[] = [];
  let readRoots: string[] | undefined;
  let state!: RpcSessionState;
  const closeIfLeaked = () => {
    if (id && !existingId) void closeWorkspaceConnection(id, "自动开发启动取消").catch(() => undefined);
  };
  const ownsSession = () => normalizeProjectPath(connectionCwd(id) ?? "") === cwdKey && connectionOwningSession(file) === id && sessionPathKey(connectionSnapshot(id)?.state?.sessionFile ?? "") === fileKey;
  const ready = () => ownsSession() && rootsAttached(id, roots);
  const liveBinding = async () => {
    const [rows, status] = await Promise.all([dingtalkInbox(), dingtalkStatus()]);
    const live = rows.find(row => row.id === record.id);
    const b = status.config.bindings.find(item => item.id === record.bindingId);
    if (!ready() || !status.config.enabled || !live || !b || live.status !== "running" || !live.orbitOnly || live.draftRun !== run || sessionPathKey(live.taskSession?.sessionPath ?? "") !== fileKey ||
        live.taskOriginId !== record.taskOriginId || live.ownerProfile !== record.ownerProfile || live.bindingId !== record.bindingId || normalizeProjectPath(live.cwd) !== normalizeProjectPath(record.cwd) || !taskInScope(live, status) ||
        (b.allowedSenders?.length && !b.allowedSenders.includes(live.senderId))) throw new Error("开发会话或群绑定已变更");
    if (!b.allowAutoDevelop) throw new Error("本群需要手动开始开发。请在桌面收件箱打开开发会话。");
    return { binding: b, config: status.config };
  };
  try {
    context = await dingtalkTaskContext(record.id, run);
    // 宿主为每个 Git root 开一份独立工作树，会话在自己的检出里改。续做使用已记录的工作树。
    task = await (baseBranch
      ? dingtalkTaskPrepare(record.id, run, extraRoots, baseBranch)
      : dingtalkTaskPrepare(record.id, run, extraRoots));
    ({ cwd, sessionPath: file } = task);
    if (!workspaceBelongsTo(task.workspaces[0], record.cwd, extraRoots)) throw new Error("开发会话与群绑定的项目不一致");
    roots = workspaceRoots(task.workspaces);
    // 侧栏、标签页和分支标签按原项目归集这个会话。
    rememberWorktreeProjects(task.workspaces.flatMap((workspace) => workspace.worktree ? [{ cwd: workspace.worktree.cwd, project: workspace.root }] : []));
    fileKey = sessionPathKey(file);
    cwdKey = normalizeProjectPath(cwd);
    existingId = connectionOwningSession(file);
    id = existingId || await workspaceTabs.openBackground(cwd, { sessionPath: file, isolateModes: true });
    state = await request<RpcSessionState>({ type: "get_state" }, 15_000, id);
    if (!ownsSession() || sessionPathKey(state.sessionFile ?? "") !== fileKey || state.isStreaming || state.isCompacting || (!record.taskOriginId && state.messageCount !== 0)) {
      throw new Error("这条需求的开发会话已有活动或已切换，请在 Orbit 中查看");
    }
    await attachTaskRoots(id, roots);
    ({ binding, config } = await liveBinding());
    ({ systemPrompt, message, images, skillPaths, readRoots } = await taskParts(record, binding, config, roots, context, task.workspaces));
    const model = await applySessionProvider(id, config.sessionProvider, state.model, Boolean(images?.length), config.sessionModel, config.sessionThinkingLevel);
    if (images?.length && model?.input && !model.input.includes("image")) {
      throw new Error("当前开发模型不支持图片输入");
    }
    // 给自动开发会话装上 worktree 模式：默认启用全部可用工具（无限制），并注入工作树任务上下文提示。
    await request({ type: "prompt", message: `/gui-session-guard ${JSON.stringify({ level: "worktree", root: cwd, roots, ...(readRoots?.length ? { readRoots } : {}) })}` }, 30_000, id);
    const guardRaw = connectionSnapshot(id)?.statuses?.["gui-session-guard"];
    const guardState = guardRaw ? (() => { try { return JSON.parse(guardRaw) as { armed?: boolean; level?: string }; } catch { return null; } })() : null;
    if (guardState?.armed !== true || guardState.level !== "worktree") {
      throw new Error("自动开发工作树安全守卫未就绪，已停止这次开发");
    }
    // 规范进系统提示，用户消息只有需求；装不上就不开工。同时激活 `dingtalk_reply` 供中途实时插话回复。
    if (!(await armContext(id, systemPrompt, { dingtalkReply: true }))) throw new Error("开发回合的规范没有装进系统提示，已停止这次开发");
    // Settings may have changed during skill discovery, repository lookup or session setup.
    await liveBinding();
    if (record.taskOriginId) {
      const current = await request<RpcSessionState>({ type: "get_state" }, 15_000, id);
      if (!ready() || sessionPathKey(current.sessionFile ?? "") !== fileKey || current.isStreaming || current.isCompacting) {
        throw new Error("开发会话正在使用或已切换，请在 Orbit 中查看");
      }
    }
  } catch (setupError) {
    closeIfLeaked();
    await releaseUnrepliedSteers(record.id, "关联开发会话启动未完成，已转独立会话补发答复").catch(() => undefined);
    unregisterActive();
    throw setupError;
  }
  let unsubscribe = () => {};
  let unsubscribeSnapshot = () => {};
  const reads = new Set<string>();
  const devReads = config.memory && config.learnFromDrafts !== false ? new DraftReads(cwd, roots) : undefined;
  const activeBranch = task.workspaces[0]?.worktree?.branch || record.taskBranch || "";
  try {
    const output = await new Promise<string>((resolve, reject) => {
      let last: PiMessage | undefined;
      unsubscribe = subscribeSessionEvents(id, ({ sessionFile, event }) => {
        if (sessionPathKey(sessionFile) !== fileKey) return;
        devReads?.observe(event);
        // 开工前读没读群勾选的技能：看它实际 read 了哪些文件，不看提示词里写了什么。
        if (event.type === "tool_execution_start" && event.toolName === "read" && typeof event.args?.path === "string") reads.add(event.args.path.replace(/^@/, "").replace(/\\/g, "/").replace(/^\.\//, ""));
        if (event.type === "message_end" && event.message?.role === "assistant") last = event.message;
        if (event.type === "agent_settled") {
          if (event.aborted) reject(new Error(last?.errorMessage || "本轮开发未完成，请查看开发会话"));
          else if (last?.stopReason === "stop" && hasRunningSubagents(connectionSnapshot(id))) return;
          else if (last?.stopReason !== "stop") reject(new Error(last?.errorMessage || "本轮开发未完成，请查看开发会话"));
          else resolve(messagePlainText(last));
        }
      });
      const check = () => {
        const snapshot = connectionSnapshot(id);
        if (snapshot && snapshot.connection !== "offline") return;
        reject(new Error(snapshot?.error || "开发会话的 Pi 进程已断开，请打开原会话查看"));
      };
      unsubscribeSnapshot = subscribeSnapshot(id, check);
      check();
      const turnBaseMessageCount = connectionSnapshot(id)?.transcript?.messages?.length ?? 0;
      void sendPrompt({ type: "prompt", message, ...(images?.length && { images }) }, id, false, () => {
        const view = connectionSnapshot(id);
        if (!ready() || view?.state?.isStreaming || view?.state?.isCompacting || view?.transcript?.running) {
          throw new Error("开发会话正在使用或项目目录已变更");
        }
      }).then(result => {
        if (result?.disposition && result.disposition !== "started") reject(new Error("开发会话未开始本轮任务"));
        else markActiveSessionStreaming(record.id, { connectionId: id, sessionPath: file, kind: "develop", branch: activeBranch, taskBrief: record.taskBrief, turnBaseMessageCount });
      }, reject);
    });
    if (!ready()) throw new Error("开发会话或项目目录已变更");
    const result = parseDraft(output.replace(/^([ \t]*REPLY_ACTION[ \t]*[:：][ \t]*)回答[ \t]*$/im, "$1answer"), true);
    const hasBody = Boolean(result.body.trim());
    if (result.action === "owner_review" || !hasBody) {
      throw new Error([result.body, ...result.warnings].filter(Boolean).join("\n") || "请在开发会话中查看处理结果");
    }
    const needsManual = result.action !== "answer" || result.warnings.length > 0 || result.confidence == null;
    const warning = needsManual ? (result.warnings.join("\n") || "开发结果需要你确认后手动发送") : undefined;
    const unread = skillPaths.filter((path) => !reads.has(path));
    const skillNotes = skillPaths.length
      ? [unread.length ? `开发会话没有读取技能：${unread.map((path) => path.split("/").at(-2) ?? path).join("、")}` : `开发会话读取了全部 ${skillPaths.length} 个技能`]
      : [];
    const candidate = devReads?.candidate(result.basis) ?? null;
    const attachments = result.attachments;
    if (needsManual) {
      return await dingtalkTaskFinish(record.id, run, file, result.body, result.confidence, result.basis, skillNotes, candidate, roots, { needsHuman: true, warning, ...(attachments?.length && { attachments }) });
    }
    if (attachments?.length) {
      return await dingtalkTaskFinish(record.id, run, file, result.body, result.confidence, result.basis, skillNotes, candidate, roots, { attachments });
    }
    return candidate
      ? await dingtalkTaskFinish(record.id, run, file, result.body, result.confidence, result.basis, skillNotes, candidate, roots)
      : await dingtalkTaskFinish(record.id, run, file, result.body, result.confidence, result.basis, skillNotes);
  } finally {
    unsubscribe();
    unsubscribeSnapshot();
    await releaseUnrepliedSteers(record.id, "关联开发会话已结束且未发出中途回复，已转独立会话补发答复").catch(() => undefined);
    unregisterActive();
  }
}
