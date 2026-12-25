import { useEffect, useMemo } from "react";
import { useWorkspace } from "../../lib/store";
import {
  DINGTALK_EVOLUTION_KEY,
  DINGTALK_INBOX_KEY,
  DINGTALK_STATUS_KEY,
  dingtalkBindingSession,
  dingtalkDispatchTasks,
  dingtalkEmployee,
  dingtalkFinishDraft,
  dingtalkInbox,
  dingtalkInboxClaim,
  dingtalkInboxUpdate,
  dingtalkLearnTeamFacts,
  dingtalkMarkSteered,
  dingtalkMemoryRecall,
  dingtalkReleaseSteered,
  dingtalkRouteIncoming,
  dingtalkSend,
  dingtalkSendAck,
  dingtalkSendAgentFiles,
  dingtalkSendFiles,
  dingtalkSkillReview,
  dingtalkSkills,
  dingtalkStatus,
  dingtalkTaskContinue,
  subscribeDingtalkChanged,
  subscribeDingtalkMessage,
  type DingtalkBinding,
  type DingtalkConfig,
  type DingtalkRecord,
  type DingtalkStageBrief,
  dingtalkTaskRoute,
} from "../../lib/dingtalk";
import { connectionSnapshot, queryClient, request } from "../../lib/rpc";
import { toast } from "../../shared/ui/toast";
import { ChannelRuntime, extraRootsOf, useChannelBridge, type ChannelAdapter, type DraftCapture } from "../channels/channelRuntime";
import { messagePlainText, type PiMessage, type RpcSessionState } from "../../lib/protocol";
import { employeeScope } from "./employeeScope";
import {
  buildSteerMessage,
  findCoalescedDuplicateTarget,
  formatLiveActiveSessionsForPrompt,
  getActiveDingtalkSession,
  installDingtalkReplyBridge,
  isSessionPathBusy,
  listActiveDingtalkSessions,
  markActiveSessionPreparing,
  registerActiveDingtalkSession,
  registerPendingSteerReply,
  releaseUnrepliedSteers,
  removePendingSteerReply,
  scheduleSteerAck,
  unregisterActiveDingtalkSession,
  updateActiveDingtalkSession,
  waitForActiveSessionStreaming,
} from "./model/activeSessions";
import { developRequest } from "./model/autoDevelopment";
import { DraftReads } from "./model/learning";
import { autoSendBlocker, bindingOf, buildDraftMessage, buildDraftSystemPrompt, effectiveSkills, resolveSkills } from "./model/draft";
import { buildStagePrompt, buildStageSystemPrompt, stageQuestion } from "./model/employee";
import { curateBindingMemory } from "./model/curateMemory";
import { attachmentSection, loadInboundAttachments } from "./model/inboundAttachments";
import { withEvolvedRoutingHints, withEvolvedSkills } from "./model/skillEvolution";

async function loadConfig(): Promise<DingtalkConfig> {
  return (await dingtalkStatus()).config;
}

