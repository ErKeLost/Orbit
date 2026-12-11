import { invoke } from "../../../lib/native";

export type TeamMember = {
  id: string;
  name: string;
  roleTitle: string;
  avatarSeed: string;
  avatarHistory: string[];
  provider?: string;
  modelId?: string;
  thinkingLevel?: string;
  instructions: string;
  allowedTools?: string[];
  skills: string[];
  systemRole?: "captain";
  createdAt: number;
  updatedAt: number;
};

export type TeamMemberUpsert = {
  id?: string;
  name: string;
  roleTitle?: string;
  avatarSeed?: string;
  provider?: string;
  modelId?: string;
  thinkingLevel?: string;
  instructions?: string;
  allowedTools?: string[];
  skills?: string[];
};

type TeamParticipant = {
  memberId: string;
  piSessionPath?: string;
  lastSeenSeq: number;
  ctxFraction?: number;
  joinedAt: number;
};

export type TeamRoomKind = "group" | "captain";

export type TeamRoom = {
  id: string;
  projectCwd: string;
  name: string;
  kind: TeamRoomKind;
  originSessionPath?: string;
  stewardMemberId?: string;
  participants: TeamParticipant[];
  wakeSpent: number;
  readSeq: number;
  nextSeq: number;
  lastPreview?: string;
  pendingDraftCount: number;
  archived: boolean;
  createdAt: number;
  updatedAt: number;
};

type TeamTimelineKind =
  | "user"
  | "reply"
  | "mention"
  | "system"
  | "task_draft"
  | "task_card"
  | "artifact_card";

export type TeamTimelineStatus =
  | "queued"
  | "working"
  | "waiting_input"
  | "done"
  | "failed"
  | "stopped";

export type TeamToolStepRecord = {
  id: string;
  name: string;
  summary: string;
  durationMs?: number;
  isError?: boolean;
};

export type TeamProcessSummary = {
  stepCount: number;
  headline: string;
  durationMs?: number;
  tools?: TeamToolStepRecord[];
};

type TeamDraftData = {
  title: string;
  description: string;
  acceptanceCriteria: string[];
  assigneeMemberId: string;
  assigneeName?: string;
  workspaceMode: "worktree" | "local";
  baseBranch?: string;
  discarded?: boolean;
};

type TeamArtifactCardData = {
  id: string;
  title: string;
  kind: "document" | "html";
  version: number;
  subtitle: string;
};

type TeamTimelineData = {
  processSummary?: TeamProcessSummary;
  draft?: TeamDraftData;
  taskId?: string;
  taskNumber?: number;
  artifact?: TeamArtifactCardData;
  woke?: string[];
  taskWake?: string;
  event?: string;
  seededFromSingleSession?: boolean;
};

export type TeamTimelineEntry = {
  id: string;
  roomId: string;
  seq: number;
  kind: TeamTimelineKind;
  authorKind: "user" | "member" | "system";
  memberId?: string;
  replyToId?: string;
  turnMessageId?: string;
  status: TeamTimelineStatus;
  text: string;
  mentions: string[];
  data: TeamTimelineData;
  createdAt: number;
  updatedAt: number;
};

type TeamStepStatus = "pending" | "in_progress" | "completed";

export type TeamStep = {
  id: string;
  title: string;
  status: TeamStepStatus;
};

type TeamTaskStatus =
  | "todo"
  | "in_progress"
  | "in_review"
  | "wait_external"
  | "blocked"
  | "done"
  | "cancelled";

type TeamTaskComment = {
  id: string;
  authorKind: "user" | "member" | "system";
  memberId?: string;
  text: string;
  createdAt: number;
};

export type TeamTask = {
  id: string;
  number: number;
  projectCwd: string;
  roomId?: string;
  originEntryId?: string;
  title: string;
  description: string;
  acceptanceCriteria: string[];
  status: TeamTaskStatus;
  createdByMember?: string;
  assigneeMemberId: string;
  workspaceMode: "worktree" | "local";
  baseBranch?: string;
  worktreeId?: string;
  worktreeCwd?: string;
  branch?: string;
  taskSessionPath?: string;
  externalWaitNote?: string;
  resultSummary?: string;
  steps: TeamStep[];
  comments: TeamTaskComment[];
  groupWakesSpent: number;
  archived: boolean;
  startedAt?: number;
  finishedAt?: number;
  createdAt: number;
  updatedAt: number;
};

export type CaptainPatrolStatus = {
  enabled: boolean;
  lastPatrolAt?: number;
  archivedCount: number;
  watchedPrCount: number;
  pendingApprovalCount: number;
  headline: string;
};

export type TeamBootstrap = {
  members: TeamMember[];
  rooms: TeamRoom[];
  tasks: TeamTask[];
  captain: CaptainPatrolStatus;
};

