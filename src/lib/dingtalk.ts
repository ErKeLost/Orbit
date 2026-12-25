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
  /** 允许收到明确需求时启动开发会话，与答复的发送方式分别配置。 */
  allowAutoDevelop?: boolean;
  /** 起草会话的权限：readonly 只给 read/grep/find/ls（默认），full 不设限。 */
  permission: DingtalkPermission;
  /** 发送人 openDingTalkId 名单；空 = 群里任何人 @ 你都处理。 */
  allowedSenders: string[];
  /** 群内负责人/领导 openDingTalkId：允许跨人续做任务分支与更新发版事实。 */
  leadSenders?: string[];
  /** 允许同群协作者在原任务分支上追加修改。 */
  allowCollaboratorContinue?: boolean;
  /** 需求模糊或需先给方案拍板时，允许直接在群里回排查方案并等待确认。 */
  allowGroupClarify?: boolean;
  /** 允许回复里带代码块（默认剥掉：钉钉纯文本放不下）。 */
  allowCode: boolean;
  /** 为这个群及其项目启用 Hindsight 语义记忆。 */
  hindsight?: boolean;
  ownerComputer?: string;
  expectedOwnerComputer?: string;
  taskInstructions?: string;
  includeGitlab?: boolean;
  /** 这个群勾选的数字员工技能（Agent Skills 的 name）。不写 = 跟随全局默认；[] = 不用技能。 */
  skills?: string[];
  /** 开发会话为每个项目 root 切独立分支时用的基线分支，键是 root 路径。未设置时跟随该目录的当前提交。 */
  baseBranches?: Record<string, string>;
  /** 这个群上一次起草用的会话文件；Orbit 运行时记的，界面不要写。 */
  sessionPath: string;
};

/** 群绑定能勾选的一个数字员工技能：和 Pi 同一套目录规则找出来的 Agent Skill。 */
export type DingtalkSkill = {
  name: string;
  description: string;
  /** `SKILL.md` 的绝对路径，开发会话开工前先读它。 */
  path: string;
  /** 技能目录：正文里引用的 references/、assets/ 都相对它。 */
  dir: string;
  /** `project` 随项目仓库走；`user` 装在这台机器的用户目录里。 */
  scope: "project" | "user";
  /** 技能正文里给起草会话的三节（## 角色、## 判断…、## 回复格式），放进起草会话的系统提示。 */
  draft?: string;
};

/** 本群、本项目里最近做过或正在做的需求：新开的起草会话靠它知道「上一条在干什么」。 */
export type DingtalkWorkItem = {
  id: string;
  quoted?: boolean;
  /** 跨群未完结任务所属群名称。 */
  group?: string;
  /** 对方当时 @ 过来的原话。 */
  ask: string;
  sender: string;
  /** 开发中 / 等确认 / 需要本人 / 已收口 / 已回复。 */
  state: string;
  /** 开发会话所在的项目分支；正在开发时是项目当前的分支。 */
  branch?: string;
  /** GitLab MR 最新跟进状态（如 `MR已合并` / `MR已关闭` / `MR待合并`）。 */
  mrStatus?: string;
  /** 开发会话的文件名。 */
  session?: string;
  /** 开发中时开发会话最后一条回复。 */
  progress?: string;
  /** 已发出或待确认的回复。 */
  reply?: string;
  receivedAt: number;
  startedAt?: number;
};