/** 流程任务的一个阶段：向 Rust 要这一阶段的岗位、任务、可见资料、完整记忆与群技能，再拼两层提示。不设时限，只看会话状态。 */
async function prepareStage(record: DingtalkRecord, binding: DingtalkBinding, config: DingtalkConfig) {
  const brief = await dingtalkEmployee<DingtalkStageBrief>(await employeeScope(record), { op: "next", id: record.id, run: record.draftRun ?? "" });
  const readonly = binding.permission !== "full";
  const roots = extraRootsOf(record.cwd);
  const skillNames = effectiveSkills(config, binding);
  const [memory, attachments, catalog] = await Promise.all([
    dingtalkMemoryRecall(record.id, roots).catch(() => null),
    loadInboundAttachments(record),
    skillNames.length ? dingtalkSkills(binding.cwd, roots).catch(() => []) : Promise.resolve([]),
  ]);
  const selectedSkills = resolveSkills(skillNames, catalog);
  const skillSummary = selectedSkills.length
    ? `\n\n## 本群启用的技能（按需参考）\n${selectedSkills.map((s) => `- ${s.name}：${s.description}`).join("\n")}`
    : "";
  const personaHint = memory?.persona && (memory.persona.replyStyle || memory.persona.replyExample)
    ? `\n\n## 本人的群聊表达偏好\n${JSON.stringify({ 表达偏好: memory.persona.replyStyle, 回复示例: memory.persona.replyExample })}`
    : "";
  return {
    // 每个阶段一个新会话：隔离上游上下文，资料、四层记忆和上游结果由提示显式带入。
    target: { cwd: record.cwd, sessionPath: "", provider: config.sessionProvider, modelId: config.sessionModel, thinkingLevel: config.sessionThinkingLevel, readonly, bindingId: binding.id },
    systemPrompt: withEvolvedSkills(
      `${buildStageSystemPrompt(brief, record.title, { readonly, maxChars: config.maxReplyChars })}${personaHint}${skillSummary}`,
      memory?.evolvedSkills,
    ),
    prompt: [
      buildStagePrompt(brief, memory?.context, {
        teamFacts: memory?.teamFacts,
        repoBranches: memory?.repoBranches,
        work: memory?.work,
        lessons: memory?.lessons,
        personal: memory?.personal,
        facts: memory?.facts,
        replies: memory?.replies,
      }),
      ...(attachments?.lines ?? []),
      attachmentSection(attachments?.files),
      attachments?.notice,
    ].filter(Boolean).join("\n\n"),
    images: attachments?.images,
    notes: [
      `流程「${brief.flow}」阶段 ${brief.cursor + 1}/${brief.total}「${brief.stage.title}」· 岗位「${brief.worker.name}」`,
      ...(brief.references.length ? [`带入 ${brief.references.length} 份资料`] : []),
      ...(memory?.teamFacts?.length ? [`带入 ${memory.teamFacts.length} 条本群动态事实`] : []),
      ...(memory?.notes ?? []),
      ...(attachments?.notes ?? []),
    ],
  };
}