type TeamRoomDetail = {
  room: TeamRoom;
  timeline: TeamTimelineEntry[];
};

export type TeamTimelineSeed = {
  authorKind: "user" | "member";
  memberId?: string;
  text: string;
  createdAt?: number;
};

type TeamRoomCreateInput = {
  projectCwd: string;
  name: string;
  kind?: TeamRoomKind;
  originSessionPath?: string;
  stewardMemberId?: string;
  memberIds?: string[];
  initialTimeline?: TeamTimelineSeed[];
};

type TeamParticipantPatch = {
  memberId: string;
  piSessionPath?: string;
  lastSeenSeq?: number;
  ctxFraction?: number;
};

type TeamRoomUpdateInput = {
  roomId: string;
  name?: string;
  stewardMemberId?: string | null;
  addMemberIds?: string[];
  removeMemberIds?: string[];
  participantPatches?: TeamParticipantPatch[];
  wakeSpent?: number;
  readSeq?: number;
  archived?: boolean;
};

type TeamTimelineAppendInput = {
  roomId: string;
  kind: TeamTimelineKind;
  authorKind: "user" | "member" | "system";
  memberId?: string;
  replyToId?: string;
  turnMessageId?: string;
  status: TeamTimelineStatus;
  text?: string;
  mentions?: string[];
  data?: TeamTimelineData;
};

type TeamTimelinePatch = {
  kind?: TeamTimelineKind;
  status?: TeamTimelineStatus;
  text?: string;
  data?: Partial<TeamTimelineData>;
};

type TeamTaskCreateInput = {
  projectCwd: string;
  roomId?: string;
  draftEntryId?: string;
  turnMessageId?: string;
  title: string;
  description: string;
  acceptanceCriteria?: string[];
  createdByMember?: string;
  assigneeMemberId: string;
  workspaceMode?: "worktree" | "local";
  baseBranch?: string;
};

type TeamTaskConfirmResult = {
  task: TeamTask;
  entry?: TeamTimelineEntry;
};

type TeamTaskPatch = {
  title?: string;
  description?: string;
  status?: TeamTaskStatus;
  worktreeId?: string;
  worktreeCwd?: string;
  branch?: string;
  taskSessionPath?: string;
  externalWaitNote?: string | null;
  resultSummary?: string;
  steps?: TeamStep[];
  comment?: {
    authorKind: "user" | "member" | "system";
    memberId?: string;
    text: string;
  };
  incrementGroupWake?: boolean;
  resetGroupWake?: boolean;
  archived?: boolean;
};

type MemberChatRunStatus = "idle" | "queued" | "working" | "stopping";

export type MemberLiveTelemetry = {
  chatStatus: MemberChatRunStatus;
  compacting: boolean;
  tokensPerSec: number | null;
  ctxFraction: number | null;
  steps: TeamStep[];
  connectionId: string | null;
  lastActiveAt: number;
};

/* ------------------------------ Native IPC ------------------------------ */

export const apiTeamBootstrap = () => invoke<TeamBootstrap>("team_bootstrap");

export const apiTeamMemberUpsert = (member: TeamMemberUpsert) =>
  invoke<TeamMember>("team_member_upsert", { member });

export const apiTeamMemberDelete = (memberId: string) =>
  invoke<TeamBootstrap>("team_member_delete", { memberId });

export const apiTeamRoomGet = (roomId: string) =>
  invoke<TeamRoomDetail>("team_room_get", { roomId });

export const apiTeamRoomCreateOrUpgrade = (input: TeamRoomCreateInput) =>
  invoke<TeamRoomDetail>("team_room_create_or_upgrade", { input });

export const apiTeamRoomUpdate = (input: TeamRoomUpdateInput) =>
  invoke<TeamRoom>("team_room_update", { input });

export const apiTeamTimelineAppend = (entry: TeamTimelineAppendInput) =>
  invoke<TeamTimelineEntry>("team_timeline_append", { entry });

export const apiTeamTimelinePatch = (roomId: string, entryId: string, patch: TeamTimelinePatch) =>
  invoke<TeamTimelineEntry>("team_timeline_patch", { roomId, entryId, patch });

export const apiTeamTaskCreateOrConfirm = (input: TeamTaskCreateInput) =>
  invoke<TeamTaskConfirmResult>("team_task_create_or_confirm", { input });

export const apiTeamDraftDiscard = (roomId: string, entryId: string) =>
  invoke<TeamTimelineEntry>("team_draft_discard", { roomId, entryId });

export const apiTeamTaskPatch = (taskId: string, patch: TeamTaskPatch) =>
  invoke<TeamTask>("team_task_patch", { taskId, patch });

export const apiTeamCaptainPatrol = (watchedPrCount?: number) =>
  invoke<TeamBootstrap>("team_captain_patrol", { watchedPrCount });