export type DingtalkConfig = {
  enabled: boolean;
  /** dws 可执行文件；留空 = 自动找（PATH 或 Orbit 自己装的那份）。 */
  hostDrafts?: boolean;
  dwsPath: string;
  /** dws 的多组织 profile；留空用默认。 */
  profile: string;
  /** Pi provider for DingTalk sessions. Empty uses the session's existing model selection. */
  sessionProvider?: string;
  sessionModel?: string;
  /** Optional Effort / thinking level for DingTalk sessions (`off|minimal|low|medium|high|xhigh|max`). */
  sessionThinkingLevel?: string;
  /** 独立的跨群消息路由模型（判断新消息 steer 插入哪个正在运行的会话或开新会话）。留空复用主模型 + 低思考强度。 */
  routerProvider?: string;
  routerModel?: string;
  routerThinkingLevel?: string;
  mode: DingtalkMode;
  replyStyle: "plain" | "quote";
  atSender: boolean;
  aiTag: "auto" | "always" | "never";
  /** 群聊最近几条总是带（Mastra Memory 的 lastMessages）。 */
  contextMessages: number;
  /** 这条 @ 之前 / 之后各带几句（Mastra 的 messageRange，以 @ 为命中）。 */
  contextBefore?: number;
  contextAfter?: number;
  /** 再往前 `contextWindow` 条里按相似度找几条相关片段，每条各带前后一句（Mastra 的 semanticRecall）。 */
  contextRecall?: number;
  contextWindow?: number;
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
  /** 没有单独勾选技能的群用这一份（只能选用户目录里的技能）。 */
  defaultSkills?: string[];
  /** 允许模型结合上下文跳过没有交流意图的 @，默认开启。 */
  junkFilter?: boolean;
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

/** 开发会话为某个 root 实际使用的目录。Git 仓库有一份独立检出（`orbit/<id>` 分支）；非 Git 目录原样使用。 */
export type DingtalkTaskWorkspace = {
  /** 群绑定的项目目录或附加 root 的原路径。 */
  root: string;
  /** 切出独立工作树的起始基线分支；未单独指定 targetBranch 时也是 MR 目标。 */
  baseBranch: string;
  /** MR 合入的目标分支（当与切出基线不同或堆叠分支时存在）。 */
  targetBranch?: string;
  worktree?: {
    id: string;
    project: string;
    source: string;
    tree: string;
    cwd: string;
    branch: string;
    /** 基线提交。 */
    base: string;
    sessionPath: string;
    attached?: boolean;
  };
  /** 按需懒检出后未开独立工作树、仅作读取参考的附加 Git 仓库。 */
  referenceOnly?: boolean;
};

/** `dingtalk_task_prepare` 的结果：主 root 的会话，以及每个 root 的工作目录（第一项是主 root）。 */
export type DingtalkPreparedTask = DingtalkProjectSession & { workspaces: DingtalkTaskWorkspace[] };
export type DingtalkTaskRoute =
  | { action: "standard" | "progress" }
  | { action: "continue"; taskId: string }
  | { action: "review"; reason: string };

/* ------------------------------------------------------------ 群级数字员工 */

export type DingtalkWorker = { name: string; duty: string };
/** 一份稳定资料；`worker` 空 = 全部岗位，`member` 空 = 全部成员（平台发送人 ID）。 */
export type DingtalkReference = { title: string; content: string; source: string; worker: string; member: string };
export type DingtalkStage = { title: string; instruction: string; worker: string; when: string; confirm: boolean };
export type DingtalkFlow = { name: string; keywords: string[]; stages: DingtalkStage[] };
export type DingtalkSchedule = { id: string; flow: string; input: string; enabled: boolean; startAt: number; intervalMinutes: number; limit: number; until: number | null; autoSend?: boolean };
/** 一个群的数字员工定义：声明式数据，没有脚本、没有凭据。 */
export type DingtalkDefinition = { workers: DingtalkWorker[]; references: DingtalkReference[]; flows: DingtalkFlow[]; fallback: string; schedules: DingtalkSchedule[] };
export type DingtalkRevision = { revision: number; savedAt: number; spec: DingtalkDefinition };
export type DingtalkStageResult = { stage: string; author: string; text: string };
export type DingtalkTrace = { at: number; kind: string; text: string };
export type DingtalkWorkflowPlan = { revision: number; flow: number; stages: number[] };
export type DingtalkWorkflowChoices = {
  revision: number;
  required?: boolean;
  fallback?: string;
  flows: { index: number; name: string; hints: string[]; stages: { index: number; title: string; condition: string }[] }[];
};
export type DingtalkAssignment = {
  flow: string;
  /** 发起时钉住的版本；中途改定义不影响已开始的任务。 */
  revision: number;
  /** 群消息 / 手动发起 / 定时计划。 */
  source: string;
  cursor: number;
  total: number;
  /** `confirm`（等本人确认上游结果）/ `input`（岗位要本人补充）/ 空。 */
  waiting: string;
  history: DingtalkStageResult[];
  finished: boolean;
  trace: DingtalkTrace[];
  planningFrom?: number;
  autoSend?: boolean;
};
export type DingtalkEmployeeScope = { owner: string; bindingId: string; conversationId: string; cwd: string };
export type DingtalkEmployeeView = { current: DingtalkRevision; history: DingtalkRevision[]; clocks: Record<string, { slot: number; count: number }>; runs: DingtalkRecord[] };
/** 一个阶段开始前 Rust 给网页的东西：岗位、任务、可见资料、上游结果。 */
export type DingtalkStageBrief = {
  flow: string; cursor: number; total: number; stage: DingtalkStage; worker: DingtalkWorker;
  references: DingtalkReference[]; history: DingtalkStageResult[]; input: string; sender: string; quoted: string;
};
export type DingtalkEmployeeAction =
  | { op: "get" }
  | { op: "save"; revision: number; spec: DingtalkDefinition }
  | { op: "restore"; revision: number; version: number }
  | { op: "launch"; revision: number; flow: string; input: string; key: string }
  | { op: "next"; id: string; run: string }
  | { op: "commit"; id: string; run: string; cursor: number; text: string; question: string | null }
  | { op: "dispatch"; id: string; run: string; plan: DingtalkWorkflowPlan }
  | { op: "decide"; id: string; cursor: number; answer: string; reject: boolean }
  | { op: "retry"; id: string };

type MemoryReceiptItem = { sourceId: string; kind: string; title: string };

export type DingtalkBaseBranchPrompt = {
  requested: string;
  defaultBranch?: string;
  candidates?: string[];
};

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
  quotedMessageId?: string;
  /** 钉钉授权识别的账号，与该次收发绑定。 */
  ownerProfile?: string;
  draftRun?: string;
  memoryReceipt?: { reads: MemoryReceiptItem[]; writes: MemoryReceiptItem[] };
  mrFollowUp?: { url: string; head: string; state: string; pipeline: string; checkedAt: number; summary: string };
  devTask?: DingtalkDevTask;
  taskSession?: DingtalkProjectSession;
  /** 开发会话每个 root 的工作目录（独立工作树），第一项对应 taskSession。旧记录没有。 */
  taskWorkspaces?: DingtalkTaskWorkspace[];
  taskOriginId?: string;
  parentId?: string;
  subTaskIds?: string[];
  dependsOnId?: string;
  /** 被消息路由模型引导 `steer` 插入到某个进行中会话时，指向目标主记录 ID。 */
  steeredIntoId?: string;
  /** 该回复/草稿是否由目标进行中会话通过 `dingtalk_reply` 中途产出。 */
  midTurnReply?: boolean;
  /** 是否已发出过一次非终态的「受理/进度」即时回执。 */
  ackSent?: boolean;
  /** 受理回执对应的钉钉消息 ID。 */
  ackMessageId?: string;
  targetRoots?: string[];
  requestedBaseBranch?: string;
  requestedTargetBranch?: string;
  baseBranchPrompt?: DingtalkBaseBranchPrompt;
  taskBrief?: string;
  lastError?: string;
  awaitingConfirm?: boolean;
  /** 开发会话开工、收工时项目所在的分支。 */
  taskBranch?: string;
  taskStartedAt?: number;
  /** 这条记录按群级数字员工的流程走时的进度；没有 = 普通起草。 */
  assignment?: DingtalkAssignment;
  /** 起草会话的 agent 对「这条问答值不值得记进项目记忆」的判断；没写就是没判断。 */
  memoryWorth?: boolean;
  orbitOnly?: boolean;
  ownerCommand?: boolean;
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
  /** 正文之外单独发出的附件文件名（一份附件一条消息）。 */
  attachments?: string[];
  /** Agent 声明随正文附带的待发本机媒体/文件路径（待确认草稿可在界面增删，自动发送经安全校验发出）。 */
  pendingAttachments?: string[];
  notes: string[];
  error: string;
};