export const dingtalkDraftAdapter: ChannelAdapter = {
  source: "dingtalk",
  allowConcurrentSameBinding: true,
  statusKey: DINGTALK_STATUS_KEY,
  inboxKey: DINGTALK_INBOX_KEY,
  inbox: dingtalkInbox,
  claimNext: dingtalkInboxClaim,
  update: dingtalkInboxUpdate,
  send: dingtalkSend,
  sendAck: dingtalkSendAck,
  sendFiles: dingtalkSendFiles,
  sendAgentFiles: dingtalkSendAgentFiles,
  develop: developRequest,
  continueTask: (record, taskId) => dingtalkTaskContinue(record.id, record.draftRun ?? "", taskId),
  dispatchMulti: (record, tasks, summary, confidence) => dingtalkDispatchTasks(record.id, record.draftRun ?? "", tasks, summary, confidence),
  learnFacts: (record, lines) => dingtalkLearnTeamFacts(record.id, lines),
  evolveLesson: async (record, lesson) => {
    const evolved = await dingtalkSkillReview(record.id, record.ownerProfile, lesson);
    if (evolved) {
      void queryClient.invalidateQueries({ queryKey: DINGTALK_EVOLUTION_KEY });
      void queryClient.invalidateQueries({ queryKey: DINGTALK_INBOX_KEY });
      toast.success(`已吸取教训升级长期 Skill · ${record.title || "钉钉群"}`, {
        description: lesson.slice(0, 80),
        action: { label: "查看", onClick: () => useWorkspace.getState().set({ panel: "dingtalk" }) },
      });
    }
    return evolved;
  },
  onDraftPreparing: (record) => markActiveSessionPreparing(record, "draft"),
  onDraftStarted: ({ record, connectionId, sessionPath, turnBaseMessageCount }) =>
    registerActiveDingtalkSession({
      recordId: record.id,
      kind: "draft",
      phase: "streaming",
      ownerProfile: record.ownerProfile ?? "",
      bindingId: record.bindingId,
      conversationId: record.conversationId,
      groupTitle: record.title,
      cwd: record.cwd,
      connectionId,
      sessionPath,
      sender: record.sender,
      senderId: record.senderId,
      quotedMessageId: record.quotedMessageId,
      ask: record.text,
      taskBrief: record.taskBrief,
      startedAt: Date.now(),
      turnBaseMessageCount,
    }),
  onDraftHandingOffToDev: (record) => {
    markActiveSessionPreparing(record, "develop");
  },
  onDevAborted: async (recordId) => {
    await releaseUnrepliedSteers(recordId, "开发交接已暂停等待确认，已转独立会话处理");
    unregisterActiveDingtalkSession(recordId);
  },
  onDraftSessionPath: (recordId, sessionPath) => updateActiveDingtalkSession(recordId, { sessionPath }),
  onDraftSettled: async (recordId) => {
    await releaseUnrepliedSteers(recordId, "关联起草会话已结束且未发出中途回复，已转独立会话补发答复");
  },
  async routeIncoming(record) {
    if (!record.draftRun || !record.ownerProfile) return { action: "new_session" };
    // 同群同一发送人连续发送完全相同的纯文本消息（或因事件流重连延迟紧接着到达）时，直接合并到前一条正在处理/刚回复完的记录，
    // 不调路由器、不插 steer、不发第二条回执或重复答复。
    const duplicate = findCoalescedDuplicateTarget(record);
    if (duplicate) {
      const note = duplicate.alreadySettled
        ? "与你刚发出的上一条消息内容完全相同且前一条已回复，跳过重复答复"
        : "与你上一条正在处理的消息内容完全相同，已合并由前一条统一回复";
      await (dingtalkDraftAdapter.update ?? dingtalkInboxUpdate)(record.id, {
        expectedDraftRun: record.draftRun,
        status: "ignored",
        draft: "",
        needsHuman: false,
        memoryWorth: false,
        error: "",
        notes: [...record.notes, note],
      });
      return { action: "steered", targetRecordId: duplicate.targetRecordId, reason: note };
    }
    const active = listActiveDingtalkSessions(record.ownerProfile, record.id);
    if (!active.length) return { action: "new_session" };
    const decision = await dingtalkRouteIncoming(record.id, record.draftRun, active);
    if (decision.action !== "steer") {
      return { action: "new_session", reason: decision.reason, ack: decision.ack };
    }
    let target = getActiveDingtalkSession(decision.targetRecordId);
    if (!target) {
      return { action: "new_session", reason: "目标会话刚结束，转开独立会话处理" };
    }
    // 若目标会话正处于「起草准备」或「刚从起草转开发、正在建 Worktree」的几秒窗口，无缝等到其开始流式运行再 steer，零盲区！
    if (target.phase === "preparing" || !target.connectionId) {
      const becameReady = await waitForActiveSessionStreaming(target.recordId, 25_000);
      target = becameReady ? getActiveDingtalkSession(target.recordId) : undefined;
      if (!target || !target.connectionId) {
        return { action: "new_session", reason: "目标会话未进入运行状态，转开独立会话处理" };
      }
    }
    // 竞态核验：向 Pi 实时确认目标会话此刻仍在流式运行中，避免把 steer 塞进已结束的死队列。
    const state = await request<RpcSessionState>({ type: "get_state" }, 10_000, target.connectionId).catch(() => null);
    if (!state?.isStreaming || !getActiveDingtalkSession(target.recordId)) {
      return { action: "new_session", reason: "目标会话刚好收尾，转开独立会话处理" };
    }
    const attachments = await loadInboundAttachments(record).catch(() => null);
    const targetModel = state.model ?? connectionSnapshot(target.connectionId)?.state?.model;
    const canSendImages = !targetModel?.input || targetModel.input.includes("image");
    const images = canSendImages ? attachments?.images : undefined;
    const attachmentLines = [
      ...(attachments?.lines ?? []),
      ...(attachmentSection(attachments?.files) ? [attachmentSection(attachments?.files)!] : []),
      ...(attachments?.images?.length && !canSendImages ? ["（对方附带了图片，但当前会话模型不支持图片输入）"] : []),
    ];
    await dingtalkMarkSteered(record.id, record.draftRun, target.recordId, decision.reason);
    registerPendingSteerReply(target.recordId, {
      recordId: record.id,
      bindingId: record.bindingId,
      conversationId: record.conversationId,
      groupTitle: record.title,
      sender: record.sender,
      text: record.text,
    });
    const steerText = buildSteerMessage(record, target, decision.reason, attachmentLines);
    try {
      await request({ type: "steer", message: steerText, ...(images?.length && { images }) }, 30_000, target.connectionId);
    } catch (error) {
      removePendingSteerReply(target.recordId, record.id);
      await dingtalkReleaseSteered(record.id, target.recordId, `steer 投递失败（${error instanceof Error ? error.message : String(error)}），自动转独立会话处理`).catch(() => undefined);
      return { action: "steered", targetRecordId: target.recordId, reason: "已触发回退重新入队" };
    }
    // 若在 steer 往返的毫秒窗口里目标会话已经注销，立刻兜底释放回独立会话。
    if (!getActiveDingtalkSession(target.recordId)) {
      await dingtalkReleaseSteered(record.id, target.recordId, "目标会话在引导送达时已结束，自动转独立会话处理").catch(() => undefined);
    } else {
      const steerAck = decision.ack?.trim() || "收到，你刚说的这点我记下了，手头这步跑完马上接着处理。";
      const steerAckDelayMs = dingtalkDraftAdapter.ackDelays?.steerMs ?? 6_000;
      const sendAck = dingtalkDraftAdapter.sendAck ?? dingtalkSendAck;
      scheduleSteerAck(target.recordId, record.id, steerAck, steerAckDelayMs, sendAck);
    }
    return { action: "steered", targetRecordId: target.recordId, reason: decision.reason, ack: decision.ack };
  },
  async routeTask(record) {
    if (!record.draftRun || record.assignment || (!record.quotedMessageId && !record.taskOriginId && !record.text.includes("orbit/"))) return { action: "standard" };
    return dingtalkTaskRoute(record.id, record.draftRun);
  },
  async dispatch(record, plan) {
    return dingtalkEmployee<DingtalkRecord>(await employeeScope(record), { op: "dispatch", id: record.id, run: record.draftRun ?? "", plan });
  },
  bindingSession: dingtalkBindingSession,
  async prepare(record, route) {
    const status = await dingtalkStatus();
    if (!status.auth.authenticated || !record.ownerProfile || status.auth.ownerProfile !== record.ownerProfile) {
      throw new Error("这条消息不属于当前钉钉账号");
    }
    const config = status.config;
    const binding = bindingOf(config, record);
    if (!binding?.enabled || binding.conversationId !== record.conversationId || binding.cwd !== record.cwd) {
      throw new Error("这条消息的群或项目绑定已变更");
    }
    const planning = record.assignment?.planningFrom !== undefined;
    if (record.assignment && !planning) return prepareStage(record, binding, config);

    const roots = extraRootsOf(record.cwd);
    const [memory, attachments] = await Promise.all([
      dingtalkMemoryRecall(record.id, roots).catch(() => null),
      loadInboundAttachments(record),
    ]);
    if (planning && !memory?.workflows?.required) throw new Error("无法读取这件任务的阶段条件，请在收件箱重试");
    const learn = config.memory && config.learnFromDrafts !== false && Boolean(record.ownerProfile);
    const reads = learn ? new DraftReads(record.cwd, roots) : undefined;
    const capture: DraftCapture | undefined = reads && {
      observe: (event) => reads.observe(event),
      complete: (id, patch, basis) => {
        const candidate = reads.candidate(basis);
        return candidate && patch.sessionPath ? dingtalkFinishDraft(id, patch, candidate, roots) : dingtalkInboxUpdate(id, patch);
      },
    };
    const progressOnly = route?.action === "progress";
    const statusOnly = progressOnly || route?.action === "review";
    // 权限完全尊重群绑定配置：配了「全部工具」就不暗中降级锁只读；仅只读群或独立空会话规划阶段才挂只读守卫。
    const readonly = planning || binding.permission !== "full";
    const work = memory?.work ?? [];
    const allowIgnore = config.junkFilter !== false;
    // 规范进系统提示；用户消息只有这一条 @ 的数据。
    const systemPrompt = buildDraftSystemPrompt({
      group: record.title,
      readonly,
      maxChars: config.maxReplyChars,
      learn,
      ignore: allowIgnore,
      allowGroupClarify: binding.allowGroupClarify,
      persona: memory?.persona,
      workflows: statusOnly ? undefined : memory?.workflows,
    });
    const prompt = buildDraftMessage({
      sender: record.sender,
      text: record.text,
      quoted: memory?.quoted ?? "",
      teamFacts: memory?.teamFacts,
      repoBranches: memory?.repoBranches,
      awaitingPlans: statusOnly ? undefined : memory?.awaitingPlans,
      lastError: memory?.lastError,
      historyReviews: memory?.historyReviews,
      context: memory?.context ?? [],
      thread: memory?.thread,
      personal: memory?.personal,
      lessons: memory?.lessons,
      memories: memory?.replies,
      facts: memory?.facts,
      work,
      openWork: memory?.openWork,
      publications: progressOnly ? undefined : memory?.publications,
      workflows: statusOnly ? undefined : memory?.workflows,
    });
    const guidance = route?.action === "progress"
      ? "本轮是查询已引用开发任务的进展。只根据台账中标为「被引用任务」的条目回答。缺少对应证据时说明无法确认。"
      : route?.action === "review" ? "本轮先回答能核实的问题。要求继续开发、数据不全或目标有歧义时，输出 owner_review。" : "";
    const readRoots = [...new Set((attachments?.files ?? []).map((f) => f.path.replace(/[\\/][^\\/]+$/, "")).filter(Boolean))];
    const liveActiveSection = formatLiveActiveSessionsForPrompt(record.ownerProfile ?? "", record.id);
    const preferredSessionPath = planning || isSessionPathBusy(binding.sessionPath ?? "") ? "" : binding.sessionPath ?? "";
    return {
      // 群的长期会话空闲时可复用；若此刻正被另一条消息占用，则自动开全新独立会话并发起草分析，绝不排队阻塞。
      // 同时带入跨群所有正在运行的钉钉会话实时进展，让 agent 对全局进行中任务一目了然。
      target: { cwd: record.cwd, sessionPath: preferredSessionPath, provider: config.sessionProvider, modelId: config.sessionModel, thinkingLevel: config.sessionThinkingLevel, readonly, ...(readRoots.length > 0 && { readRoots }), bindingId: binding.id },
      allowIgnore,
      allowGroupClarify: Boolean(binding.allowGroupClarify),
      // 普通起草会话只注入精简 routingHint（避免把最多 10,000 字的完整开发步骤塞进每轮只读起草系统提示）；完整步骤留给开发与岗位阶段会话。
      systemPrompt: withEvolvedRoutingHints([systemPrompt, guidance].filter(Boolean).join("\n\n"), memory?.evolvedSkills),
      prompt: [prompt, liveActiveSection, ...(attachments?.lines ?? []), attachmentSection(attachments?.files), attachments?.notice].filter(Boolean).join("\n\n"),
      images: attachments?.images,
      capture,
      work,
      notes: [
        ...(route?.action === "review" ? [route.reason] : []),
        ...(memory?.teamFacts?.length ? [`带入 ${memory.teamFacts.length} 条本群动态事实与术语映射`] : []),
        ...(memory?.repoBranches?.length ? [`带入 ${memory.repoBranches.length} 个仓库的真实分支清单`] : []),
        ...(memory?.awaitingPlans?.length ? [`关联 ${memory.awaitingPlans.length} 项待确认排查方案`] : []),
        ...(work.length ? [`带入本群最近 ${work.length} 项工作（分支、状态、进度）`] : []),
        ...(memory?.openWork?.length ? [`带入其他群 ${memory.openWork.length} 项未完结任务`] : []),
        ...(memory?.notes ?? []),
        ...(attachments?.notes ?? []),
        ...(memory?.lessons?.length ? [`参考了 ${memory.lessons.length} 条当前项目文件支持的排查线索`] : []),
        ...(memory?.thread?.length ? [`续接同一需求的 ${memory.thread.length} 条消息`] : []),
        ...(memory?.personal?.length ? [`带入 ${memory.personal.length} 条个人经验`] : []),
        ...(memory?.facts.length ? [`找到 ${memory.facts.length} 条 Hindsight 记忆`]
          : memory?.replies.length ? [`找到 ${memory.replies.length} 条本群的历史问答`] : []),
      ],
    };
  },
  async autoSendBlocker(record) {
    if (record.assignment && !record.assignment.autoSend) return "流程结果需要走完并由你确认后发送";
    const config = await loadConfig();
    return autoSendBlocker(config, bindingOf(config, record), record);
  },
  async settle(record, assistant: PiMessage | undefined) {
    const work = record.assignment;
    if (!work) throw new Error("这不是流程任务");
    if (assistant?.stopReason !== "stop") {
      const error = assistant?.errorMessage || "岗位这一轮没有完成，请在会话里查看";
      return dingtalkInboxUpdate(record.id, { expectedDraftRun: record.draftRun, status: "needs_you", needsHuman: true, orbitOnly: true, draft: "", error });
    }
    const text = messagePlainText(assistant);
    const question = stageQuestion(text);
    // 岗位要本人补充：Rust 记为等补充；否则作为本阶段结果推进。
    return dingtalkEmployee<DingtalkRecord>(await employeeScope(record), { op: "commit", id: record.id, run: record.draftRun ?? "", cursor: work.cursor, text: question ? "" : text, question });
  },
  // 发完顺手看一眼：这个群的账本比上次整理时多了 20 条，就让 agent 过一遍。
  async afterSend(record, run) {
    const config = await loadConfig().catch(() => null);
    const binding = config && config.memory ? bindingOf(config, record) : undefined;
    if (binding) await curateBindingMemory(binding, (turn) => run({ ...turn, provider: config?.sessionProvider, modelId: config?.sessionModel, thinkingLevel: config?.sessionThinkingLevel }), {});
  },
  openPanel: () => useWorkspace.getState().set({ panel: "dingtalk" }),
  placeOf: (record) => record.title || "钉钉群",
};

async function subscribe(onChange: () => void, onMessage: () => void) {
  const [offChanged, offMessage] = await Promise.all([subscribeDingtalkChanged(onChange), subscribeDingtalkMessage(onMessage)]);
  return () => {
    offChanged();
    offMessage();
  };
}

export function useDingtalkBridge() {
  const runtimeTarget = useWorkspace((state) => state.runtimeTarget);
  const runtime = useMemo(() => new ChannelRuntime(dingtalkDraftAdapter), []);
  useEffect(() => {
    if (runtimeTarget !== "desktop") return;
    return installDingtalkReplyBridge(dingtalkDraftAdapter.openPanel, () => runtime.notify());
  }, [runtime, runtimeTarget]);
  useChannelBridge(runtime, dingtalkDraftAdapter, subscribe);
}
