import { invoke } from "./native";
import { listen, type EventCallback, type UnlistenFn } from "@tauri-apps/api/event";
import type { DingtalkRecord, DingtalkRecordPatch, DingtalkStatus } from "./dingtalk";

/**
 * 抖音频道的数据层。JSON 形状与 Rust 侧 `src-tauri/src/douyin/` 一致（camelCase）。
 * 收件箱记录和钉钉共用一个形状（`channels::Record`）：`conversationId` 是作品 ID，
 * `messageId` 是评论 ID，`sender` 是评论人。
 */

export type DouyinVideoBinding = {
  id: string;
  /** 作品 ID（数字字符串）。 */
  itemId: string;
  title: string;
  cwd: string;
  enabled: boolean;
  /** 这条作品上一次起草用的会话文件；Orbit 运行时记的，界面不要写。 */
  sessionPath: string;
};

export type DouyinConfig = {
  enabled: boolean;
  /** douyin-open-cli 的路径；留空 = 自动找（Orbit 自己装的那份 → ~/.local/bin → PATH）。 */
  cliPath: string;
  /** 没绑定项目的作品在哪起草：放文案、人设、素材的目录。 */
  workspace: string;
  pollIntervalSecs: number;
  /** `all` = 最近几条作品都看；`bound` = 只看绑定了项目的。 */
  watch: "all" | "bound";
  recentVideos: number;
  mode: "draft" | "auto";
  minConfidence: number;
  maxReplyChars: number;
  maxRunsPerHour: number;
  maxRepliesPerHour: number;
  maxCommentAgeSecs: number;
  /** 你是谁、用什么口吻说话。 */
  persona: string;
  bindings: DouyinVideoBinding[];
};

export type DouyinRecord = DingtalkRecord & { source: "douyin" };
export type DouyinRecordPatch = DingtalkRecordPatch;
export type DouyinStatus = DingtalkStatus;

export type DouyinVideo = { itemId: string; title: string; createdAt: number };
export type DouyinDraftContext = { itemId: string; videoTitle: string; videoText: string; replies: { sender: string; text: string; at: number | null }[] };
export type DouyinProgress = { state: "idle" | "running" | "ok" | "failed"; message: string };
export type DouyinLogin = DouyinProgress & { qrPng: string; verificationUrl: string };
export type DouyinPoller = { state: "stopped" | "idle" | "polling" | "error"; since: number; lastPollAt: number | null; error: string; nextPollAt: number | null };

export type DouyinStatusReport = {
  supported: boolean;
  cli: { installed: boolean; path: string; managed: boolean; version: string | null; error: string };
  auth: { loggedIn: boolean; credentialStatus: string; openId: string; missingScopes: string[]; canReply: boolean; canPublish: boolean; message: string; failed: boolean };
  login: DouyinLogin;
  install: DouyinProgress;
  poller: DouyinPoller;
  recent: DouyinVideo[];
  counts: { waiting: number; working: number };
  config: DouyinConfig;
};

export const DOUYIN_STATUS_KEY = ["douyin", "status"] as const;
export const DOUYIN_INBOX_KEY = ["douyin", "inbox"] as const;
export const DOUYIN_VIDEOS_KEY = ["douyin", "videos"] as const;

export const DOUYIN_CHANGED_EVENT = "orbit:douyin-changed";
export const DOUYIN_MESSAGE_EVENT = "orbit:douyin-message";

export const douyinStatus = (refresh = false) => invoke<DouyinStatusReport>("douyin_status", { refresh });
export const douyinSaveConfig = (config: DouyinConfig) => invoke<DouyinConfig>("douyin_config_save", { config });
export const douyinBindingSession = (bindingId: string, sessionPath: string) => invoke<void>("douyin_binding_session", { bindingId, sessionPath });
export const douyinInbox = () => invoke<DouyinRecord[]>("douyin_inbox");
export const douyinInboxUpdate = (id: string, patch: DouyinRecordPatch) => invoke<DouyinRecord>("douyin_inbox_update", { id, patch });
export const douyinInboxClear = (all = false) => invoke<number>("douyin_inbox_clear", { all });
export const douyinInboxRemove = (id: string) => invoke<void>("douyin_inbox_remove", { id });
/** `auto` 只给桥接自己用：Rust 侧会再过一遍模式 / 把握 / 频率的闸。 */
export const douyinSend = (id: string, text: string, auto = false) => invoke<DouyinRecord>("douyin_send", { id, text, auto });
export const douyinContext = (id: string) => invoke<DouyinDraftContext>("douyin_context", { id });
export const douyinVideos = () => invoke<DouyinVideo[]>("douyin_videos");
/** 立刻拉一轮评论，返回收下几条。 */
export const douyinPollNow = () => invoke<number>("douyin_poll_now");
/** 开始扫码登录；二维码在状态的 `login.qrPng`（base64 PNG）。 */
export const douyinLogin = () => invoke<void>("douyin_login");
export const douyinLogout = () => invoke<void>("douyin_logout");
export const douyinInstall = () => invoke<void>("douyin_install");

export function subscribeDouyinChanged(onChange: () => void): Promise<UnlistenFn> {
  return listen(DOUYIN_CHANGED_EVENT, onChange);
}

export function subscribeDouyinMessage(onMessage: EventCallback<DouyinRecord>): Promise<UnlistenFn> {
  return listen<DouyinRecord>(DOUYIN_MESSAGE_EVENT, onMessage);
}
