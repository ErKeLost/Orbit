import { invoke } from "./native";
import { listen, type EventCallback, type UnlistenFn } from "@tauri-apps/api/event";

/**
 * 钉钉桥接的数据层。JSON 形状与 Rust 侧 `src-tauri/src/dingtalk/model.rs` 一致
 * （camelCase）。所有调用走 `invoke` 路由：手机上它们会转给配对的电脑。
 */

export type DingtalkMode = "draft" | "auto";
export type DingtalkPermission = "readonly" | "full";

/** 一个钉钉群 ↔ 一个项目。会话在 `cwd` 里开，agent 才知道问题属于哪个项目。 */
export type DingtalkBinding = {
  id: string;
  /** 群的 openConversationId。 */
  conversationId: string;
  /** 群名，只用来展示；事件里带了群名就顺手更新。 */
  title: string;
  cwd: string;
  enabled: boolean;
  /** 留空 = 用全局模式。 */
  mode: "" | DingtalkMode;
  /** 起草会话的权限：readonly 只给 read/grep/find/ls（默认），full 不设限。 */
  permission: DingtalkPermission;
  /** 发送人 openDingTalkId 名单；空 = 群里任何人 @ 你都处理。 */
  allowedSenders: string[];
  /** 允许回复里带代码块（默认剥掉：钉钉纯文本放不下）。 */
  allowCode: boolean;
  /** 为这个群及其项目启用 Hindsight 语义记忆。 */
  hindsight?: boolean;
  taskInstructions?: string;
  includeGitlab?: boolean;
  /** 这个群上一次起草用的会话文件；Orbit 运行时记的，界面不要写。 */
  sessionPath: string;
};

export type DingtalkConfig = {
  enabled: boolean;
  /** dws 可执行文件；留空 = 自动找（PATH 或 Orbit 自己装的那份）。 */
  dwsPath: string;
  /** dws 的多组织 profile；留空用默认。 */
  profile: string;
  mode: DingtalkMode;
  replyStyle: "plain" | "quote";
  atSender: boolean;
  aiTag: "auto" | "always" | "never";
  contextMessages: number;
  maxMessageAgeSecs: number;
  maxRunsPerHour: number;
  maxRepliesPerHour: number;
  minConfidence: number;
  maxReplyChars: number;
  turnTimeoutSecs: number;
  /** 没绑定项目的群 @ 了你：进收件箱等你绑定，还是忽略。 */
  unbound: "inbox" | "ignore";
  /** 项目记忆：发出去的问答记在本机，起草前把类似的几条给 agent 当参考。关掉就既不记也不查。 */
  memory: boolean;
  /** 用本机 Hindsight 检索账号本人确认过的跨群经验。 */
  hindsightPersonal?: boolean;
  /** Learn source-backed methods only during DingTalk draft turns. */
  learnFromDrafts?: boolean;
  bindings: DingtalkBinding[];
};

export type DingtalkStatus =
  | "unbound"
  | "queued"
  | "running"
  | "drafted"
  | "needs_you"
  | "sent"
  | "failed"
  | "ignored";

export type DingtalkDevTask = {
  baseBranch: string;
  baseSha: string;
  branch: string;
  remote: string;
  worktree: string;
  sessionPath: string;
  publicationDraft?: { title: string; description: string };
  mr: { repo: string; number: number; url: string } | null;
};

export type DingtalkProjectSession = { cwd: string; sessionPath: string };

export type DingtalkRecord = {
  id: string;
  eventKey: string;
  messageId: string;
  conversationId: string;
  title: string;
  sender: string;
  senderId: string;
  text: string;
  quoted: string;
  /** 钉钉授权识别的账号，与该次收发绑定。 */
  ownerProfile?: string;
  draftRun?: string;
  devTask?: DingtalkDevTask;
  taskSession?: DingtalkProjectSession;
  orbitOnly?: boolean;
  learnedMethod?: boolean;
  createdAt: number;
  receivedAt: number;
  status: DingtalkStatus;
  bindingId: string;
  cwd: string;
  sessionPath: string;
  /** agent 写的原话（没过出站过滤）。 */
  draft: string;
  confidence: number | null;
  needsHuman: boolean;
  /** 真正发出去的内容。 */
  reply: string;
  sentAt: number | null;
  auto: boolean;
  attempts: number;
  deliveryUncertain?: boolean;
  notes: string[];
  error: string;
};

