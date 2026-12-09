import { useEffect, useMemo } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useWorkspace } from "../../lib/store";
import {
  DINGTALK_INBOX_KEY,
  DINGTALK_EVOLUTION_KEY,
  DINGTALK_STATUS_KEY,
  dingtalkBindingSession,
  dingtalkEmployee,
  dingtalkEmployeeTick,
  dingtalkFinishDraft,
  dingtalkInbox,
  dingtalkInboxUpdate,
  dingtalkMemoryRecall,
  dingtalkSend,
  dingtalkSendFiles,
  dingtalkStatus,
  subscribeDingtalkChanged,
  subscribeDingtalkMessage,
  type DingtalkBinding,
  type DingtalkConfig,
  type DingtalkRecord,
  type DingtalkStageBrief,
  dingtalkTaskRoute,
} from "../../lib/dingtalk";
import { ChannelRuntime, extraRootsOf, useChannelBridge, type ChannelAdapter, type DraftCapture } from "../channels/channelRuntime";
import { messagePlainText, type PiMessage } from "../../lib/protocol";
import { employeeScope } from "./employeeScope";
import { developRequest } from "./model/autoDevelopment";
import { DraftReads } from "./model/learning";
import { autoSendBlocker, bindingOf, buildDraftMessage, buildDraftSystemPrompt, isChangeExplanationRequest, isRetrospectiveRequest } from "./model/draft";
import { buildStagePrompt, buildStageSystemPrompt, stageQuestion } from "./model/employee";
import { curateBindingMemory } from "./model/curateMemory";
import { attachmentSection, loadInboundAttachments } from "./model/inboundAttachments";
import { reviewDingtalkSkill, withEvolvedSkills } from "./model/skillEvolution";

async function loadConfig(): Promise<DingtalkConfig> {
  return (await dingtalkStatus()).config;
}

/** 流程任务的一个阶段：向 Rust 要这一阶段的岗位、任务、可见资料和上游结果，再拼两层提示。不设时限，只看会话状态。 */
async function prepareStage(record: DingtalkRecord, binding: DingtalkBinding, config: DingtalkConfig) {
  const brief = await dingtalkEmployee<DingtalkStageBrief>(await employeeScope(record), { op: "next", id: record.id, run: record.draftRun ?? "" });
  const readonly = binding.permission !== "full";
  const [memory, attachments] = await Promise.all([
    dingtalkMemoryRecall(record.id, extraRootsOf(record.cwd)).catch(() => null),
    loadInboundAttachments(record),
  ]);
  return {
    // 每个阶段一个新会话：隔离上游上下文，资料和上游结果由提示显式带入。
    target: { cwd: record.cwd, sessionPath: "", provider: config.sessionProvider, readonly, bindingId: binding.id },
    systemPrompt: withEvolvedSkills(buildStageSystemPrompt(brief, record.title, { readonly, maxChars: config.maxReplyChars }), memory?.evolvedSkills),
    prompt: [buildStagePrompt(brief, memory?.context), ...(attachments?.lines ?? []), attachmentSection(attachments?.files), attachments?.notice].filter(Boolean).join("\n\n"),
    images: attachments?.images,
    notes: [
      `流程「${brief.flow}」阶段 ${brief.cursor + 1}/${brief.total}「${brief.stage.title}」· 岗位「${brief.worker.name}」`,
      ...(brief.references.length ? [`带入 ${brief.references.length} 份资料`] : []),
      ...(memory?.notes ?? []),
      ...(attachments?.notes ?? []),
    ],
  };
}

