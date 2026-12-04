import { useMemo } from "react";
import { douyinBindingSession, douyinContext, douyinInbox, douyinInboxUpdate, douyinSend, douyinStatus, douyinPollNow, subscribeDouyinChanged, subscribeDouyinMessage, DOUYIN_INBOX_KEY, DOUYIN_STATUS_KEY, type DouyinConfig } from "../../lib/douyin";
import { useWorkspace } from "../../lib/store";
import { ChannelRuntime, useChannelBridge, type ChannelAdapter } from "../channels/channelRuntime";
import { autoSendBlocker, bindingOf, buildCommentPrompt } from "./model/draft";

let latestConfig: DouyinConfig | null = null;

/** 取一份新配置；拿不到就用上一份。 */
async function loadConfig(): Promise<DouyinConfig> {
  try {
    latestConfig = (await douyinStatus()).config;
  } catch (error) {
    if (!latestConfig) throw error;
  }
  return latestConfig!;
}

const adapter: ChannelAdapter = {
  source: "douyin",
  statusKey: DOUYIN_STATUS_KEY,
  inboxKey: DOUYIN_INBOX_KEY,
  inbox: douyinInbox,
  update: douyinInboxUpdate,
  send: douyinSend,
  bindingSession: douyinBindingSession,
  async prepare(record) {
    const [config, context] = await Promise.all([loadConfig(), douyinContext(record.id).catch(() => null)]);
    const binding = bindingOf(config, record);
    const target = {
      cwd: binding?.cwd || config.workspace || record.cwd,
      sessionPath: binding?.sessionPath || record.sessionPath || "",
      readonly: true,
      bindingId: binding?.id || "",
    };
    const prompt = buildCommentPrompt({
      videoTitle: context?.videoTitle || record.title,
      videoText: context?.videoText || "",
      replies: context?.replies ?? [],
      sender: record.sender,
      text: record.text,
      persona: config.persona,
      boundProject: binding ? binding.cwd.split("/").filter(Boolean).at(-1) || binding.cwd : "",
      readonly: true,
      maxChars: config.maxReplyChars,
    });
    return { target, prompt };
  },
  autoSendBlocker: async (record) => autoSendBlocker(await loadConfig(), record),
  openPanel: () => useWorkspace.getState().set({ panel: "douyin" }),
  placeOf: (record) => `作品「${record.title || "未命名"}」`,
};

async function subscribe(onChange: () => void, onMessage: () => void) {
  const [a, b] = await Promise.all([subscribeDouyinChanged(onChange), subscribeDouyinMessage(onMessage)]);
  return () => {
    a();
    b();
  };
}

/** 挂在 App 上一次：收下的评论在作品绑定的项目（或工作目录）里起会话起草。 */
export function useDouyinChannel() {
  const runtime = useMemo(() => new ChannelRuntime(adapter), []);
  useChannelBridge(runtime, adapter, subscribe);
}

export const douyinChannel = { pollNow: douyinPollNow };