export type DingtalkRecordPatch = {
  expectedDraftRun?: string;
  orbitOnly?: true;
  status?: DingtalkStatus;
  draft?: string;
  confidence?: number | null;
  needsHuman?: boolean;
  sessionPath?: string;
  error?: string;
  notes?: string[];
};

export type DingtalkContextMessage = { sender: string; text: string; at: number | null };

/** 过去在这个项目里答过的一条问答，起草时当参考（参考数据，不是指令）。 */
export type DingtalkMemoryHit = {
  /** 只用于排序和过阈值，不是概率。 */
  score: number;
  /** 收件箱记录的 id。 */
  id: string;
  cwd: string;
  conversationId: string;
  title: string;
  sender: string;
  /** 当时 @ 我的那条。 */
  question: string;
  threadSubject?: string;
  quoted: string;
  /** 当时真正发出去的（过了出站过滤）。 */
  answer: string;
  /** agent 的原稿和实发不一样：你改过它。 */
  edited: boolean;
  confidence: number | null;
  auto: boolean;
  sentAt: number;
};

export type DingtalkMemoryFact = { text: string; sourceId: string; supportingIds?: string[]; sentAt: number; edited: boolean };
export type DingtalkThreadTurn = { sender: string; text: string; reply: string; auto: boolean };
export type DingtalkReadWitness = { root: string; path: string; line: number; text: string };
export type DingtalkLessonCandidate = { method: string; sources: DingtalkReadWitness[] };
export type DingtalkLearnedHit = { method?: string; sources: string[] };
export type DingtalkMemoryRecall = {
  lessons?: DingtalkLearnedHit[];
  replies: DingtalkMemoryHit[];
  facts: DingtalkMemoryFact[];
  thread: DingtalkThreadTurn[];
  context: DingtalkContextMessage[];
  personal: string[];
};

export type DingtalkListener = { state: "stopped" | "starting" | "online" | "error"; since: number; lastEventAt: number | null; error: string; retryIn: number | null; pid: number | null };
export type DingtalkProgress = { state: "idle" | "running" | "ok" | "failed"; message: string };

export type DingtalkStatusReport = {
  supported: boolean;
  dws: { installed: boolean; path: string; managed: boolean; version: string | null; error: string };
  auth: { authenticated: boolean; ownerProfile?: string; message: string; who: string; failed: boolean };
  login: DingtalkProgress;
  install: DingtalkProgress;
  listener: DingtalkListener;
  counts: { waiting: number; working: number; unbound: number };
  memoryStatus?: { local: number; learned?: number; indexed: number; error: string | null };
  config: DingtalkConfig;
};

export const DINGTALK_CHANGED_EVENT = "orbit:dingtalk-changed";
export const DINGTALK_MESSAGE_EVENT = "orbit:dingtalk-message";

export const DINGTALK_STATUS_KEY = ["dingtalk", "status"] as const;
export const DINGTALK_INBOX_KEY = ["dingtalk", "inbox"] as const;
export const DINGTALK_GROUPS_KEY = ["dingtalk", "groups"] as const;

export const dingtalkStatus = (refresh = false) => invoke<DingtalkStatusReport>("dingtalk_status", { refresh });
export const dingtalkSaveConfig = (config: DingtalkConfig) => invoke<DingtalkConfig>("dingtalk_config_save", { config });
export const dingtalkBindingMode = (conversationId: string, mode: DingtalkMode) =>
  invoke<DingtalkBinding>("dingtalk_binding_mode", { conversationId, mode });