export type DingtalkRecordPatch = {
  expectedDraftRun?: string;
  orbitOnly?: true;
  requestedBaseBranch?: string;
  requestedTargetBranch?: string;
  taskBrief?: string;
  targetRoots?: string[];
  steeredIntoId?: string;
  awaitingConfirm?: boolean;
  status?: DingtalkStatus;
  draft?: string;
  confidence?: number | null;
  needsHuman?: boolean;
  sessionPath?: string;
  error?: string;
  notes?: string[];
  pendingAttachments?: string[];
  /** agent 对「值不值得记」的判断，随草稿一起写回。 */
  memoryWorth?: boolean;
};

/** 账本里的一条已发问答，给 agent 整理记忆用。 */
export type DingtalkMemoryEntry = {
  id: string;
  question: string;
  answer: string;
  quoted?: string;
  threadSubject?: string;
  sender: string;
  edited: boolean;
  auto: boolean;
  sentAt: number;
  utility?: { recalled: number; accepted: number; edited: number; corrected: number; lastRecalledAt: number };
};

/** 群聊里的一行。`highlight`：从更早的记录里按相似度找出来的那一行（不是它带的上下文）。 */
export type DingtalkContextMessage = { sender: string; text: string; at: number | null; highlight?: boolean };
export type DingtalkImage = { type: "image"; data: string; mimeType: string };
export const dingtalkImages = (id: string, expectedDraftRun?: string) =>
  invoke<{ images: DingtalkImage[]; notes: string[] }>("dingtalk_images", { id, expectedDraftRun });

