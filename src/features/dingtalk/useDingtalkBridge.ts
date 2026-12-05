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
import { autoSendBlocker, bindingOf, buildDraftPrompt } from "./model/draft";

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
    const prompt = buildDraftPrompt({
      title: record.title,
      sender: record.sender,
      text: record.text,
      quoted: record.quoted,
      context: memory?.context ?? [],
      thread: memory?.thread,
      personal: memory?.personal,
      lessons: memory?.lessons,
      learn,
      memories: memory?.replies,
      facts: memory?.facts,
      readonly,
      maxChars: config.maxReplyChars,
    });
    return {
      // 每条 @ 开一个起草会话。引用过的需求和长期记忆由 Rust 按作用域选取。
      target: { cwd: record.cwd, sessionPath: "", readonly, bindingId: binding.id },
      prompt,
      capture,
      notes: [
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