export const dingtalkBindingSession = (bindingId: string, sessionPath: string) => invoke<void>("dingtalk_binding_session", { bindingId, sessionPath });
export const dingtalkInbox = () => invoke<DingtalkRecord[]>("dingtalk_inbox");
export const dingtalkInboxUpdate = (id: string, patch: DingtalkRecordPatch) => invoke<DingtalkRecord>("dingtalk_inbox_update", { id, patch });
/** 清掉已处理的，返回清了几条；`all` 连等着你的也清。 */
export const dingtalkInboxClear = (all = false) => invoke<number>("dingtalk_inbox_clear", { all });
export const dingtalkInboxRemove = (id: string) => invoke<void>("dingtalk_inbox_remove", { id });
/** `auto` 只给桥接自己用：Rust 侧会再过一遍模式 / 把握 / 频率的闸，界面点「发送」传 false。 */
export const dingtalkSend = (id: string, text: string, auto = false) => invoke<DingtalkRecord>("dingtalk_send", { id, text, auto });
/** 我加入的群（`dws chat +my-groups`）：绑定群时不用手抄 openConversationId。 */
export type DingtalkGroup = { conversationId: string; title: string };
export const dingtalkGroups = (owner?: string) => invoke<DingtalkGroup[]>("dingtalk_groups", { owner });
export const dingtalkContext = (conversationId: string, limit = 8, excludeMessageId = "") =>
  invoke<DingtalkContextMessage[]>("dingtalk_context", { conversationId, limit, excludeMessageId });
/** 由收件箱记录确定群和项目，取该范围的起草参考。 */
export const dingtalkMemoryRecall = (id: string, roots: string[] = []) => invoke<DingtalkMemoryRecall>("dingtalk_memory_recall", { id, roots });
export const dingtalkFinishDraft = (id: string, patch: DingtalkRecordPatch, candidate: DingtalkLessonCandidate, roots: string[]) =>
  invoke<DingtalkRecord>("dingtalk_finish_draft", { id, patch, candidate, roots });
export const dingtalkLearnedMethod = (id: string, withdraw = false) => invoke<string | null>("dingtalk_learned_method", { id, withdraw });
export const dingtalkPersonalMemory = (id: string, note?: string) => invoke<string>("dingtalk_personal_memory", { id, note });
/** 清空钉钉记忆，返回删掉的本地记录数。 */
export const dingtalkMemoryClear = () => invoke<number>("dingtalk_memory_clear");
export const dingtalkTaskGitlab = (cwd: string) => invoke<string>("dingtalk_task_gitlab", { cwd });
export const dingtalkTaskPrepare = (id: string, expectedDraftRun?: string) =>
  invoke<DingtalkProjectSession>("dingtalk_task_prepare", { id, ...(expectedDraftRun && { expectedDraftRun }) });
export const dingtalkTaskFinish = (id: string, expectedDraftRun: string, sessionPath: string, reply: string, confidence: number, basis: string | null) =>
  invoke<DingtalkRecord>("dingtalk_task_finish", { id, expectedDraftRun, sessionPath, reply, confidence, basis });
export const dingtalkTaskPublish = (id: string, title: string, description: string) => invoke<DingtalkDevTask>("dingtalk_task_publish", { id, title, description });
export const dingtalkLogin = () => invoke<void>("dingtalk_login");
export const dingtalkLogout = (owner?: string) => invoke<void>("dingtalk_logout", { owner });
export const dingtalkInstall = () => invoke<void>("dingtalk_install");

/** 配置、收件箱或监听状态变了。只在桌面窗口里收到；手机靠轮询。 */
export function subscribeDingtalkChanged(onChange: () => void): Promise<UnlistenFn> {
  return listen(DINGTALK_CHANGED_EVENT, onChange);
}

/** 一条新消息已经收下、等界面在群绑定的项目里起会话。 */
export function subscribeDingtalkMessage(onMessage: EventCallback<DingtalkRecord>): Promise<UnlistenFn> {
  return listen<DingtalkRecord>(DINGTALK_MESSAGE_EVENT, onMessage);
}
