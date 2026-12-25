/**
 * 频道的网页端那一半：Rust 收下一条来话（钉钉的 @、抖音的评论）后，在**它绑定的项目**里开一个
 * 后台 Pi 会话让 agent 起草回复，等这一轮结束把草稿写回收件箱；模式是 auto 且把握够就直接发，
 * 否则提醒你去确认。
 *
 * 每个频道一个 [`ChannelRuntime`]，由一个[`ChannelAdapter`] 描述差异：怎么收件箱、怎么发、
 * 起草前取什么上下文、提示词怎么写、在哪个目录开 会话。和会话、通知、解析有关的都是共用的。
 */

import { useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { useWorkspace } from "../../lib/store";
import { answerDialog, closeWorkspaceConnection, connectionOwningSession, connectionSnapshot, report, request, setSessionRoots, subscribeSessionEvents, subscribeSnapshot } from "../../lib/rpc";
import { sendPrompt } from "../../lib/rpc-session";
import { messagePlainText, type Event, type PiMessage, type RpcSessionState } from "../../lib/protocol";
import { configuredExtraRoots, sessionPathKey } from "../../lib/projects";
import type { DingtalkImage, DingtalkPublicationIntent, DingtalkRecord, DingtalkRecordPatch, DingtalkSubTaskSpec, DingtalkTaskRoute, DingtalkWorkItem, DingtalkWorkflowPlan } from "../../lib/dingtalk";
import { workspaceTabs } from "../shell/use-workspace-tabs";
import { toast } from "../../shared/ui/toast";
import { defaultDevAck, parseDraft, draftSummary } from "../dingtalk/model/draft";
import { armContext } from "./channelContext";
import { widenConfiguredTools } from "./channelTools";
import { applySessionProvider } from "./sessionProvider";

/** 同时最多起草/并发推进几条（每个频道）：支持多群/同群不相关消息并行起草，与独立 Worktree 开发并发上限解耦。 */
const MAX_IN_FLIGHT = 6;
/** 兜底轮询：事件丢了（窗口刚起来、监听重连）也不能让排队的消息一直等。 */
const SWEEP_MS = 30_000;

type DraftTarget = {
  cwd: string;
  /** 群的长期会话：每条 @ 都接着它起草，数字员工因此记得之前群里让它做过什么。空 = 新会话。 */
  sessionPath: string;
  provider?: string;
  modelId?: string;
  thinkingLevel?: string;
  readonly: boolean;
  singleTurnGuard?: boolean;
  /** 仅允许只读访问的额外目录（例如本条来话下载到本机的钉钉附件目录）。 */
  readRoots?: string[];
  bindingId: string;
};

export type DraftCapture = {
  observe: (event: Event) => void;
  complete: (id: string, patch: DingtalkRecordPatch, basis: string | null) => Promise<DingtalkRecord>;
};

export type ChannelAdapter = {
  source: "dingtalk" | "douyin";
  statusKey: readonly string[];
  inboxKey: readonly string[];
  inbox: () => Promise<DingtalkRecord[]>;
  claimNext?: (busy: string[], attempted: string[]) => Promise<DingtalkRecord | null>;
  update: (id: string, patch: DingtalkRecordPatch) => Promise<DingtalkRecord>;
  send: (id: string, text: string, auto: boolean) => Promise<DingtalkRecord>;
  /** 发送一条非终态的即时受理/进度回执（不改 status，每条记录至多发一次；不满足自动发送条件时 Rust 静默跳过）。 */
  sendAck?: (id: string, text: string) => Promise<boolean>;
  /** 自适应回执等待窗口覆盖（仅单测/调优用；默认 steer 6s、并行起草 18s、长耗时起草 25s）。 */
  ackDelays?: { steerMs?: number; parallelDraftMs?: number; slowDraftMs?: number };
  /** 正文之外补发附件（一份附件一条文件消息）；频道不支持就不给。 */
  sendFiles?: (id: string, paths: string[]) => Promise<DingtalkRecord>;
  /** Agent 自动交付随正文发出的媒体/文件（经 Rust 路径安全白名单与自动模式校验）。 */
  sendAgentFiles?: (id: string, paths: string[], roots?: string[]) => Promise<DingtalkRecord>;
  /** 记下某个绑定的专属会话文件。 */
  bindingSession: (bindingId: string, sessionPath: string) => Promise<unknown>;
  /** 允许同一群绑定并发认领消息，由独立路由模型决定 steer 插入进行中会话还是开新会话起草，不再因同群串行锁卡在排队中。 */
  allowConcurrentSameBinding?: boolean;
  /** 实时跨群路由：若当前存在正在运行的会话，调路由模型判断是否 steer 插入目标会话或开新会话。 */
  routeIncoming?: (record: DingtalkRecord) => Promise<{ action: "steered"; targetRecordId: string; reason: string; ack?: string } | { action: "new_session"; reason?: string; ack?: string }>;
  /** 登记一个正在准备/运行中的起草会话，返回取消登记回调。 */
  onDraftPreparing?: (record: DingtalkRecord) => () => void;
  /** 起草会话正式开始流式执行时上报连接、会话路径与本轮起始消息下标（防跨轮串读旧历史）。 */
  onDraftStarted?: (info: { record: DingtalkRecord; connectionId: string; sessionPath: string; turnBaseMessageCount: number }) => () => void;
  /** 起草转入开发时无缝切换活跃会话状态为开发准备中，避免 git fetch / 建工作树窗口出现路由盲区。 */
  onDraftHandingOffToDev?: (record: DingtalkRecord) => void;
  /** 开发交接在进入 adapter.develop 之前被挂起（如基线分支待确认）或出错时清理准备态登记。 */
  onDevAborted?: (recordId: string) => Promise<void>;
  /** 起草会话文件落盘或变化时更新登记路径。 */
  onDraftSessionPath?: (recordId: string, sessionPath: string) => void;
  /** 起草会话收尾/退出时释放任何未完成中途回复的被引导消息。 */
  onDraftSettled?: (recordId: string) => Promise<void>;
  /** 起草前的准备：取上下文和配置，定在哪个目录开 会话、规范（系统提示）和这一条的数据（用户消息）各是什么。`timeoutSecs` 只对抖音有意义。 */
  routeTask?: (record: DingtalkRecord) => Promise<DingtalkTaskRoute>;
  prepare: (record: DingtalkRecord, route?: DingtalkTaskRoute) => Promise<{ target: DraftTarget; systemPrompt?: string; prompt: string; images?: DingtalkImage[]; notes?: string[]; timeoutSecs?: number; capture?: DraftCapture; allowIgnore?: boolean; allowGroupClarify?: boolean; work?: DingtalkWorkItem[] }>;
  /** 能不能自动发；null = 能，否则是原因（真正的闸在 Rust）。 */
  autoSendBlocker: (record: DingtalkRecord) => Promise<string | null>;
  /** 一条回复发出去之后的事（比如让 agent 整理这个群的记忆）；`run` 开一个只读的一次性会话。 */
  afterSend?: (record: DingtalkRecord, run: IsolatedRunner) => Promise<void>;
  /** 在这条需求自己的开发会话里把活干完（开分支、改代码、提 MR）。不看时间，只看会话状态。 */
  develop?: (record: DingtalkRecord, publication?: DingtalkPublicationIntent, baseBranch?: string) => Promise<DingtalkRecord>;
  /** 起草规划层直接把无引用补充消息挂接到已有开发任务分支（不强依赖 Jev）。 */
  continueTask?: (record: DingtalkRecord, taskId: string) => Promise<DingtalkTaskRoute>;
  /** 一拆多派单：将单条消息拆成多个带独立 Worktree / 堆叠依赖的子任务记录。 */
  dispatchMulti?: (record: DingtalkRecord, tasks: DingtalkSubTaskSpec[], summary: string, confidence: number) => Promise<DingtalkRecord[]>;
  /** 将起草会话提取的 `FACT_LEARN:` 动态事实写入 L2 账本。 */
  learnFacts?: (record: DingtalkRecord, lines: string[]) => Promise<unknown>;
  /** 将复盘反思回合提炼的 `EVOLVE_LESSON:` 交给自进化引擎融合升级长期 Skill，让未来所有新会话规避同类问题。 */
  evolveLesson?: (record: DingtalkRecord, lesson: string) => Promise<unknown>;
  dispatch?: (record: DingtalkRecord, plan: DingtalkWorkflowPlan) => Promise<DingtalkRecord>;
  /** 流程任务：岗位这一轮结束后把结果交回 Rust 推进阶段（不走起草的输出契约）。 */
  settle?: (record: DingtalkRecord, assistant: PiMessage | undefined) => Promise<DingtalkRecord>;
  openPanel: () => void;
  /** 通知文案里的「哪里」：群名 / 作品名。 */
  placeOf: (record: DingtalkRecord) => string;
};

/**
 * 一条回复真正发出去：正文在前，附件跟在后面。
 *
 * 钉钉的文件消息和正文互斥（一份附件一条消息，@ 挂不上去），所以顺序不能反——
 * 先发附件，群里就先飘出一个没人解释的文件；正文发失败了也不能接着发附件。
 * 没有正文时（只想把文件交出去）就直接发附件。
 */
export async function deliverReply(
  adapter: Pick<ChannelAdapter, "send" | "sendFiles">,
  id: string,
  text: string,
  files: readonly string[] = [],
): Promise<{ sentText: boolean; sentFiles: number }> {
  const body = text.trim();
  let sentFiles = 0;
  if (body) await adapter.send(id, body, false);
  if (adapter.sendFiles && files.length) {
    await adapter.sendFiles(id, [...files]);
    sentFiles = files.length;
  }
  return { sentText: Boolean(body), sentFiles };
}

type InFlight = { record: DingtalkRecord; connectionId: string; timeoutSecs: number; stop: () => void; releaseBusy: () => void; unregisterActive?: () => void; handedOffToDev?: boolean; capture?: DraftCapture; allowIgnore?: boolean; allowGroupClarify?: boolean; route?: DingtalkTaskRoute; work?: DingtalkWorkItem[] };

/** Pi 进程退出或连接被关后快照就没了；只要快照还在且在线，这一轮就还可能收尾。 */
function gone(snapshot: ReturnType<typeof connectionSnapshot>): string | null {
  if (snapshot && snapshot.connection !== "offline") return null;
  return snapshot?.error || "Pi 进程已退出，这一轮没有起草";
}

/**
 * 群绑定的项目在 Orbit 注册表里的附加 root——这是项目配置，不写进提示词：走
 * `gui-workspace-set`（和普通会话一样）交给 agent，只读围栏也按它放开。
 */
export const extraRootsOf = configuredExtraRoots;

/** 上只读 guard：工具收成 read/grep/find/ls/git_archaeology（钉钉会话同时放行受控中途回复 dingtalk_reply），路径圈在项目（含附加 root 与入站附件只读目录）里。返回它有没有真的生效。 */
async function armGuard(connectionId: string, cwd: string, roots: string[], once = false, readRoots: string[] = [], allowDingtalkReply = false): Promise<boolean> {
  try {
    await request({ type: "prompt", message: `/gui-session-guard ${JSON.stringify({ level: "readonly", root: cwd, roots, ...(readRoots.length > 0 && { readRoots }), ...(once && { once: true }), ...(allowDingtalkReply && { allowDingtalkReply: true }) })}` }, 30_000, connectionId);
    const status = connectionSnapshot(connectionId)?.statuses?.["gui-session-guard"];
    const guard = status ? JSON.parse(status) : null;
    return guard?.armed === true && guard.level === "readonly" && (!once || guard.once === true);
  } catch (error) {
    console.warn("channel: session guard not armed", error);
    return false;
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function failedTurn(source: ChannelAdapter["source"], error: string): DingtalkRecordPatch {
  return source === "dingtalk" ? { status: "needs_you", needsHuman: true, orbitOnly: true, draft: "", error } : { status: "failed", error };
}

function workerPatch(record: DingtalkRecord, patch: DingtalkRecordPatch): DingtalkRecordPatch {
  return record.draftRun ? { ...patch, expectedDraftRun: record.draftRun } : patch;
}

/** 等会话空闲：群的长期会话可能正被使用者手动聊着，或者上一轮还在收尾。 */
async function waitIdle(connectionId: string, timeoutMs = 180_000): Promise<RpcSessionState> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const state = await request<RpcSessionState>({ type: "get_state" }, 30_000, connectionId).catch(() => null);
    if (state && !state.isStreaming && !state.isCompacting) return state;
    if (Date.now() > deadline) throw new Error("群的会话一直在忙，这轮没有起草");
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }
}

export class ChannelRuntime {
  private readonly adapter: ChannelAdapter;
  private readonly inFlight = new Map<string, InFlight>();
  /** 正在起草的群（按绑定）：未开启同群并发路由的频道（如抖音）仍按绑定串行进同一会话。 */
  private readonly busy = new Set<string>();
  /** 正在执行路由判断或异步启动起草的数量，不阻塞 pump 认领后续消息。 */
  private routing = 0;
  private finishing = 0;
  private pumping = false;
  /** `pump()` 正在跑时如果又收到新消息/状态变化通知，记录一次补扫，本轮结束立刻重跑不等 30s 轮询。 */
  private repump = false;

  constructor(adapter: ChannelAdapter) {
    this.adapter = adapter;
  }

  private async start(claimed: DingtalkRecord, route?: DingtalkTaskRoute, extraNotes: string[] = [], routeAck?: string) {
    const { adapter } = this;
    let unregisterActive = adapter.onDraftPreparing?.(claimed);
    const { target, systemPrompt, prompt, images, notes: preparedNotes = [], timeoutSecs = 600, capture, allowIgnore, allowGroupClarify, work } = await adapter.prepare(claimed, route).catch((error) => {
      unregisterActive?.();
      throw error;
    });
    if (!target.cwd) {
      unregisterActive?.();
      throw new Error("这条来话还没有可起草的目录");
    }
    const notes = [...claimed.notes, ...extraNotes, ...preparedNotes];
    const bindingKey = claimed.bindingId || claimed.id;
    const lockBinding = !adapter.allowConcurrentSameBinding;
    const unlock = () => { if (lockBinding) this.busy.delete(bindingKey); };
    let entry: InFlight | undefined;
    let temporaryGuardConnection: string | undefined;
    if (lockBinding) this.busy.add(bindingKey);
    try {
    // 若群的默认长期会话正被另一条并发起草占用，则直接开全新独立会话（不排队、不污染上下文）；
    // 空闲且已打开时才接着复用。
    let requestedSessionPath = target.sessionPath;
    let connectionId = requestedSessionPath ? connectionOwningSession(requestedSessionPath) : "";
    const existingSnap = connectionId ? connectionSnapshot(connectionId) : undefined;
    if (
      connectionId &&
      (this.inFlight.has(connectionId) ||
        (adapter.allowConcurrentSameBinding && (existingSnap?.state?.isStreaming || existingSnap?.transcript?.running)))
    ) {
      connectionId = "";
      requestedSessionPath = "";
    }
    let spawnedFreshForConcurrency = false;
    if (!connectionId) {
      if (requestedSessionPath) {
        try {
          connectionId = await workspaceTabs.openBackground(target.cwd, { sessionPath: requestedSessionPath, isolateModes: true });
        } catch (error) {
          notes.push(`群的会话打不开，这一轮用了新会话：${describe(error)}`);
          connectionId = await workspaceTabs.openBackground(target.cwd, { isolateModes: true });
          requestedSessionPath = "";
        }
      } else {
        connectionId = await workspaceTabs.openBackground(target.cwd, { isolateModes: true });
        spawnedFreshForConcurrency = Boolean(target.sessionPath);
      }
    }
    const state = await waitIdle(connectionId);
    const model = await applySessionProvider(connectionId, target.provider, state.model ?? connectionSnapshot(connectionId)?.state?.model, Boolean(images?.length), target.modelId, target.thinkingLevel);
    if (images?.length && model?.input && !model.input.includes("image")) {
      throw new Error("当前 Pi 模型不支持图片输入，请换成支持图片的模型后重新起草");
    }
    const sessionPath = requestedSessionPath;
    const roots = extraRootsOf(target.cwd);
    if (adapter.source === "dingtalk") await setSessionRoots(roots, connectionId);
    else if (roots.length) await setSessionRoots(roots, connectionId).catch((error) => console.warn("channel: extra roots not attached", error));
    if (target.singleTurnGuard) temporaryGuardConnection = connectionId;
    const allowDingtalkReply = adapter.source === "dingtalk";
    if (target.readonly && !(await armGuard(connectionId, target.cwd, roots, target.singleTurnGuard, target.readRoots, allowDingtalkReply))) {
      if (adapter.source === "dingtalk") throw new Error("钉钉只读保护未就绪，已停止本轮起草");
      notes.push("只读 guard 没有生效：这一轮 agent 没有被限制成只读");
    }
    // 非只读 = 群配置的是「全部工具」：先显式卸下可能残留的只读 guard，再补回会话里被历史只读回合收窄掉的工具。
    if (!target.readonly) {
      const currentGuard = connectionSnapshot(connectionId)?.statuses?.["gui-session-guard"];
      if (currentGuard && currentGuard.includes('"armed":true')) {
        await request({ type: "prompt", message: '/gui-session-guard {"level":"off"}' }, 10_000, connectionId).catch(() => undefined);
      }
      const added = await widenConfiguredTools(connectionId).catch((error) => {
        notes.push(`工具集没有跟「全部工具」对上：${describe(error)}`);
        return [];
      });
      if (added.length) notes.push(`补回会话被收窄掉的工具：${added.join("/")}`);
    }
    // 规范进系统提示，用户消息只剩数据。装不上就不提交：没有规范的起草等于让模型自己决定怎么回群。
    if (systemPrompt && !(await armContext(connectionId, systemPrompt, allowDingtalkReply ? { dingtalkReply: true } : undefined))) {
      throw new Error(`${adapter.source === "dingtalk" ? "钉钉" : "抖音"}回合的规范没有装进系统提示，已停止本轮起草`);
    }

    const file = connectionSnapshot(connectionId)?.state?.sessionFile || sessionPath;
    if (!claimed.draftRun && !spawnedFreshForConcurrency && file && target.bindingId && sessionPathKey(target.sessionPath) !== sessionPathKey(file)) {
      void adapter.bindingSession(target.bindingId, file).catch(() => undefined);
    }
    if (claimed.draftRun || sessionPathKey(file) !== sessionPathKey(claimed.sessionPath ?? "")) await adapter.update(claimed.id, workerPatch(claimed, { sessionPath: file }));

    let assistant: PiMessage | undefined;
    let ackTimer: ReturnType<typeof setTimeout> | undefined;
    const cancelAckTimer = () => {
      if (ackTimer !== undefined) {
        clearTimeout(ackTimer);
        ackTimer = undefined;
      }
    };
    const constructed: InFlight = {
      record: { ...claimed, sessionPath: file, notes },
      connectionId,
      timeoutSecs,
      allowIgnore,
      allowGroupClarify,
      route,
      work,
      capture: file ? capture : undefined,
      unregisterActive,
      stop: () => {
        cancelAckTimer();
        window.clearTimeout(timer);
        unsubscribe();
        unsubscribeSnapshot();
      },
      releaseBusy: unlock,
    };
    // 轮询和历史加载都会改变 transcript.running。Pi 的 agent_settled 才覆盖自动重试的整轮。
    // 从本轮的 message_end 拿正文，续会话时也能把草稿限定在当前一轮。
    const unsubscribe = subscribeSessionEvents(connectionId, ({ sessionFile, event }) => {
      if (constructed.record.sessionPath && sessionPathKey(sessionFile) !== sessionPathKey(constructed.record.sessionPath)) return;
      if (sessionFile) {
        constructed.record.sessionPath = sessionFile;
        adapter.onDraftSessionPath?.(claimed.id, sessionFile);
      }
      constructed.capture?.observe(event);
      if (event.type === "message_end" && event.message?.role === "assistant") assistant = event.message;
      if (event.type === "agent_settled") {
        const lastAssistant = assistant;
        const aborted = event.aborted === true;
        // 源事件先于快照。等当条事件落到快照上再读取对话框和错误。
        queueMicrotask(() => void this.finish(constructed, () => this.finalize(constructed, lastAssistant, aborted)));
      }
    });
    const offline = () => {
      const error = gone(connectionSnapshot(connectionId));
      if (error) void this.finish(constructed, () => adapter.update(claimed.id, workerPatch(claimed, failedTurn(adapter.source, error))));
    };
    const unsubscribeSnapshot = subscribeSnapshot(connectionId, offline);
    // 钉钉不设时限：起草和开发都只看会话状态，agent 没说完就一直等（它停下来问人也是状态之一）。
    // 抖音沿用 prepare 给的时限。
    const timer = adapter.source === "dingtalk" ? 0 : window.setTimeout(() => {
      void this.finish(constructed, () => adapter.update(claimed.id, workerPatch(claimed, failedTurn(adapter.source, `agent 在 ${timeoutSecs} 秒内没有答完，会话还在侧栏里跑着`))));
    }, timeoutSecs * 1000);
    entry = constructed;
    this.inFlight.set(connectionId, constructed);
    // 准备期间进程可能已经没了：这时发出去的 prompt 不会有回音，直接按失败收尾。
    offline();
    try {
      const turnBaseMessageCount = connectionSnapshot(connectionId)?.transcript?.messages?.length ?? 0;
      const submitted = await sendPrompt({ type: "prompt", message: prompt, ...(images?.length && { images }) }, connectionId, false);
      if (submitted?.disposition && submitted.disposition !== "started") throw new Error("Pi 没有开始起草");
      // 确认 Pi 真正开始流式执行后再对外广播 streaming，避免等待 steer 的入站消息提前唤醒看到 isStreaming=false。
      const nextUnregister = adapter.onDraftStarted?.({ record: constructed.record, connectionId, sessionPath: constructed.record.sessionPath, turnBaseMessageCount });
      if (nextUnregister) constructed.unregisterActive = nextUnregister;
      // 自适应慢起草回执：普通问答（10~18s 内答完）直接回最终结论，不先刷一条多余的「收到」；
      // 真正遇到深度排查耗时较长时才发一句自然同事口吻的受理回执，避免群友干等。
      if (adapter.sendAck && !claimed.assignment && !claimed.ownerCommand && !claimed.parentId) {
        const ackText = routeAck?.trim() || "收到，我先帮你查一下，稍等马上回你。";
        const ackDelay = routeAck?.trim()
          ? (adapter.ackDelays?.parallelDraftMs ?? 18_000)
          : (adapter.ackDelays?.slowDraftMs ?? 25_000);
        const sendAck = adapter.sendAck;
        const triggerAck = () => {
          ackTimer = undefined;
          if (this.inFlight.get(connectionId) !== constructed) return;
          void sendAck(claimed.id, ackText).catch((error) => console.warn("channel: draft progress ack skipped", error));
        };
        if (ackDelay <= 0) triggerAck();
        else ackTimer = setTimeout(triggerAck, ackDelay);
      }
    } catch (error) {
      if (this.release(constructed)) {
        constructed.releaseBusy();
        await adapter.onDraftSettled?.(claimed.id).catch(() => undefined);
        constructed.unregisterActive?.();
        throw error;
      }
    }
    } catch (error) {
      // If the prompt never started, the extension will not see agent_settled.
      if (temporaryGuardConnection) {
        await request({ type: "prompt", message: '/gui-session-guard {"level":"off"}' }, 5_000, temporaryGuardConnection).catch(() => undefined);
      }
      if (!entry && unregisterActive) {
        await adapter.onDraftSettled?.(claimed.id).catch(() => undefined);
        unregisterActive();
      }
      throw error;
    } finally {
      // 没进 inFlight（准备阶段出错）时这里还没有人释放锁；进了就由 stop() 释放。
      if (!entry) unlock();
    }
  }

  /** 将开发任务独立放到后台推进，不占用起草会话的 `busy` 锁或起草并发槽位。 */
  private launchDevelopment(
    record: DingtalkRecord,
    patch: DingtalkRecordPatch,
    publication?: DingtalkPublicationIntent,
    baseBranch?: string,
    targetBranch?: string,
    targetRoots?: string[],
    ack?: string,
  ) {
    const { adapter } = this;
    void this.runDevelopment(record, patch, publication, baseBranch, targetBranch, targetRoots, ack)
      .catch(async (error) => {
        report(error);
        await adapter.update(record.id, workerPatch(record, failedTurn(adapter.source, describe(error)))).catch(() => undefined);
      })
      .finally(() => {
        void this.pump();
      });
  }

  /** 外部事件（新消息到达、收件箱变更）触发的唤醒：若正在 pump，记一次补扫，本轮结束立刻重跑不等 30s 轮询。 */
  notify() {
    if (this.pumping) {
      this.repump = true;
      return;
    }
    void this.pump();
  }

  /** 一条一条地把来话认领并交由路由器决定 steer 插入还是新开会话起草。 */
  async pump() {
    const { adapter } = this;
    if (this.pumping) return;
    this.pumping = true;
    const attempted = new Set<string>();
    try {
      while (this.inFlight.size + this.finishing + this.routing < MAX_IN_FLIGHT) {
        const busyBindings = adapter.allowConcurrentSameBinding ? [] : [...this.busy.keys()];
        let claimed: DingtalkRecord;
        if (adapter.claimNext) {
          const next = await adapter.claimNext(busyBindings, [...attempted]).catch((error) => {
            report(error);
            return null;
          });
          if (!next) return;
          attempted.add(next.id);
          claimed = next;
        } else {
          const next = (await adapter.inbox())
            .filter((record) => record.status === "queued" && !attempted.has(record.id) && (adapter.allowConcurrentSameBinding || !this.busy.has(record.bindingId || record.id)))
            .sort((a, b) => a.receivedAt - b.receivedAt)[0];
          if (!next) return;
          attempted.add(next.id);
          try {
            claimed = await adapter.update(next.id, { status: "running" });
          } catch (error) {
            report(error);
            continue;
          }
        }
        try {
          // 「一拆多」拆出来的子任务已经确定了需求、目标仓库和分支，直接进入独立 Worktree 开发，不浪费一次起草回合。
          if (claimed.parentId && adapter.develop) {
            this.launchDevelopment(claimed, { notes: claimed.notes }, undefined, claimed.requestedBaseBranch, claimed.requestedTargetBranch);
            continue;
          }
          // 若配置了跨群实时路由器，优先交由路由模型判断是 steer 插入正在跑的会话，还是新开独立会话起草分析。
          if (adapter.routeIncoming && !claimed.assignment && !claimed.ownerCommand) {
            this.routing++;
            const incoming = claimed;
            const decision = await adapter.routeIncoming(incoming).catch((error) => {
              console.warn("channel: incoming router fell back to new_session", error);
              return { action: "new_session" as const, reason: undefined as string | undefined, ack: undefined as string | undefined };
            }).finally(() => {
              this.routing--;
            });
            if (decision.action === "steered") {
              continue;
            }
            const route = await adapter.routeTask?.(incoming);
            if (route?.action === "continue") {
              this.launchDevelopment(
                { ...incoming, taskOriginId: route.taskId },
                { notes: incoming.notes },
                undefined,
                undefined,
                undefined,
                undefined,
                decision.ack?.trim() || defaultDevAck("continue"),
              );
              continue;
            }
            const routeNotes = decision.reason ? [`路由判断（新开会话）：${decision.reason}`] : [];
            await this.start(incoming, route, routeNotes, decision.ack);
            continue;
          }
          const route = await adapter.routeTask?.(claimed);
          if (route?.action === "continue") {
            this.launchDevelopment(
              { ...claimed, taskOriginId: route.taskId },
              { notes: claimed.notes },
              undefined,
              undefined,
              undefined,
              undefined,
              defaultDevAck("continue"),
            );
          } else {
            await this.start(claimed, route);
          }
        } catch (error) {
          report(error);
          await adapter.update(claimed.id, workerPatch(claimed, failedTurn(adapter.source, describe(error)))).catch(() => undefined);
        }
      }
    } finally {
      this.pumping = false;
      if (this.repump) {
        this.repump = false;
        void this.pump();
      }
    }
  }

  private release(entry: InFlight) {
    if (this.inFlight.get(entry.connectionId) !== entry) return false;
    this.inFlight.delete(entry.connectionId);
    entry.stop();
    return true;
  }

  private async finish(entry: InFlight, task: () => Promise<unknown>) {
    if (!this.release(entry)) return;
    this.finishing++;
    try {
      await task();
    } catch (error) {
      report(error);
      await this.adapter.update(entry.record.id, workerPatch(entry.record, failedTurn(this.adapter.source, describe(error)))).catch(() => undefined);
    } finally {
      await this.adapter.onDraftSettled?.(entry.record.id).catch(() => undefined);
      if (!entry.handedOffToDev) entry.unregisterActive?.();
      entry.releaseBusy();
      this.finishing--;
      void this.pump();
    }
  }

  private async finalize(entry: InFlight, assistant: PiMessage | undefined, aborted: boolean) {
    const { adapter } = this;
    const { record, connectionId } = entry;
    const update = (patch: DingtalkRecordPatch) => adapter.update(record.id, workerPatch(record, patch));
    if (aborted) {
      await update(failedTurn(adapter.source, "这一轮被中止了"));
      return;
    }
    // agent 反问了一个问题：起草不该等人，把处理权交回收件箱。
    const snapshot = connectionSnapshot(connectionId);
    // 只读守卫拦了几次：提示词里「只读」那句有没有被听进去，记在 notes 里，评估时看这个数。
    const guard = (() => {
      try { return JSON.parse(snapshot?.statuses?.["gui-session-guard"] ?? "null") as { blocked?: number } | null; } catch { return null; }
    })();
    const guardNote = guard?.blocked ? [`只读拦截 ${guard.blocked} 次（agent 试图改文件或跑命令）`] : [];
    const dialogs = snapshot?.dialogs ?? [];
    if (dialogs.length) {
      for (const dialog of dialogs) void answerDialog(dialog, { cancelled: true }, connectionId).catch(() => undefined);
      await update({ status: "needs_you", needsHuman: true, ...(adapter.source === "dingtalk" && { orbitOnly: true, error: "处理这条消息还需要补充信息" }), notes: [...record.notes, "agent 起草前想先问你一个问题，已取消；点「打开会话」可以接着聊"] });
      toast.warning(`${adapter.placeOf(record)} 有人等你`, { description: "agent 起草前想先问你一个问题", action: { label: "去看", onClick: adapter.openPanel } });
      return;
    }
    const completed = assistant?.stopReason === "stop" || assistant?.stopReason === "length";
    const dingtalk = adapter.source === "dingtalk";
    const planning = record.assignment?.planningFrom !== undefined;
    if (record.assignment && !planning && adapter.settle) {
      // 流程任务：结果交回 Rust 推进（下一阶段 / 等确认 / 等补充 / 完成），不按起草的输出契约解析。
      if (guardNote.length) await update({ notes: [...record.notes, ...guardNote] });
      const result = await adapter.settle(record, completed ? assistant : undefined);
      if (result.status === "drafted") await this.deliver(result);
      else if (result.status === "needs_you") toast.warning(`${adapter.placeOf(record)} 的任务需要你处理`, { description: result.error || draftSummary(result), action: { label: "查看", onClick: adapter.openPanel } });
      return;
    }
    const parsed = parseDraft(completed ? messagePlainText(assistant) : "", dingtalk);
    if (dingtalk && assistant?.stopReason === "length") parsed.warnings.push("模型达到输出长度上限，请确认回复是否完整");
    if (!parsed.body) {
      const error = assistant?.errorMessage || snapshot?.transcript.error || "agent 没有给出回复正文";
      await update(failedTurn(adapter.source, error));
      return;
    }
    const memoryWorth = parsed.memoryWorth ?? undefined;
    if ((entry.route?.action === "progress" && parsed.action === "retry_mr") ||
      ((entry.route?.action === "progress" || entry.route?.action === "review")
        && (parsed.action === "develop" || parsed.action === "workflow" || parsed.action === "continue_task" || parsed.action === "multi_dispatch"))) {
      const error = entry.route.action === "review" ? entry.route.reason : "这条消息询问原任务的进度，需要核对后回复";
      await update(failedTurn(adapter.source, error));
      return;
    }
    const triggerEvolutionIfAny = () => {
      if (dingtalk && parsed.evolveLesson && adapter.evolveLesson && !parsed.warnings.length && parsed.action !== "ignore" && parsed.action !== "owner_review") {
        void adapter.evolveLesson(record, parsed.evolveLesson).catch((error) => console.warn("dingtalk: evolve lesson skipped", error));
      }
    };
    if (dingtalk && parsed.learnedFacts?.length && adapter.learnFacts
      && !parsed.warnings.length && parsed.action !== "ignore" && parsed.action !== "owner_review") {
      void adapter.learnFacts(record, parsed.learnedFacts).catch((error) => console.warn("dingtalk: learn facts skipped", error));
    }
    if (planning && parsed.action !== "workflow" && parsed.action !== "owner_review") {
      parsed.warnings.push("这件流程任务仍需决定适用阶段");
    }
    if (dingtalk && parsed.workflow && !parsed.warnings.length) {
      try {
        if (!adapter.dispatch) throw new Error("流程入口不可用");
        await adapter.dispatch(record, parsed.workflow);
        return;
      } catch (error) {
        parsed.warnings.push(describe(error));
      }
    }
    // 只执行开关允许且完整的忽略决定。
    if (dingtalk && parsed.action === "ignore") {
      if (entry.allowIgnore === false) parsed.warnings.push("已关闭「跳过无意义消息」，请重新起草或手动回复");
      if (!parsed.warnings.length) {
        await update({ status: "ignored", draft: "", confidence: parsed.confidence, needsHuman: false, memoryWorth: false, error: "", notes: [...record.notes, `AI 判断无需回应：${parsed.body}`, ...parsed.notes, ...guardNote] });
        return;
      }
    }
    const needsHuman = parsed.needsMe || (dingtalk && parsed.warnings.length > 0);
    if (dingtalk && !needsHuman && parsed.action === "continue_task" && parsed.continueTaskId && adapter.continueTask && adapter.develop) {
      const workIndex = /^W([1-9]\d*)$/i.exec(parsed.continueTaskId);
      const resolvedTaskId = workIndex ? entry.work?.[Number(workIndex[1]) - 1]?.id : parsed.continueTaskId;
      if (!resolvedTaskId) {
        await update({ status: "needs_you", orbitOnly: true, draft: "", needsHuman: true, error: `找不到要续做的任务编号：${parsed.continueTaskId}`, notes: [...record.notes, ...parsed.notes, ...guardNote] });
        return;
      }
      const linked = await adapter.continueTask(record, resolvedTaskId);
      if (linked.action === "continue") {
        const brief = parsed.body.trim();
        const nextRecord = { ...record, taskOriginId: linked.taskId, ...(brief && { taskBrief: brief }) };
        entry.handedOffToDev = true;
        adapter.onDraftHandingOffToDev?.(nextRecord);
        this.launchDevelopment(
          nextRecord,
          { notes: [...record.notes, ...parsed.notes, ...guardNote], confidence: parsed.confidence, ...(brief && { taskBrief: brief }) },
          undefined,
          undefined,
          undefined,
          undefined,
          parsed.ack || defaultDevAck("continue"),
        );
        triggerEvolutionIfAny();
        return;
      }
      await update({ status: "needs_you", orbitOnly: true, draft: "", needsHuman: true, error: linked.action === "review" ? linked.reason : "无法续做目标任务，请在 Orbit 中确认", notes: [...record.notes, ...parsed.notes, ...guardNote] });
      return;
    }
    if (dingtalk && !needsHuman && parsed.action === "multi_dispatch" && parsed.subTasks?.length && adapter.dispatchMulti) {
      try {
        await adapter.dispatchMulti(record, parsed.subTasks, parsed.body, parsed.confidence ?? 0.85);
        const refreshed = (await adapter.inbox()).find((row) => row.id === record.id);
        if (refreshed) await this.deliver(refreshed);
        void this.pump();
        return;
      } catch (error) {
        await update({ status: "needs_you", orbitOnly: true, draft: "", needsHuman: true, error: describe(error), notes: [...record.notes, ...parsed.notes, ...guardNote] });
        return;
      }
    }
    if (dingtalk && (needsHuman || parsed.action === "develop" || parsed.action === "retry_mr")) {
      const local = { orbitOnly: true as const, draft: "", needsHuman: true, memoryWorth, notes: [...record.notes, ...parsed.notes, ...guardNote] };
      if (needsHuman || !adapter.develop) {
        await update({ ...local, status: "needs_you", error: [parsed.body, ...parsed.warnings].join("\n") });
        toast.warning(`${adapter.placeOf(record)} 有一条消息需要处理`, { description: parsed.body, action: { label: "查看", onClick: adapter.openPanel } });
        return;
      }
      const brief = parsed.action === "develop" ? parsed.body.trim() : "";
      entry.handedOffToDev = true;
      adapter.onDraftHandingOffToDev?.({ ...record, ...(brief && { taskBrief: brief }) });
      const devAck = parsed.ack || defaultDevAck(parsed.action === "retry_mr" ? "retry_mr" : "develop", parsed.baseBranch);
      this.launchDevelopment(record, { ...local, confidence: parsed.confidence, ...(brief && { taskBrief: brief }) }, parsed.publication, parsed.baseBranch, parsed.targetBranch, parsed.targetRoots, devAck);
      triggerEvolutionIfAny();
      return;
    }
    const status = needsHuman || parsed.confidence == null ? "needs_you" : "drafted";
    const patch: DingtalkRecordPatch = {
      status,
      draft: parsed.body,
      confidence: parsed.confidence,
      needsHuman,
      memoryWorth,
      ...(parsed.action === "propose_plan" && entry.allowGroupClarify !== false && {
        awaitingConfirm: true,
        ...(parsed.baseBranch && { requestedBaseBranch: parsed.baseBranch }),
        ...(parsed.targetBranch && { requestedTargetBranch: parsed.targetBranch }),
        ...(parsed.targetRoots?.length && { targetRoots: parsed.targetRoots }),
      }),
      sessionPath: record.sessionPath,
      error: "",
      ...(parsed.attachments?.length && { pendingAttachments: parsed.attachments }),
      notes: [...record.notes, ...(parsed.basis ? [`依据：${parsed.basis}`] : []), ...(parsed.action === "propose_plan" ? ["已输出排查方案并等待群内确认"] : []), ...parsed.notes, ...guardNote, ...parsed.warnings],
    };
    const updated = entry.capture && assistant?.stopReason === "stop" && status === "drafted" && !parsed.warnings.length
      ? await entry.capture.complete(record.id, workerPatch(record, patch), parsed.basis)
      : await update(patch);
    // 群的长期会话按群命名；抖音一条评论一个会话，带上评论摘要。
    const sessionName = record.bindingId
      ? `${adapter.source === "douyin" ? "抖音" : "钉钉"} · ${adapter.placeOf(record)}`
      : `${adapter.source === "douyin" ? "抖音" : "钉钉"} · ${adapter.placeOf(record)}：${draftSummary({ ...record, draft: record.text }, 32)}`;
    void request({ type: "set_session_name", name: sessionName }, 30_000, connectionId).catch(() => undefined);

    await this.deliver(updated);
    triggerEvolutionIfAny();
  }

  private async runDevelopment(record: DingtalkRecord, patch: DingtalkRecordPatch, publication?: DingtalkPublicationIntent, baseBranch?: string, targetBranch?: string, targetRoots?: string[], ack?: string) {
    const { adapter } = this;
    if (!adapter.develop) throw new Error("开发入口不可用");
    const update = (next: DingtalkRecordPatch) => adapter.update(record.id, workerPatch(record, next));
    const local = { ...patch, orbitOnly: true as const, draft: "", needsHuman: true };
    let prepared: DingtalkRecord;
    try {
      prepared = await update({
        ...local,
        error: "",
        ...(baseBranch && { requestedBaseBranch: baseBranch }),
        ...(targetBranch && { requestedTargetBranch: targetBranch }),
        ...(targetRoots?.length && { targetRoots }),
      });
    } catch (error) {
      await adapter.onDevAborted?.(record.id).catch(() => undefined);
      throw error;
    }
    // 若宿主基线核验判定存在冲突/歧义并主动挂起为 needs_you（附带一键选分支提示），直接交由 Orbit 卡片确认，不再强行开单。
    if (prepared?.status === "needs_you") {
      await adapter.onDevAborted?.(record.id).catch(() => undefined);
      toast.warning(
        prepared.baseBranchPrompt ? `${adapter.placeOf(record)} 需要确认基线分支` : `${adapter.placeOf(record)} 的开发任务需要处理`,
        { description: prepared.error || "请在 Orbit 中确认基线分支", action: { label: "去确认", onClick: adapter.openPanel } },
      );
      return;
    }
    const resolvedBase = prepared?.requestedBaseBranch ?? baseBranch;
    const devRecord: DingtalkRecord = {
      ...record,
      ...(prepared?.taskBrief ? { taskBrief: prepared.taskBrief } : patch.taskBrief ? { taskBrief: patch.taskBrief } : {}),
      ...(resolvedBase ? { requestedBaseBranch: resolvedBase } : {}),
    };
    // 开单/续做已通过基线核验并正式进入开发工作树，立刻同步发一句自然受理回执给群友，避免长达几十分钟无声等待。
    if (ack && adapter.sendAck && !record.parentId) {
      void adapter.sendAck(record.id, ack).catch((error) => console.warn("channel: dev progress ack skipped", error));
    }
    let result: DingtalkRecord;
    try {
      result = resolvedBase ? await adapter.develop(devRecord, undefined, resolvedBase)
        : publication ? await adapter.develop(devRecord, publication) : await adapter.develop(devRecord);
    } catch (error) {
      await update({ ...local, status: "needs_you", error: describe(error) });
      toast.warning(adapter.placeOf(record) + " 的开发任务需要处理", { description: describe(error), action: { label: "查看", onClick: adapter.openPanel } });
      return;
    }
    await this.deliver(result);
  }

  private async deliver(updated: DingtalkRecord) {
    const { adapter } = this;
    const status = updated.status;
    if (updated.orbitOnly) return;
    const blocker = status === "needs_you"
      ? "等你确认"
      : await adapter.autoSendBlocker(updated).catch(() => "暂时无法读取自动回复设置");
    if (blocker) {
      const summary = draftSummary(updated);
      const options = { description: `${summary}（把握 ${Math.round((updated.confidence ?? 0) * 100)}%，${blocker}）`, action: { label: "去确认", onClick: adapter.openPanel } };
      if (status === "needs_you") toast.warning(`${adapter.placeOf(updated)} 需要你本人`, { ...options, description: summary });
      else toast.info(`草稿就绪：${adapter.placeOf(updated)}`, options);
      return;
    }
    try {
      await adapter.send(updated.id, updated.draft, true);
      let mediaCount = 0;
      if (updated.pendingAttachments?.length && adapter.sendAgentFiles) {
        try {
          await adapter.sendAgentFiles(updated.id, updated.pendingAttachments, extraRootsOf(updated.cwd));
          mediaCount = updated.pendingAttachments.length;
        } catch (mediaError) {
          toast.warning(`${adapter.placeOf(updated)} 正文已发，部分附件未发出`, { description: describe(mediaError), action: { label: "查看", onClick: adapter.openPanel } });
        }
      }
      toast.success(
        mediaCount ? `已替你回复 ${adapter.placeOf(updated)}（附 ${mediaCount} 份媒体/文件）` : `已替你回复 ${adapter.placeOf(updated)}`,
        { description: draftSummary(updated), action: { label: "查看", onClick: adapter.openPanel } },
      );
    } catch (error) {
      toast.warning("自动回复没发出去，等你确认", { description: describe(error), action: { label: "去确认", onClick: adapter.openPanel } });
      return;
    }
    if (adapter.afterSend) await adapter.afterSend(updated, (turn) => isolatedTurn(turn)).catch((error) => console.warn("channel: after-send work failed", error));
  }
}

/** 一次性只读会话的输入：规范进系统提示，用户消息只有数据。 */
type IsolatedTurn = { cwd: string; readonly: boolean; systemPrompt: string; prompt: string; timeoutSecs?: number; provider?: string; modelId?: string; thinkingLevel?: string };
export type IsolatedRunner = (turn: IsolatedTurn) => Promise<string>;

/**
 * 开一个后台会话跑一轮就完（整理记忆这类杂事）：上只读 guard、装规范、发消息、等 agent 说完，
 * 返回最后一条回复的文本。会话留在侧栏里，出问题能点进去看。
 */
export async function isolatedTurn(turn: IsolatedTurn): Promise<string> {
  const connectionId = await workspaceTabs.openBackground(turn.cwd, { isolateModes: true });
  try {
    if (turn.provider || turn.thinkingLevel) await applySessionProvider(connectionId, turn.provider, connectionSnapshot(connectionId)?.state?.model, false, turn.modelId, turn.thinkingLevel);
    const roots = extraRootsOf(turn.cwd);
    if (roots.length) await setSessionRoots(roots, connectionId).catch((error) => console.warn("channel: extra roots not attached", error));
    if (turn.readonly && !(await armGuard(connectionId, turn.cwd, roots))) throw new Error("只读保护未就绪，已停止");
    if (!(await armContext(connectionId, turn.systemPrompt))) throw new Error("规范没有装进系统提示，已停止");
    const file = connectionSnapshot(connectionId)?.state?.sessionFile;
    return await new Promise<string>((resolve, reject) => {
      let assistant: PiMessage | undefined;
      const unsubscribe = subscribeSessionEvents(connectionId, ({ sessionFile, event }) => {
        if (file && sessionPathKey(sessionFile) !== sessionPathKey(file)) return;
        if (event.type === "message_end" && event.message?.role === "assistant") assistant = event.message;
        if (event.type === "agent_settled") {
          clearTimeout(timer);
          unsubscribe();
          if (event.aborted || assistant?.stopReason !== "stop") reject(new Error(assistant?.errorMessage || "这一轮没有完成，可在侧栏的会话里查看"));
          else resolve(messagePlainText(assistant));
        }
      });
      const timer = setTimeout(() => {
        unsubscribe();
        reject(new Error(`agent 在 ${turn.timeoutSecs ?? 300} 秒内没有答完，会话还在侧栏里跑着`));
      }, (turn.timeoutSecs ?? 300) * 1000);
      void sendPrompt({ type: "prompt", message: turn.prompt }, connectionId, false).catch(reject);
    });
  } finally {
    void closeWorkspaceConnection(connectionId, "一次性后台会话结束").catch(() => undefined);
  }
}

/** 挂在 App 上一次；只在桌面窗口里干活（手机没有 Pi 连接）。 */
export function useChannelBridge(runtime: ChannelRuntime, adapter: Pick<ChannelAdapter, "statusKey" | "inboxKey">, subscribe: (onChange: () => void, onMessage: () => void) => Promise<() => void>) {
  const runtimeTarget = useWorkspace((state) => state.runtimeTarget);
  const desktop = runtimeTarget === "desktop";
  const queryClient = useQueryClient();

  useEffect(() => {
    if (!desktop) return;
    const off = subscribe(
      () => {
        void queryClient.invalidateQueries({ queryKey: adapter.statusKey });
        void queryClient.invalidateQueries({ queryKey: adapter.inboxKey });
        runtime.notify();
      },
      () => runtime.notify(),
    );
    const sweep = window.setInterval(() => void runtime.pump(), SWEEP_MS);
    void runtime.pump();
    return () => {
      window.clearInterval(sweep);
      void off.then((unlisten) => unlisten()).catch(() => undefined);
    };
  }, [desktop, queryClient, runtime, adapter, subscribe]);
}
