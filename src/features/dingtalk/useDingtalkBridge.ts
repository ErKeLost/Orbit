import { useMemo } from "react";
import { useWorkspace } from "../../lib/store";
import {
  DINGTALK_INBOX_KEY,
  DINGTALK_STATUS_KEY,
  dingtalkBindingSession,
  dingtalkFinishDraft,
  dingtalkInbox,
  dingtalkInboxUpdate,
  dingtalkMemoryRecall,
  dingtalkSend,
  dingtalkStatus,
  subscribeDingtalkChanged,
  subscribeDingtalkMessage,
  type DingtalkConfig,
} from "../../lib/dingtalk";
import { ChannelRuntime, extraRootsOf, useChannelBridge, type ChannelAdapter, type DraftCapture } from "../channels/channelRuntime";
import { developRequest } from "./model/autoDevelopment";
import { DraftReads } from "./model/learning";
import { autoSendBlocker, bindingOf, buildDraftMessage, buildDraftSystemPrompt } from "./model/draft";
import { bindingSkills } from "./model/taskWorkspace";
import { curateBindingMemory } from "./model/curateMemory";

async function loadConfig(): Promise<DingtalkConfig> {
  return (await dingtalkStatus()).config;
}

export const dingtalkDraftAdapter: ChannelAdapter = {
  source: "dingtalk",
  statusKey: DINGTALK_STATUS_KEY,
  inboxKey: DINGTALK_INBOX_KEY,
  inbox: dingtalkInbox,
  update: dingtalkInboxUpdate,
  send: dingtalkSend,
  develop: developRequest,
  bindingSession: dingtalkBindingSession,
  async prepare(record) {
    const config = await loadConfig();
    const binding = bindingOf(config, record);
    if (!binding?.enabled || binding.conversationId !== record.conversationId || binding.cwd !== record.cwd) {
      throw new Error("这条消息的群或项目绑定已变更");
    }

    const roots = extraRootsOf(record.cwd);
    const memory = await dingtalkMemoryRecall(record.id, roots).catch(() => null);
    const learn = config.memory && config.learnFromDrafts !== false && Boolean(record.ownerProfile);
    const reads = learn ? new DraftReads(record.cwd, roots) : undefined;
    const capture: DraftCapture | undefined = reads && {
      observe: (event) => reads.observe(event),
      complete: (id, patch, basis) => {
        const candidate = reads.candidate(basis);
        return candidate && patch.sessionPath ? dingtalkFinishDraft(id, patch, candidate, roots) : dingtalkInboxUpdate(id, patch);
      },
    };
    const readonly = binding.permission !== "full";
    // 勾选的技能：起草的系统提示带名字、说明和给起草看的三节；完整内容由开发会话按路径读。
    const { names: skillNames, skills } = await bindingSkills(binding, config, roots, record.cwd);
    const work = memory?.work ?? [];
    // 规范进系统提示；用户消息只有这一条 @ 的数据。
    const systemPrompt = buildDraftSystemPrompt({ group: record.title, readonly, maxChars: config.maxReplyChars, learn, ignore: config.junkFilter !== false, skills });
    const prompt = buildDraftMessage({
      sender: record.sender,
      text: record.text,
      quoted: record.quoted,
      context: memory?.context ?? [],
      thread: memory?.thread,
      personal: memory?.personal,
      lessons: memory?.lessons,
      memories: memory?.replies,
      facts: memory?.facts,
      work,
    });
    const missing = skillNames.filter((name) => !skills.some((skill) => skill.name === name));
    return {
      // 一个群一个长期会话：每条 @ 都接着它起草，所以数字员工记得之前群里让它做过什么。
      // 本群最近的工作（分支、状态、进度）由 Rust 按作用域选取，补上会话里没有的开发进度。
      target: { cwd: record.cwd, sessionPath: binding.sessionPath ?? "", readonly, bindingId: binding.id },
      systemPrompt,
      prompt,
      capture,
      notes: [
        ...(skills.length ? [`按技能 ${skills.map((skill) => skill.name).join("、")} 处理`] : []),
        ...(missing.length ? [`技能 ${missing.join("、")} 在这台电脑的技能目录里找不到，已跳过`] : []),
        ...(work.length ? [`带入本群最近 ${work.length} 项工作（分支、状态、进度）`] : []),
        ...(memory?.notes ?? []),
        ...(memory?.lessons?.length ? [`参考了 ${memory.lessons.length} 条当前项目文件支持的排查线索`] : []),
        ...(memory?.thread?.length ? [`续接同一需求的 ${memory.thread.length} 条消息`] : []),
        ...(memory?.personal?.length ? [`带入 ${memory.personal.length} 条个人经验`] : []),
        ...(memory?.facts.length ? [`找到 ${memory.facts.length} 条 Hindsight 记忆`]
          : memory?.replies.length ? [`找到 ${memory.replies.length} 条本群的历史问答`] : []),
      ],
      timeoutSecs: config.turnTimeoutSecs,
    };
  },
  async autoSendBlocker(record) {
    const config = await loadConfig();
    return autoSendBlocker(config, bindingOf(config, record), record);
  },
  // 发完顺手看一眼：这个群的账本比上次整理时多了 20 条，就让 agent 过一遍。
  async afterSend(record, run) {
    const config = await loadConfig().catch(() => null);
    const binding = config && config.memory ? bindingOf(config, record) : undefined;
    if (binding) await curateBindingMemory(binding, run, {});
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
  const runtime = useMemo(() => new ChannelRuntime(dingtalkDraftAdapter), []);
  useChannelBridge(runtime, dingtalkDraftAdapter, subscribe);
}