/** 群消息里带过来的附件（文件、视频、语音）：已经落到本机，`path` 是绝对路径。 */
export type DingtalkAttachment = { name: string; path: string; mimeType: string; size: number };
/** 某条记录这一轮起草的附件；重复调用读到的是同一次落盘。 */
export const dingtalkFiles = (id: string, expectedDraftRun?: string) =>
  invoke<{ files: DingtalkAttachment[]; notes: string[] }>("dingtalk_files", { id, expectedDraftRun });

/** 正文发完之后补发附件：一份附件一条文件消息，返回更新后的记录。 */
export const dingtalkSendFiles = (id: string, paths: string[]) =>
  invoke<DingtalkRecord>("dingtalk_send_files", { id, paths });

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
  groupCorrection?: { text: string; documentId: string };
  /** agent 的原稿和实发不一样：你改过它。 */
  edited: boolean;
  confidence: number | null;
  auto: boolean;
  sentAt: number;
};

export type DingtalkMemoryFact = { text: string; sourceId: string; supportingIds?: string[]; sentAt: number; edited: boolean; corrected?: boolean };
export type DingtalkThreadTurn = { sender: string; text: string; reply: string; auto: boolean; correction?: string };
export type DingtalkPublicationCandidate = {
  id: string;
  request: string;
  previousReply: string;
  publication: { project: string; source: string; target: string | null };
};
export type DingtalkPublicationIntent = { taskId: string; targetBranch?: string };
export type DingtalkReadWitness = { root: string; path: string; line: number; text: string };
export type DingtalkLessonCandidate = { method: string; sources: DingtalkReadWitness[] };
export type DingtalkLearnedHit = { method?: string; sources: string[] };
export type DingtalkPersona = { revision: number; replyStyle: string; replyExample: string };
export const dingtalkPersona = (owner: string, update?: DingtalkPersona) =>
  invoke<DingtalkPersona>("dingtalk_persona", { owner, update });

