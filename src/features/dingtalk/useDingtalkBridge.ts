import { useMemo } from "react";
import { useWorkspace } from "../../lib/store";
import {
  DINGTALK_INBOX_KEY,
  DINGTALK_STATUS_KEY,
  dingtalkBindingSession,
  dingtalkContext,
  dingtalkInbox,
  dingtalkInboxUpdate,
  dingtalkMemoryRecall,
  dingtalkSend,
  dingtalkStatus,
  subscribeDingtalkChanged,
  subscribeDingtalkMessage,
  type DingtalkConfig,
} from "../../lib/dingtalk";
import { ChannelRuntime, useChannelBridge, type ChannelAdapter } from "../channels/channelRuntime";
import { autoSendBlocker, bindingOf, buildDraftPrompt } from "./model/draft";

let latestConfig: DingtalkConfig | null = null;

async function loadConfig(): Promise<DingtalkConfig> {
  try {
    latestConfig = (await dingtalkStatus()).config;
    return latestConfig;
  } catch (error) {
    if (latestConfig) return latestConfig;
    throw error;
  }
}

const adapter: ChannelAdapter = {
  source: "dingtalk",
  statusKey: DINGTALK_STATUS_KEY,
  inboxKey: DINGTALK_INBOX_KEY,
  inbox: dingtalkInbox,
  update: dingtalkInboxUpdate,
  send: dingtalkSend,
  bindingSession: dingtalkBindingSession,
  async prepare(record) {
    const config = await loadConfig();
    const binding = bindingOf(config, record);
    if (!binding?.enabled || binding.conversationId !== record.conversationId || binding.cwd !== record.cwd) {
      throw new Error("这条消息的群或项目绑定已变更");
    }

    const [context, memory] = await Promise.all([
      dingtalkContext(record.conversationId, config.contextMessages, record.messageId).catch(() => []),
      config.memory ? dingtalkMemoryRecall(record.id).catch(() => null) : null,
    ]);
    const readonly = binding.permission !== "full";
    const prompt = buildDraftPrompt({
      title: record.title,
      sender: record.sender,
      text: record.text,
      quoted: record.quoted,
      context,
      memories: memory?.replies,
      facts: memory?.facts,
      readonly,
      maxChars: config.maxReplyChars,
    });
    return {
      // 每条 @ 都开一个新会话，过去的问答通过项目记忆带进来。
      target: { cwd: record.cwd, sessionPath: "", readonly, bindingId: binding.id },
      prompt,
      notes: memory?.facts.length
        ? [`找到 ${memory.facts.length} 条 Hindsight 记忆`]
        : memory?.replies.length ? [`找到 ${memory.replies.length} 条本群的历史问答`] : [],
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
  const runtime = useMemo(() => new ChannelRuntime(adapter), []);
  useChannelBridge(runtime, adapter, subscribe);
}