export const dingtalkDraftAdapter: ChannelAdapter = {
  source: "dingtalk",
  statusKey: DINGTALK_STATUS_KEY,
  inboxKey: DINGTALK_INBOX_KEY,
  inbox: dingtalkInbox,
  update: dingtalkInboxUpdate,
  send: dingtalkSend,
  sendFiles: dingtalkSendFiles,
  develop: developRequest,
  async routeTask(record) {
    if (!record.assignment && isRetrospectiveRequest(record.text)) return { action: "retrospective" };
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
    const retrospective = route?.action === "retrospective";
    const explainChanges = retrospective && isChangeExplanationRequest(record.text);
    const [memory, attachments] = await Promise.all([
      (explainChanges ? dingtalkMemoryRecall(record.id, roots, record.draftRun) : dingtalkMemoryRecall(record.id, roots)).catch(() => null),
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
    const statusOnly = progressOnly || retrospective || route?.action === "review";
    const readonly = statusOnly || planning || binding.permission !== "full";
    const work = memory?.work ?? [];
    const allowIgnore = config.junkFilter !== false;
    // 规范进系统提示；用户消息只有这一条 @ 的数据。
    const systemPrompt = buildDraftSystemPrompt({ group: record.title, readonly, maxChars: config.maxReplyChars, learn, ignore: allowIgnore, persona: memory?.persona, workflows: statusOnly ? undefined : memory?.workflows });
    const prompt = buildDraftMessage({
      sender: record.sender,
      text: record.text,
      quoted: memory?.quoted ?? "",
      historyReviews: memory?.historyReviews,
      context: memory?.context ?? [],
      thread: memory?.thread,
      personal: memory?.personal,
      lessons: memory?.lessons,
      memories: memory?.replies,
      facts: memory?.facts,
      work,
      changeReview: explainChanges ? memory?.changeReview ?? "这次未能读取 Git 差异。只说明可核实的信息。" : undefined,
      publications: progressOnly || retrospective ? undefined : memory?.publications,
      workflows: statusOnly ? undefined : memory?.workflows,
    });
    const guidance = route?.action === "progress"
      ? "本轮是查询已引用开发任务的进展。只根据台账中标为「被引用任务」的条目回答。缺少对应证据时说明无法确认。"
      : retrospective ? "这轮只做复盘与经验整理。回答改动、验证结果和可复用方法，只写 answer 或 owner_review。讲解文件时用【本轮核对的 Git 改动】为依据，区分已读到差异和只有文件名的情况。引用的源码是依据，经验由 Orbit 记录。不要承诺改项目、追加测试或更新 MR。"
      : route?.action === "review" ? "本轮先回答能核实的问题。要求继续开发、数据不全或目标有歧义时，输出 owner_review。" : "";
    return {
      // 一个群一个长期会话：每条 @ 都接着它起草，所以数字员工记得之前群里让它做过什么。
      // 本群最近的工作（分支、状态、进度）由 Rust 按作用域选取，补上会话里没有的开发进度。
      target: { cwd: record.cwd, sessionPath: planning ? "" : binding.sessionPath ?? "", provider: config.sessionProvider, readonly, singleTurnGuard: statusOnly && binding.permission === "full", bindingId: binding.id },
      allowIgnore,
      systemPrompt: planning ? systemPrompt : withEvolvedSkills([systemPrompt, guidance].filter(Boolean).join("\n\n"), memory?.evolvedSkills),
      prompt: [prompt, ...(attachments?.lines ?? []), attachmentSection(attachments?.files), attachments?.notice].filter(Boolean).join("\n\n"),
      images: attachments?.images,
      capture,
      notes: [
        ...(route?.action === "review" ? [route.reason] : []),
        ...(work.length ? [`带入本群最近 ${work.length} 项工作（分支、状态、进度）`] : []),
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
    if (record.assignment) return "流程结果需要走完并由你确认后发送";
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
    if (binding) await curateBindingMemory(binding, (turn) => run({ ...turn, provider: config?.sessionProvider }), {});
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

/** 到点的计划由网页端定时催一下；Rust 启动和改配置时也会自己跑。 */
function useEmployeeTick(enabled: boolean) {
  const queryClient = useQueryClient();
  useEffect(() => {
    if (!enabled) return;
    const tick = () => void dingtalkEmployeeTick().then((launched) => {
      if (launched > 0) void queryClient.invalidateQueries({ queryKey: DINGTALK_INBOX_KEY });
    }).catch(() => undefined);
    void tick();
    const timer = window.setInterval(tick, 30_000);
    return () => window.clearInterval(timer);
  }, [enabled, queryClient]);
}

export function useDingtalkBridge() {
  const runtime = useMemo(() => new ChannelRuntime(dingtalkDraftAdapter), []);
  const desktop = useWorkspace((state) => state.runtimeTarget === "desktop");
  useEmployeeTick(desktop);
  const queryClient = useQueryClient();
  useEffect(() => {
    if (!desktop) return;
    const tick = () => {
      void reviewDingtalkSkill()
        .then((reviewed) => {
          if (reviewed) void queryClient.invalidateQueries({ queryKey: DINGTALK_EVOLUTION_KEY });
        })
        .catch(() => void queryClient.invalidateQueries({ queryKey: DINGTALK_EVOLUTION_KEY }));
    };
    void tick();
    const timer = window.setInterval(tick, 30_000);
    return () => window.clearInterval(timer);
  }, [desktop, queryClient]);
  useChannelBridge(runtime, dingtalkDraftAdapter, subscribe);
}