export type DingtalkSkillContent = { name: string; description: string; routingHint?: string; instructions: string };
export type DingtalkSkillTelemetry = {
  injected: number;
  accepted: number;
  edited: number;
  corrected: number;
  reworked: number;
  lastUsedAt: number;
};
type DingtalkEvalRunScore = {
  action: string;
  score: number;
  confidence?: number | null;
  replyPreview: string;
  failures?: string[];
  ms: number;
};
type DingtalkEvalCaseResult = {
  caseId: string;
  isTrigger: boolean;
  label: string;
  expectedAction: string;
  before: DingtalkEvalRunScore;
  after: DingtalkEvalRunScore;
  delta: number;
};
export type DingtalkEvalReport = {
  verdict: "pass" | "warn" | "fail" | string;
  summary: string;
  evaluatedAt: number;
  triggerBefore: number;
  triggerAfter: number;
  triggerDelta: number;
  goldenCount: number;
  goldenPassed: number;
  goldenBeforeMean: number;
  goldenAfterMean: number;
  goldenDelta: number;
  actionRegressions: number;
  deltaChars: number;
  cases: DingtalkEvalCaseResult[];
};
export type DingtalkEvolvedSkill = { id?: string; version: number; content: DingtalkSkillContent };
type DingtalkSkillRevision = DingtalkEvolvedSkill & { taskId: string; savedAt: number; telemetry?: DingtalkSkillTelemetry };
type DingtalkSkillRegressionAlert = { message: string; rollbackVersion?: number | null };
export type DingtalkEvolutionProposal = {
  skillId: string | null;
  baseVersion: number | null;
  reason: string;
  content: DingtalkSkillContent;
};
export type DingtalkEvolutionView = {
  enabled: boolean;
  reviewing: boolean;
  skills: {
    id: string;
    group: string;
    enabled: boolean;
    allowEvolution: boolean;
    revisions: DingtalkSkillRevision[];
    regressionAlert?: DingtalkSkillRegressionAlert | null;
  }[];
  suggestions: {
    taskId: string;
    group: string;
    title: string;
    proposal: DingtalkEvolutionProposal;
    before: DingtalkSkillRevision | null;
    deltaChars?: number;
    signalKind?: string;
    signalLabel?: string;
    evalReport?: DingtalkEvalReport | null;
  }[];
  available: {
    taskId: string;
    group: string;
    title: string;
    error: string | null;
    reviewed: boolean;
    outcome?: string | null;
    signalKind?: string;
    signalLabel?: string;
    highSignal?: boolean;
  }[];
};
export type DingtalkEvolutionAction =
  | { op: "get" }
  | { op: "setEnabled"; enabled: boolean }
  | { op: "decide"; taskId: string; apply: boolean }
  | { op: "configure"; skillId: string; enabled: boolean; allowEvolution: boolean }
  | { op: "restore"; skillId: string; version: number; expectedVersion: number }
  | { op: "exportToProject"; skillId: string };
export const DINGTALK_EVOLUTION_KEY = ["dingtalk", "skill-evolution"] as const;
export const dingtalkSkillEvolution = <T = DingtalkEvolutionView>(action: DingtalkEvolutionAction, owner?: string) =>
  invoke<T>("dingtalk_skill_evolution", { owner, action });
export const dingtalkSkillReview = (taskId?: string, owner?: string, reflectionLesson?: string) =>
  invoke<boolean>("dingtalk_skill_review", { owner, taskId, ...(reflectionLesson ? { reflectionLesson } : {}) });
export const dingtalkSkillEval = (taskId: string, owner?: string) =>
  invoke<DingtalkEvalReport>("dingtalk_skill_eval", { owner, taskId });

export type DingtalkTeamFact = {
  id: string;
  conversationId?: string;
  category: "release_branch" | "glossary" | "ownership" | "convention";
  key: string;
  value: string;
  branch?: string;
  revision: number;
  previousValue?: string;
  authority: string;
  updatedAt: number;
  expiresAt?: number;
};

export type DingtalkTeamFactUpsert = {
  category: DingtalkTeamFact["category"];
  key: string;
  value: string;
  branch?: string;
  projectWide?: boolean;
  ttlDays?: number;
};

export type DingtalkRepoBranches = {
  root: string;
  repo: string;
  defaultBranch?: string;
  configuredBase?: string;
  branches: string[];
};

export type DingtalkAwaitingPlan = {
  id: string;
  ask: string;
  sender: string;
  plan: string;
  baseBranch?: string;
  targetBranch?: string;
  sentAt: number;
};

export type DingtalkSubTaskSpec = {
  title: string;
  prompt?: string;
  sourceBranch?: string;
  targetBranch?: string;
  roots?: string[];
  dependsOn?: number;
};

export type DingtalkMemoryRecall = {
  changeReview?: string;
  quoted?: string;
  publications?: DingtalkPublicationCandidate[];
  workflows?: DingtalkWorkflowChoices;
  evolvedSkills?: DingtalkEvolvedSkill[];
  teamFacts?: DingtalkTeamFact[];
  repoBranches?: DingtalkRepoBranches[];
  awaitingPlans?: DingtalkAwaitingPlan[];
  lastError?: string;
  historyReviews?: string[];
  persona?: DingtalkPersona;
  lessons?: DingtalkLearnedHit[];
  replies: DingtalkMemoryHit[];
  facts: DingtalkMemoryFact[];
  thread: DingtalkThreadTurn[];
  context: DingtalkContextMessage[];
  personal: string[];
  work?: DingtalkWorkItem[];
  /** 同一钉钉账号在其他群/其他项目下尚未完结的任务。 */
  openWork?: DingtalkWorkItem[];
  /** 取上下文时出的状况（比如群聊记录没拉到），写进收件箱 notes。 */
  notes?: string[];
};

export type DingtalkListener = { state: "stopped" | "starting" | "online" | "error"; since: number; lastEventAt: number | null; error: string; ownerCommandError?: string; retryIn: number | null; pid: number | null };
export type DingtalkProgress = { state: "idle" | "running" | "ok" | "failed"; message: string };

export type DingtalkStatusReport = {
  supported: boolean;
  supportsOpenProject?: boolean;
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
export const dingtalkInboxClaim = (busy: string[], attempted: string[]) =>
  invoke<DingtalkRecord | null>("dingtalk_inbox_claim", { busy, attempted });
export const dingtalkInboxUpdate = (id: string, patch: DingtalkRecordPatch) => invoke<DingtalkRecord>("dingtalk_inbox_update", { id, patch });
/** 清掉已处理的，返回清了几条；`all` 连等着你的也清。 */
export const dingtalkInboxClear = (all = false) => invoke<number>("dingtalk_inbox_clear", { all });
export const dingtalkInboxRemove = (id: string) => invoke<void>("dingtalk_inbox_remove", { id });
/** `auto` 只给桥接自己用：Rust 侧会再过一遍模式 / 把握 / 频率的闸，界面点「发送」传 false。 */
export const dingtalkSend = (id: string, text: string, auto = false) => invoke<DingtalkRecord>("dingtalk_send", { id, text, auto });
/** 我加入的群（`dws chat +my-groups`）：绑定群时不用手抄 openConversationId。 */
export type DingtalkGroup = { conversationId: string; title: string };
export const dingtalkGroups = (owner?: string) => invoke<DingtalkGroup[]>("dingtalk_groups", { owner });
/** 这台电脑上能勾选的技能：传群绑定的项目（和附加 root）时连项目里的技能一起列；不传只列用户目录里的。 */
export const dingtalkSkills = (cwd?: string, roots: string[] = []) =>
  invoke<DingtalkSkill[]>("dingtalk_skills", { cwd: cwd || null, roots });
export const dingtalkContext = (conversationId: string, limit = 8, excludeMessageId = "") =>
  invoke<DingtalkContextMessage[]>("dingtalk_context", { conversationId, limit, excludeMessageId });
/** 由收件箱记录确定群和项目，取该范围的起草参考。 */
export const dingtalkMemoryRecall = (id: string, roots: string[] = [], changeReviewRun?: string) =>
  invoke<DingtalkMemoryRecall>("dingtalk_memory_recall", { id, roots, ...(changeReviewRun && { changeReviewRun }) });
export const dingtalkFinishDraft = (id: string, patch: DingtalkRecordPatch, candidate: DingtalkLessonCandidate, roots: string[]) =>
  invoke<DingtalkRecord>("dingtalk_finish_draft", { id, patch, candidate, roots });
export const dingtalkLearnedMethod = (id: string, withdraw = false) => invoke<string | null>("dingtalk_learned_method", { id, withdraw });
export const dingtalkPersonalMemory = (id: string, note?: string) => invoke<string>("dingtalk_personal_memory", { id, note });
export const dingtalkGroupCorrection = (id: string, bindingId: string, text?: string) =>
  invoke<string | null>("dingtalk_group_correction", { id, bindingId, text });
/** 清空钉钉记忆，返回删掉的本地记录数。 */
export const dingtalkMemoryClear = () => invoke<number>("dingtalk_memory_clear");
/** 一个群（当前账号 + 绑定项目 + 群）在账本里的已发问答。 */
export const dingtalkMemoryEntries = (bindingId: string) => invoke<DingtalkMemoryEntry[]>("dingtalk_memory_entries", { bindingId });
/** 按 agent 的判断删掉这个群账本里的问答；返回删了几条。 */
export const dingtalkMemoryForget = (bindingId: string, ids: string[]) => invoke<number>("dingtalk_memory_forget", { bindingId, ids });
export const dingtalkTaskGitlab = (cwd: string) => invoke<string>("dingtalk_task_gitlab", { cwd });
export type DingtalkActiveSessionSummary = {
  recordId: string;
  kind: "draft" | "develop";
  groupTitle: string;
  conversationId: string;
  bindingId: string;
  cwd: string;
  sender: string;
  ask: string;
  taskBrief?: string;
  branch?: string;
  liveProgress: string;
  elapsedSecs: number;
};

export type DingtalkIncomingRouteDecision =
  | { action: "steer"; targetRecordId: string; confidence: number; reason: string; ack?: string }
  | { action: "new_session"; confidence: number; reason: string; ack?: string };

export type DingtalkMidTurnReplyOutcome = {
  delivered: "sent" | "drafted";
  reason: string;
  sentFiles?: number;
  record: DingtalkRecord;
};

export const dingtalkRouteIncoming = (
  id: string,
  expectedDraftRun: string,
  activeSessions: DingtalkActiveSessionSummary[],
) => invoke<DingtalkIncomingRouteDecision>("dingtalk_route_incoming", { id, expectedDraftRun, activeSessions });

export const dingtalkMarkSteered = (
  id: string,
  expectedDraftRun: string,
  targetRecordId: string,
  reason: string,
) => invoke<DingtalkRecord>("dingtalk_mark_steered", { id, expectedDraftRun, targetRecordId, reason });

export const dingtalkMidTurnReply = (
  id: string,
  targetRecordId: string,
  text: string,
  confidence?: number,
  files?: string[],
  roots?: string[],
) => invoke<DingtalkMidTurnReplyOutcome>("dingtalk_mid_turn_reply", {
  id,
  targetRecordId,
  text,
  ...(confidence != null && { confidence }),
  ...(files?.length && { files }),
  ...(roots?.length && { roots }),
});

export const dingtalkReleaseSteered = (
  id: string,
  targetRecordId: string,
  note: string,
) => invoke<DingtalkRecord | null>("dingtalk_release_steered", { id, targetRecordId, note });

export const dingtalkSendAck = (
  id: string,
  text: string,
) => invoke<boolean>("dingtalk_send_ack", { id, text });

export const dingtalkSendAgentFiles = (
  id: string,
  paths: string[],
  roots?: string[],
) => invoke<DingtalkRecord>("dingtalk_send_agent_files", { id, paths, ...(roots?.length && { roots }) });

export const dingtalkTaskRoute = (id: string, expectedDraftRun: string) =>
  invoke<DingtalkTaskRoute>("dingtalk_task_route", { id, expectedDraftRun });
export const dingtalkTaskContinue = (id: string, expectedDraftRun: string, taskId: string) =>
  invoke<DingtalkTaskRoute>("dingtalk_task_continue", { id, expectedDraftRun, taskId });
export const dingtalkDispatchTasks = (id: string, expectedDraftRun: string, tasks: DingtalkSubTaskSpec[], summary: string, confidence: number) =>
  invoke<DingtalkRecord[]>("dingtalk_dispatch_tasks", { id, expectedDraftRun, tasks, summary, confidence });
export const dingtalkLearnTeamFacts = (recordId: string, lines: string[]) =>
  invoke<{ learned: number }>("dingtalk_team_facts", { action: { op: "learn", recordId, lines } });
export const dingtalkListTeamFacts = (bindingId: string) =>
  invoke<DingtalkTeamFact[]>("dingtalk_team_facts", { action: { op: "list", bindingId } });
export const dingtalkUpsertTeamFact = (bindingId: string, fact: DingtalkTeamFactUpsert) =>
  invoke<DingtalkTeamFact>("dingtalk_team_facts", { action: { op: "upsert", bindingId, fact } });
export const dingtalkRemoveTeamFact = (id: string) =>
  invoke<{ removed: boolean }>("dingtalk_team_facts", { action: { op: "remove", id } });
export const dingtalkTaskPrepare = (id: string, expectedDraftRun?: string, extraRoots?: string[], baseBranch?: string, confirmedBase?: boolean) =>
  invoke<DingtalkPreparedTask>("dingtalk_task_prepare", { id, ...(expectedDraftRun && { expectedDraftRun }), extraRoots: extraRoots ?? [], ...(baseBranch && { baseBranch }), ...(confirmedBase && { confirmedBase }) });
export type DingtalkTaskContext = { quoted: string; taskBrief?: string; thread: DingtalkThreadTurn[]; recentTask?: DingtalkThreadTurn | null; evolvedSkills?: DingtalkEvolvedSkill[] };
export const dingtalkTaskContext = (id: string, expectedDraftRun?: string) =>
  invoke<DingtalkTaskContext>("dingtalk_task_context", { id, expectedDraftRun });
export const dingtalkTaskRetryMr = (id: string, expectedDraftRun: string, roots: string[], intent: DingtalkPublicationIntent) =>
  invoke<DingtalkRecord>("dingtalk_task_retry_mr", { id, expectedDraftRun, roots, ...intent });
export const dingtalkTaskFinish = (
  id: string,
  expectedDraftRun: string,
  sessionPath: string,
  reply: string,
  confidence: number | null,
  basis: string | null,
  notes: string[] = [],
  candidate?: DingtalkLessonCandidate | null,
  roots?: string[],
  options?: { needsHuman?: boolean; warning?: string; attachments?: string[] },
) =>
  invoke<DingtalkRecord>("dingtalk_task_finish", {
    id,
    expectedDraftRun,
    sessionPath,
    reply,
    confidence,
    ...(options?.needsHuman && { needsHuman: true }),
    ...(options?.warning && { warning: options.warning }),
    ...(options?.attachments?.length && { attachments: options.attachments }),
    basis,
    notes,
    ...(candidate && { candidate, roots: roots ?? [] }),
  });
export const dingtalkTaskPublish = (id: string, title: string, description: string) => invoke<DingtalkDevTask>("dingtalk_task_publish", { id, title, description });
export const dingtalkLogin = () => invoke<void>("dingtalk_login");
export const dingtalkLogout = (owner?: string) => invoke<void>("dingtalk_logout", { owner });
export const dingtalkInstall = () => invoke<void>("dingtalk_install");
/** 群级数字员工：读 / 存定义（带版本）、发起任务、取阶段、推进、确认、重试。账号由 Rust 重新核对；返回类型随操作而定。 */
export const dingtalkEmployee = <T>(scope: DingtalkEmployeeScope, action: DingtalkEmployeeAction) =>
  invoke<T>("dingtalk_employee", { scope, action });
/** 到点的计划在这里发起；网页端定时调用，Rust 启动和改配置时也会跑。 */
export const dingtalkEmployeeTick = () => invoke<number>("dingtalk_employee_tick");

/** 配置、收件箱或监听状态变了。只在桌面窗口里收到；手机靠轮询。 */
export function subscribeDingtalkChanged(onChange: () => void): Promise<UnlistenFn> {
  return listen(DINGTALK_CHANGED_EVENT, onChange);
}

/** 一条新消息已经收下、等界面在群绑定的项目里起会话。 */
export function subscribeDingtalkMessage(onMessage: EventCallback<DingtalkRecord>): Promise<UnlistenFn> {
  return listen<DingtalkRecord>(DINGTALK_MESSAGE_EVENT, onMessage);
}
