import type { RpcResponse } from "@earendil-works/pi-coding-agent";
import { invoke } from "../../lib/native";
import { messagePlainText, type DisplayMessage, type PiMessage, type RpcSessionState } from "../../lib/protocol";
import {
  closeWorkspaceConnection,
  connectionOwningSession,
  connectionSnapshot,
  hasWorkspaceConnection,
  openWorkspaceConnection,
  report,
  request,
  restoreProjectRoute,
  sendPrompt,
  stop,
  subscribeSessionEvents,
} from "../../lib/rpc";
import { useWorkspace } from "../../lib/store";
import { rememberWorktreeProjects } from "../../lib/worktree-projects";
import { saveArtifact, type ArtifactKind } from "../artifacts/artifacts";
import { contextMeterUsage } from "../chat/composerModel";
import { useShell } from "../shell/shellStore";
import { toast } from "../../shared/ui/toast";
import {
  buildMemberBriefing,
  buildRosterSummary,
  buildTaskInitialPrompt,
  buildTeamSystemPrompt,
} from "./model/briefing";
import {
  extractMentionedMembers,
  GROUP_WAKE_BUDGET,
  judgeWakeBudget,
  resolveNamedMembers,
  routeTeamUserMessage,
} from "./model/routing";
import {
  apiTeamBootstrap,
  apiTeamCaptainPatrol,
  apiTeamDraftDiscard,
  apiTeamMemberDelete,
  apiTeamMemberUpsert,
  apiTeamRoomCreateOrUpgrade,
  apiTeamRoomGet,
  apiTeamRoomUpdate,
  apiTeamTaskCreateOrConfirm,
  apiTeamTaskPatch,
  apiTeamTimelineAppend,
  apiTeamTimelinePatch,
  type TeamMember,
  type TeamMemberUpsert,
  type TeamProcessSummary,
  type TeamRoom,
  type TeamStep,
  type TeamTask,
  type TeamTimelineEntry,
  type TeamTimelineSeed,
  type TeamToolStepRecord,
} from "./model/types";
import { memberTelemetryKey, useTeamStore } from "./teamStore";

type SessionStatsData = Extract<RpcResponse, { command: "get_session_stats"; success: true }>["data"];

type CreatedWorktree = {
  id: string;
  project: string;
  tree: string;
  cwd: string;
  branch: string;
  sessionPath: string;
};

const IDLE_CONNECTION_TTL_MS = 10 * 60 * 1000;
const memberChains = new Map<string, Promise<void>>();
const taskChains = new Map<string, Promise<void>>();
const idleTimers = new Map<string, number>();
const artifactVersions = new Map<string, number>();

type TeamPromptImage = { type: "image"; data: string; mimeType: string };

let bootstrapPromise: Promise<boolean> | null = null;

/** Estimate streamed tokens from text/thinking deltas for live `54 t/s` display. */
function estimateDeltaTokens(delta: string): number {
  let cjk = 0;
  let ascii = 0;
  for (let i = 0; i < delta.length; i++) {
    if (delta.charCodeAt(i) > 0x7f) cjk += 1;
    else ascii += 1;
  }
  return cjk * 0.72 + ascii * 0.26;
}

function scheduleIdleRelease(connectionId: string, isManagedTeamConn: boolean) {
  if (!isManagedTeamConn) return;
  const existing = idleTimers.get(connectionId);
  if (existing) window.clearTimeout(existing);
  const timer = window.setTimeout(() => {
    idleTimers.delete(connectionId);
    const snap = connectionSnapshot(connectionId);
    if (!snap || snap.transcript.running || snap.transcript.compacting) return;
    void closeWorkspaceConnection(connectionId, "团队成员空闲休眠").catch(() => undefined);
  }, IDLE_CONNECTION_TTL_MS);
  idleTimers.set(connectionId, timer);
}

function clearIdleRelease(connectionId: string) {
  const existing = idleTimers.get(connectionId);
  if (existing) {
    window.clearTimeout(existing);
    idleTimers.delete(connectionId);
  }
}

/** Load roster, rooms, tasks, and Captain status once at startup. */
export async function ensureTeamBootstrapped(): Promise<boolean> {
  if (useTeamStore.getState().loaded) return true;
  if (bootstrapPromise) return bootstrapPromise;
  useTeamStore.setState({ loading: true });
  bootstrapPromise = apiTeamBootstrap()
    .then((boot) => {
      useTeamStore.getState().applyBootstrap(boot);
      return true;
    })
    .catch((err) => {
      useTeamStore.setState({ loading: false });
      report(err);
      return false;
    })
    .finally(() => {
      bootstrapPromise = null;
    });
  return bootstrapPromise;
}

/** Fetch a room's full timeline and recover any stale in-flight rows left from an earlier crash. */
export async function loadTeamRoomDetail(roomId: string): Promise<void> {
  const detail = await apiTeamRoomGet(roomId);
  const recovered: TeamTimelineEntry[] = [];
  for (const row of detail.timeline) {
    if (
      (row.status === "working" || row.status === "queued") &&
      !memberChains.has(memberTelemetryKey(roomId, row.memberId ?? ""))
    ) {
      const fixed = await apiTeamTimelinePatch(roomId, row.id, {
        status: "stopped",
        text: row.text.trim() ? row.text : "应用已重启，上一轮生成未完成。",
      }).catch(() => ({ ...row, status: "stopped" as const }));
      recovered.push(fixed);
    } else {
      recovered.push(row);
    }
  }
  useTeamStore.getState().upsertRoomLocal(detail.room, recovered);
}

/** Extract clean user/assistant seed turns when upgrading an existing single-session ChatPane in place. */
function extractSeedsFromTranscript(
  messages: readonly DisplayMessage[],
  stewardMemberId: string,
): TeamTimelineSeed[] {
  const seeds: TeamTimelineSeed[] = [];
  for (const item of messages) {
    const role = item.message.role;
    if (role !== "user" && role !== "assistant") continue;
    const text = messagePlainText(item.message).trim();
    if (!text || text.startsWith("/gui-")) continue;
    seeds.push({
      authorKind: role === "user" ? "user" : "member",
      memberId: role === "assistant" ? stewardMemberId : undefined,
      text,
      createdAt: item.message.timestamp,
    });
  }
  return seeds;
}

/** Upgrade an active single-session WorkspaceTab in-place to a Team Room (0 migration, keeps session!). */
export async function upgradeWorkspaceSessionToTeam(input: {
  workspaceId: string;
  projectCwd: string;
  sessionPath?: string;
  name: string;
  stewardMemberId: string;
  memberIds: string[];
  transcriptMessages: readonly DisplayMessage[];
}): Promise<TeamRoom> {
  await ensureTeamBootstrapped();
  const seeds = extractSeedsFromTranscript(input.transcriptMessages, input.stewardMemberId);
  const detail = await apiTeamRoomCreateOrUpgrade({
    projectCwd: input.projectCwd,
    name: input.name,
    kind: "group",
    originSessionPath: input.sessionPath,
    stewardMemberId: input.stewardMemberId,
    memberIds: input.memberIds,
    initialTimeline: seeds,
  });
  const store = useTeamStore.getState();
  store.upsertRoomLocal(detail.room, detail.timeline);
  store.bindWorkspaceRoom(input.workspaceId, detail.room.id);
  const shell = useShell.getState();
  shell.openWorkbenchPanel("inspector", { inspectorTab: "members" });
  return detail.room;
}

/** Create a fresh Team Room (or open Captain's singleton patrol room) and bind it to a workspace tab. */
export async function createAndOpenTeamRoom(input: {
  workspaceId?: string;
  projectCwd: string;
  name: string;
  kind?: "group" | "captain";
  stewardMemberId?: string;
  memberIds?: string[];
}): Promise<TeamRoom> {
  await ensureTeamBootstrapped();
  const detail = await apiTeamRoomCreateOrUpgrade({
    projectCwd: input.projectCwd,
    name: input.name,
    kind: input.kind ?? "group",
    stewardMemberId: input.stewardMemberId,
    memberIds: input.memberIds,
  });
  const store = useTeamStore.getState();
  store.upsertRoomLocal(detail.room, detail.timeline);

  const shell = useShell.getState();
  let targetWorkspaceId = input.workspaceId ?? shell.activeWorkspaceId;
  const activeWs = shell.workspaces.find((w) => w.id === targetWorkspaceId);
  if (!activeWs || (activeWs.sessionPath && store.roomByWorkspace[targetWorkspaceId] !== detail.room.id)) {
    const created = shell.newWorkspace(input.projectCwd, "");
    shell.updateWorkspace(created.id, { title: detail.room.name, cwd: input.projectCwd });
    targetWorkspaceId = created.id;
  } else {
    shell.updateWorkspace(targetWorkspaceId, { title: detail.room.name, cwd: input.projectCwd });
  }
  store.bindWorkspaceRoom(targetWorkspaceId, detail.room.id);
  useWorkspace.getState().set({ panel: "chat", cwd: input.projectCwd });
  shell.openWorkbenchPanel("inspector", { inspectorTab: "members" });
  return detail.room;
}

/** Switch the active workspace tab to an existing Team Room from the left rail. */
export async function openExistingTeamRoom(roomId: string): Promise<void> {
  await ensureTeamBootstrapped();
  await loadTeamRoomDetail(roomId);
  const room = useTeamStore.getState().rooms.find((r) => r.id === roomId);
  if (!room) return;
  const store = useTeamStore.getState();
  const shell = useShell.getState();

  const existingWsEntry = Object.entries(store.roomByWorkspace).find(([, rId]) => rId === roomId);
  if (existingWsEntry && shell.workspaces.some((w) => w.id === existingWsEntry[0])) {
    shell.activateWorkspace(existingWsEntry[0]);
  } else {
    const created = shell.newWorkspace(room.projectCwd, "");
    shell.updateWorkspace(created.id, { title: room.name, cwd: room.projectCwd });
    store.bindWorkspaceRoom(created.id, room.id);
  }
  useWorkspace.getState().set({ panel: "chat", cwd: room.projectCwd });
  if (room.readSeq < room.nextSeq) {
    const updated = await apiTeamRoomUpdate({ roomId: room.id, readSeq: room.nextSeq }).catch(() => null);
    if (updated) store.upsertRoomLocal(updated);
  }
}

async function configureMemberConnection(
  connectionId: string,
  member: TeamMember,
  systemPromptPayload: Record<string, unknown>,
): Promise<string | undefined> {
  const state = await request<RpcSessionState>({ type: "get_state" }, 20_000, connectionId);
  if (member.provider && member.modelId) {
    const cur = state.model;
    if (!cur || cur.provider !== member.provider || cur.id !== member.modelId) {
      await request(
        { type: "set_model", provider: member.provider, modelId: member.modelId },
        20_000,
        connectionId,
      ).catch(() => undefined);
    }
  }
  if (member.thinkingLevel) {
    await request(
      { type: "set_thinking_level", level: member.thinkingLevel as "low" | "medium" | "high" },
      15_000,
      connectionId,
    ).catch(() => undefined);
  }
  await request(
    {
      type: "prompt",
      message: `/gui-team-context ${JSON.stringify(systemPromptPayload)}`,
    },
    20_000,
    connectionId,
  );
  const refreshed = await request<RpcSessionState>({ type: "get_state" }, 15_000, connectionId).catch(
    () => state,
  );
  return refreshed?.sessionFile ?? state.sessionFile;
}

async function ensureMemberChatConnection(
  room: TeamRoom,
  member: TeamMember,
  historySnapshot: string,
): Promise<{ connectionId: string; isManagedTeamConn: boolean; sessionPath?: string }> {
  const participant = room.participants.find((p) => p.memberId === member.id);
  const savedSessionPath = participant?.piSessionPath;
  const foregroundConn = useWorkspace.getState().connectionId;

  let connectionId = savedSessionPath ? connectionOwningSession(savedSessionPath) ?? "" : "";
  let isManagedTeamConn = connectionId.includes("#team:");

  if (!connectionId || !hasWorkspaceConnection(connectionId)) {
    const targetId = `${room.projectCwd}#team:chat:${room.id}:${member.id}`;
    connectionId =
      (await openWorkspaceConnection(room.projectCwd, targetId, {
        keepTranscript: true,
        background: true,
        ...(savedSessionPath ? { sessionPath: savedSessionPath } : {}),
      })) || targetId;
    isManagedTeamConn = true;
    if (foregroundConn && foregroundConn !== connectionId) {
      restoreProjectRoute(room.projectCwd, foregroundConn);
    }
  }

  clearIdleRelease(connectionId);

  const store = useTeamStore.getState();
  const systemPrompt = buildTeamSystemPrompt({
    lane: "chat",
    room,
    member,
    members: store.members,
    tasks: store.tasks,
  });
  const rosterSummary = buildRosterSummary(room, store.members, store.tasks);

  const sessionPath = await configureMemberConnection(connectionId, member, {
    lane: "chat",
    roomId: room.id,
    roomName: room.name,
    memberId: member.id,
    memberName: member.name,
    isSteward: room.stewardMemberId === member.id,
    systemPrompt,
    rosterSummary,
    historySnapshot,
  });

  if (sessionPath && sessionPath !== savedSessionPath) {
    const updatedRoom = await apiTeamRoomUpdate({
      roomId: room.id,
      participantPatches: [{ memberId: member.id, piSessionPath: sessionPath }],
    }).catch(() => null);
    if (updatedRoom) useTeamStore.getState().upsertRoomLocal(updatedRoom);
  }

  return { connectionId, isManagedTeamConn, sessionPath };
}

async function refreshMemberContextFraction(
  roomId: string,
  memberId: string,
  connectionId: string,
): Promise<void> {
  try {
    const stats = await request<SessionStatsData>({ type: "get_session_stats" }, 15_000, connectionId);
    const meter = contextMeterUsage(stats?.contextUsage);
    if (!meter || meter.window <= 0) return;
    const fraction = Math.min(1, Math.max(0, meter.used / meter.window));
    useTeamStore.getState().patchMemberTelemetry(roomId, memberId, { ctxFraction: fraction });
    const updatedRoom = await apiTeamRoomUpdate({
      roomId,
      participantPatches: [{ memberId, ctxFraction: fraction }],
    }).catch(() => null);
    if (updatedRoom) useTeamStore.getState().upsertRoomLocal(updatedRoom);
  } catch {
    /* ignore transient stats error */
  }
}

/** Enqueue a serial wake-up on a member's chat lane (parallel across different members!). */
function enqueueMemberWake(
  roomId: string,
  memberId: string,
  trigger: TeamTimelineEntry,
  replyEntry: TeamTimelineEntry,
  isLastBudgetWake = false,
  images?: TeamPromptImage[],
): void {
  const chainKey = memberTelemetryKey(roomId, memberId);
  const prev = memberChains.get(chainKey) ?? Promise.resolve();
  const next = prev
    .catch(() => undefined)
    .then(() =>
      executeMemberChatWake(roomId, memberId, trigger, replyEntry, isLastBudgetWake, images),
    );
  memberChains.set(chainKey, next);
  const cleanup = () => {
    if (memberChains.get(chainKey) === next) memberChains.delete(chainKey);
  };
  void next.then(cleanup, cleanup);
}

async function executeMemberChatWake(
  roomId: string,
  memberId: string,
  trigger: TeamTimelineEntry,
  replyEntry: TeamTimelineEntry,
  isLastBudgetWake: boolean,
  images?: TeamPromptImage[],
): Promise<void> {
  const store = useTeamStore.getState();
  const room = store.rooms.find((r) => r.id === roomId);
  const member = store.members.find((m) => m.id === memberId);
  if (!room || !member) return;

  const participant = room.participants.find((p) => p.memberId === memberId);
  const timeline = store.timelines[roomId] ?? [];
  const memberNameOf = (id: string) =>
    useTeamStore.getState().members.find((m) => m.id === id)?.name ?? id;

  const briefing = buildMemberBriefing({
    roomName: room.name,
    memberId,
    lastSeenSeq: participant?.lastSeenSeq ?? 0,
    timeline,
    trigger,
    memberNameOf,
    isLastBudgetWake,
  });

  store.patchMemberTelemetry(roomId, memberId, {
    chatStatus: "working",
    tokensPerSec: null,
    lastActiveAt: Date.now(),
  });

  const workingRow = await apiTeamTimelinePatch(roomId, replyEntry.id, {
    status: "working",
  }).catch(() => ({ ...replyEntry, status: "working" as const }));
  useTeamStore.getState().upsertTimelineEntryLocal(roomId, workingRow);

  let connectionId = "";
  let isManagedTeamConn = false;

  try {
    const conn = await ensureMemberChatConnection(room, member, briefing.historySnapshot);
    connectionId = conn.connectionId;
    isManagedTeamConn = conn.isManagedTeamConn;

    useTeamStore.getState().patchMemberTelemetry(roomId, memberId, {
      connectionId,
      chatStatus: "working",
    });

    // Advance `lastSeenSeq` now that the briefing is built for this wake.
    if (briefing.newSeenSeq > (participant?.lastSeenSeq ?? 0)) {
      const updatedRoom = await apiTeamRoomUpdate({
        roomId,
        participantPatches: [{ memberId, lastSeenSeq: briefing.newSeenSeq }],
      }).catch(() => null);
      if (updatedRoom) useTeamStore.getState().upsertRoomLocal(updatedRoom);
    }

    const turnStartedAt = Date.now();
    let firstDeltaAt = 0;
    let estimatedTokens = 0;
    let streamedText = "";
    const toolSteps: TeamToolStepRecord[] = [];
    let latestHeadline = "正在分析与推理…";
    let flushTimer: number | null = null;
    const handledEvents = new Set<number>();
    let lastArtifactRaw = "";

    const buildProcessSummary = (): TeamProcessSummary => ({
      stepCount: Math.max(toolSteps.length, streamedText ? 1 : 0),
      headline: latestHeadline,
      durationMs: Date.now() - turnStartedAt,
      tools: [...toolSteps],
    });

    const flushLiveEntry = () => {
      flushTimer = null;
      const currentRows = useTeamStore.getState().timelines[roomId] ?? [];
      const cur = currentRows.find((r) => r.id === replyEntry.id) ?? workingRow;
      useTeamStore.getState().upsertTimelineEntryLocal(roomId, {
        ...cur,
        status: "working",
        text: streamedText,
        data: {
          ...cur.data,
          processSummary: buildProcessSummary(),
        },
        updatedAt: Date.now(),
      });
    };

    const scheduleLiveFlush = () => {
      if (flushTimer === null) {
        flushTimer = window.setTimeout(flushLiveEntry, 56);
      }
    };

    await new Promise<void>((resolve, reject) => {
      let finalAssistant: PiMessage | undefined;
      const unsub = subscribeSessionEvents(connectionId, ({ event }) => {
        if (event.type === "message_update") {
          const ame = event.assistantMessageEvent;
          if (ame?.type === "text_delta" && typeof ame.delta === "string") {
            if (!firstDeltaAt) firstDeltaAt = Date.now();
            streamedText += ame.delta;
            estimatedTokens += estimateDeltaTokens(ame.delta);
            const elapsedSec = Math.max(0.25, (Date.now() - firstDeltaAt) / 1000);
            useTeamStore.getState().patchMemberTelemetry(roomId, memberId, {
              tokensPerSec: Math.max(1, Math.round(estimatedTokens / elapsedSec)),
            });
            scheduleLiveFlush();
          } else if (ame?.type === "thinking_delta" && typeof ame.delta === "string") {
            if (!firstDeltaAt) firstDeltaAt = Date.now();
            estimatedTokens += estimateDeltaTokens(ame.delta);
            const elapsedSec = Math.max(0.25, (Date.now() - firstDeltaAt) / 1000);
            useTeamStore.getState().patchMemberTelemetry(roomId, memberId, {
              tokensPerSec: Math.max(1, Math.round(estimatedTokens / elapsedSec)),
            });
          }
          return;
        }

        if (event.type === "tool_execution_start") {
          const toolName = String(event.toolName ?? "tool");
          const argPreview = summarizeToolArgs(toolName, event.args);
          latestHeadline = `已执行 ${toolName}${argPreview ? ` · ${argPreview}` : ""}`;
          toolSteps.push({
            id: String(event.toolCallId ?? `t-${toolSteps.length + 1}`),
            name: toolName,
            summary: argPreview || toolName,
          });
          scheduleLiveFlush();
          return;
        }

        if (event.type === "tool_execution_end") {
          const existing = toolSteps.find((t) => t.id === event.toolCallId);
          if (existing) {
            existing.durationMs = typeof event.durationMs === "number" ? event.durationMs : undefined;
            existing.isError = event.isError === true;
          }
          scheduleLiveFlush();
          return;
        }

        if (event.type === "extension_ui_request" && event.method === "setStatus") {
          if (event.statusKey === "gui-team-steps" && typeof event.statusText === "string") {
            try {
              const parsed = JSON.parse(event.statusText) as { steps?: TeamStep[] };
              if (Array.isArray(parsed.steps)) {
                useTeamStore.getState().patchMemberSteps(roomId, memberId, parsed.steps);
              }
            } catch {
              /* ignore malformed status */
            }
            return;
          }

          if (event.statusKey === "gui-artifact" && typeof event.statusText === "string") {
            if (event.statusText !== lastArtifactRaw) {
              lastArtifactRaw = event.statusText;
              void handleTeamArtifactEvent(roomId, memberId, replyEntry.id, room.projectCwd, event.statusText);
            }
            return;
          }

          if (event.statusKey === "gui-team-event" && typeof event.statusText === "string") {
            try {
              const payload = JSON.parse(event.statusText) as Record<string, unknown>;
              const seq = typeof payload.seq === "number" ? payload.seq : -1;
              if (seq > 0 && !handledEvents.has(seq)) {
                handledEvents.add(seq);
                void handleTeamExtensionEvent(roomId, memberId, replyEntry.id, payload);
              }
            } catch {
              /* ignore malformed event */
            }
          }
          return;
        }

        if (event.type === "message_end" && event.message?.role === "assistant") {
          finalAssistant = event.message;
          const plain = messagePlainText(event.message);
          if (plain.trim()) streamedText = plain;
          return;
        }

        if (event.type === "agent_settled") {
          unsub();
          if (flushTimer !== null) {
            window.clearTimeout(flushTimer);
            flushTimer = null;
          }
          if (event.aborted) {
            reject(new Error("__ABORTED__"));
          } else if (finalAssistant?.stopReason === "error") {
            reject(new Error(finalAssistant.errorMessage || "模型请求失败"));
          } else {
            resolve();
          }
        }
      });

      void sendPrompt(
        {
          type: "prompt",
          message: briefing.promptText,
          ...(images?.length ? { images } : {}),
        },
        connectionId,
        false,
      ).catch(
        (err) => {
          unsub();
          reject(err);
        },
      );
    });

    const finalProcess: TeamProcessSummary = {
      stepCount: Math.max(toolSteps.length, 1),
      headline:
        toolSteps.length > 0
          ? latestHeadline
          : `完成推理与回复`,
      durationMs: Date.now() - turnStartedAt,
      tools: toolSteps,
    };

    const doneRow = await apiTeamTimelinePatch(roomId, replyEntry.id, {
      status: "done",
      text: streamedText.trim() || "（已完成工具操作）",
      data: { processSummary: finalProcess },
    });
    useTeamStore.getState().upsertTimelineEntryLocal(roomId, doneRow);
    await refreshMemberContextFraction(roomId, memberId, connectionId);
  } catch (error) {
    const aborted = error instanceof Error && error.message === "__ABORTED__";
    const reason = aborted ? "已手动停止" : error instanceof Error ? error.message : String(error);
    const failedRow = await apiTeamTimelinePatch(roomId, replyEntry.id, {
      status: aborted ? "stopped" : "failed",
      text: replyEntry.text || (aborted ? "（已中止本轮回复）" : `执行出错：${reason}`),
    }).catch(() => null);
    if (failedRow) useTeamStore.getState().upsertTimelineEntryLocal(roomId, failedRow);
  } finally {
    useTeamStore.getState().patchMemberTelemetry(roomId, memberId, {
      chatStatus: "idle",
      tokensPerSec: null,
      lastActiveAt: Date.now(),
    });
    if (connectionId) scheduleIdleRelease(connectionId, isManagedTeamConn);
  }
}

function summarizeToolArgs(toolName: string, rawArgs: unknown): string {
  if (!rawArgs || typeof rawArgs !== "object") return "";
  const args = rawArgs as Record<string, unknown>;
  if (typeof args.title === "string") return args.title.slice(0, 36);
  if (typeof args.path === "string") return args.path.split(/[\\/]/).at(-1) ?? args.path;
  if (typeof args.command === "string") return args.command.replace(/\s+/g, " ").trim().slice(0, 40);
  if (toolName === "team_mention" && Array.isArray(args.members)) {
    return `@${args.members.join(" @")}`;
  }
  return "";
}

async function handleTeamArtifactEvent(
  roomId: string,
  memberId: string,
  turnMessageId: string,
  projectCwd: string,
  rawJson: string,
): Promise<void> {
  try {
    const payload = JSON.parse(rawJson) as {
      id?: string;
      kind?: ArtifactKind;
      title?: string;
      body?: string;
    };
    if (!payload.body?.trim()) return;
    const artifactId = payload.id ?? `artifact-${Date.now().toString(36)}`;
    const kind: ArtifactKind = payload.kind === "html" ? "html" : "document";
    const title = payload.title?.trim() || "未命名产物";
    await saveArtifact({
      id: artifactId,
      kind,
      title,
      body: payload.body,
      sourceCwd: projectCwd,
    });
    const nextVersion = (artifactVersions.get(artifactId) ?? 0) + 1;
    artifactVersions.set(artifactId, nextVersion);
    const card = await apiTeamTimelineAppend({
      roomId,
      kind: "artifact_card",
      authorKind: "member",
      memberId,
      turnMessageId,
      status: "done",
      text: title,
      data: {
        artifact: {
          id: artifactId,
          title,
          kind,
          version: nextVersion,
          subtitle: kind === "html" ? "交互预览稿" : "设计文档",
        },
      },
    });
    useTeamStore.getState().upsertTimelineEntryLocal(roomId, card);
  } catch (err) {
    console.warn("[team] artifact card failed", err);
  }
}

async function handleTeamExtensionEvent(
  roomId: string,
  senderMemberId: string,
  turnMessageId: string,
  payload: Record<string, unknown>,
): Promise<void> {
  const store = useTeamStore.getState();
  const room = store.rooms.find((r) => r.id === roomId);
  if (!room) return;
  const roomMembers = room.participants
    .map((p) => store.members.find((m) => m.id === p.memberId))
    .filter((m): m is TeamMember => Boolean(m));

  const type = payload.type;

  if (type === "mention") {
    const rawNames = Array.isArray(payload.members)
      ? payload.members.filter((m): m is string => typeof m === "string")
      : [];
    const message = typeof payload.message === "string" ? payload.message.trim() : "";
    if (!message) return;
    const { ids } = resolveNamedMembers(rawNames, roomMembers, senderMemberId);
    const nextSpent = room.wakeSpent + (ids.length > 0 ? 1 : 0);
    const verdict = judgeWakeBudget(nextSpent);
    const updatedRoom = await apiTeamRoomUpdate({ roomId, wakeSpent: nextSpent }).catch(() => room);
    useTeamStore.getState().upsertRoomLocal(updatedRoom);

    const mentionEntry = await apiTeamTimelineAppend({
      roomId,
      kind: "mention",
      authorKind: "member",
      memberId: senderMemberId,
      turnMessageId,
      status: "done",
      text: message,
      mentions: ids,
      data: { woke: verdict === "capped" ? [] : ids },
    });
    useTeamStore.getState().upsertTimelineEntryLocal(roomId, mentionEntry);

    if (verdict !== "capped") {
      for (const targetId of ids) {
        const queuedReply = await apiTeamTimelineAppend({
          roomId,
          kind: "reply",
          authorKind: "member",
          memberId: targetId,
          replyToId: mentionEntry.id,
          status: "queued",
          text: "",
        });
        useTeamStore.getState().upsertTimelineEntryLocal(roomId, queuedReply);
        useTeamStore.getState().patchMemberTelemetry(roomId, targetId, { chatStatus: "queued" });
        enqueueMemberWake(roomId, targetId, mentionEntry, queuedReply, verdict === "wake_last");
      }
    }
    return;
  }

  if (type === "draft_task" || type === "create_task") {
    const raw = (type === "draft_task" ? payload.draft : payload.task) as Record<string, unknown> | undefined;
    if (!raw) return;
    const title = typeof raw.title === "string" ? raw.title.trim() : "";
    const description = typeof raw.description === "string" ? raw.description.trim() : "";
    if (!title || !description) return;
    const acceptanceCriteria = Array.isArray(raw.acceptanceCriteria)
      ? raw.acceptanceCriteria.filter((c): c is string => typeof c === "string")
      : [];
    const rawAssignee = typeof raw.assignee === "string" ? raw.assignee : "";
    const nonCaptainMembers = roomMembers.filter((m) => m.systemRole !== "captain");
    const resolved = resolveNamedMembers([rawAssignee], nonCaptainMembers);
    const assigneeMemberId =
      resolved.ids[0] ??
      (nonCaptainMembers.find((m) => m.id === senderMemberId)?.id ||
        nonCaptainMembers[0]?.id ||
        senderMemberId);
    const assigneeName = store.members.find((m) => m.id === assigneeMemberId)?.name ?? assigneeMemberId;
    const workspaceMode = raw.workspace === "local" ? "local" : "worktree";
    const baseBranch = typeof raw.baseBranch === "string" ? raw.baseBranch : undefined;

    if (type === "draft_task") {
      const draftRow = await apiTeamTimelineAppend({
        roomId,
        kind: "task_draft",
        authorKind: "member",
        memberId: senderMemberId,
        turnMessageId,
        status: "done",
        text: title,
        data: {
          draft: {
            title,
            description,
            acceptanceCriteria,
            assigneeMemberId,
            assigneeName,
            workspaceMode,
            baseBranch,
          },
        },
      });
      useTeamStore.getState().upsertTimelineEntryLocal(roomId, draftRow);
      const refreshedBoot = await apiTeamBootstrap().catch(() => null);
      if (refreshedBoot) useTeamStore.getState().applyBootstrap(refreshedBoot);
    } else {
      await confirmOrCreateTeamTask({
        projectCwd: room.projectCwd,
        roomId,
        turnMessageId,
        title,
        description,
        acceptanceCriteria,
        createdByMember: senderMemberId,
        assigneeMemberId,
        workspaceMode,
        baseBranch,
      });
    }
  }
}

/** Send a user message into a Team Room: routes to `@mentions` or Steward, or steers an active turn. */
export async function sendTeamUserMessage(input: {
  roomId: string;
  text: string;
  explicitMentions?: string[];
  steerIfBusy?: boolean;
  images?: TeamPromptImage[];
}): Promise<void> {
  const clean = input.text.trim();
  const images = input.images?.length ? input.images : undefined;
  if (!clean && !images?.length) return;
  const displayText = clean || (images ? `[图片 × ${images.length}]` : "");
  const store = useTeamStore.getState();
  const room = store.rooms.find((r) => r.id === input.roomId);
  if (!room) return;

  const roomMembers = room.participants
    .map((p) => store.members.find((m) => m.id === p.memberId))
    .filter((m): m is TeamMember => Boolean(m));

  const inlineMentions = extractMentionedMembers(displayText, roomMembers);
  const allMentions = [...new Set([...(input.explicitMentions ?? []), ...inlineMentions])];
  const routing = routeTeamUserMessage({
    kind: room.kind,
    participantIds: room.participants.map((p) => p.memberId),
    stewardMemberId: room.stewardMemberId,
    mentionedIds: allMentions,
  });

  const userRow = await apiTeamTimelineAppend({
    roomId: room.id,
    kind: "user",
    authorKind: "user",
    status: "done",
    text: displayText,
    mentions: routing.named,
    data: { woke: routing.targets },
  });
  useTeamStore.getState().upsertTimelineEntryLocal(room.id, userRow);
  const refreshedRoom = await apiTeamRoomGet(room.id).catch(() => null);
  if (refreshedRoom) useTeamStore.getState().upsertRoomLocal(refreshedRoom.room);

  if (routing.targets.length === 0) {
    const sysRow = await apiTeamTimelineAppend({
      roomId: room.id,
      kind: "system",
      authorKind: "system",
      status: "done",
      text: "未指定 @成员 且当前群未设置群主理人，请在右侧指定主理人或输入 @ 点名成员。",
    });
    useTeamStore.getState().upsertTimelineEntryLocal(room.id, sysRow);
    return;
  }

  for (const targetId of routing.targets) {
    const tele = useTeamStore.getState().liveTelemetry[memberTelemetryKey(room.id, targetId)];
    // Mid-flight steering when the target member is actively generating!
    if (
      input.steerIfBusy !== false &&
      tele?.chatStatus === "working" &&
      tele.connectionId &&
      hasWorkspaceConnection(tele.connectionId)
    ) {
      await request(
        { type: "steer", message: displayText, ...(images ? { images } : {}) },
        30_000,
        tele.connectionId,
      ).catch(report);
      continue;
    }

    const queuedReply = await apiTeamTimelineAppend({
      roomId: room.id,
      kind: "reply",
      authorKind: "member",
      memberId: targetId,
      replyToId: userRow.id,
      status: "queued",
      text: "",
    });
    useTeamStore.getState().upsertTimelineEntryLocal(room.id, queuedReply);
    useTeamStore.getState().patchMemberTelemetry(room.id, targetId, { chatStatus: "queued" });
    enqueueMemberWake(room.id, targetId, userRow, queuedReply, false, images);
  }
}

/** Stop a running member reply in a room. */
export async function stopTeamMemberReply(roomId: string, memberId: string): Promise<void> {
  const tele = useTeamStore.getState().liveTelemetry[memberTelemetryKey(roomId, memberId)];
  if (!tele?.connectionId || !hasWorkspaceConnection(tele.connectionId)) return;
  useTeamStore.getState().patchMemberTelemetry(roomId, memberId, { chatStatus: "stopping" });
  await stop(tele.connectionId).catch(report);
}

/** Manually compact a member's independent Pi context (triggers `ContextRing` sweep animation!). */
export async function compactTeamMemberContext(roomId: string, memberId: string): Promise<void> {
  const store = useTeamStore.getState();
  const room = store.rooms.find((r) => r.id === roomId);
  const member = store.members.find((m) => m.id === memberId);
  if (!room || !member) return;
  const participant = room.participants.find((p) => p.memberId === memberId);
  if (!participant?.piSessionPath) {
    toast.info(`${member.name} 尚未产生对话上下文，无需压缩`);
    return;
  }
  const tele = store.liveTelemetry[memberTelemetryKey(roomId, memberId)];
  if (tele?.chatStatus === "working" || tele?.compacting) return;

  store.patchMemberTelemetry(roomId, memberId, { compacting: true });
  let connectionId = "";
  let isManaged = false;
  try {
    const conn = await ensureMemberChatConnection(room, member, "");
    connectionId = conn.connectionId;
    isManaged = conn.isManagedTeamConn;
    await request({ type: "compact" }, 300_000, connectionId);
    await refreshMemberContextFraction(roomId, memberId, connectionId);
    toast.success(`已完成 ${member.name} 的上下文压缩`);
  } catch (err) {
    toast.error(`${member.name} 上下文压缩失败：${err instanceof Error ? err.message : String(err)}`);
  } finally {
    useTeamStore.getState().patchMemberTelemetry(roomId, memberId, { compacting: false });
    if (connectionId) scheduleIdleRelease(connectionId, isManaged);
  }
}

/** Confirm a `task_draft` card (or create a task directly) and launch its isolated Worktree Pi session! */
export async function confirmOrCreateTeamTask(input: {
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
}): Promise<TeamTask> {
  const result = await apiTeamTaskCreateOrConfirm(input);
  const store = useTeamStore.getState();
  store.upsertTaskLocal(result.task);
  if (result.entry && input.roomId) {
    store.upsertTimelineEntryLocal(input.roomId, result.entry);
  }
  const boot = await apiTeamBootstrap().catch(() => null);
  if (boot) store.applyBootstrap(boot);

  enqueueTaskRun(result.task.id);
  return result.task;
}

export async function discardTeamDraft(roomId: string, entryId: string): Promise<void> {
  const updated = await apiTeamDraftDiscard(roomId, entryId);
  useTeamStore.getState().upsertTimelineEntryLocal(roomId, updated);
  const boot = await apiTeamBootstrap().catch(() => null);
  if (boot) useTeamStore.getState().applyBootstrap(boot);
}

function enqueueTaskRun(taskId: string, continuationPrompt?: string): void {
  const prev = taskChains.get(taskId) ?? Promise.resolve();
  const next = prev
    .catch(() => undefined)
    .then(() => executeTeamTaskRun(taskId, continuationPrompt));
  taskChains.set(taskId, next);
  const cleanup = () => {
    if (taskChains.get(taskId) === next) taskChains.delete(taskId);
  };
  void next.then(cleanup, cleanup);
}

async function executeTeamTaskRun(taskId: string, continuationPrompt?: string): Promise<void> {
  let task = useTeamStore.getState().tasks.find((t) => t.id === taskId);
  if (!task) return;
  const member = useTeamStore.getState().members.find((m) => m.id === task!.assigneeMemberId);
  if (!member) return;
  const room = task.roomId
    ? useTeamStore.getState().rooms.find((r) => r.id === task!.roomId)
    : undefined;

  let execCwd = task.worktreeCwd || task.projectCwd;
  let sessionPath = task.taskSessionPath;

  // Provision isolated `orbit/task-<N>` git worktree on first run when requested!
  if (task.workspaceMode === "worktree" && !task.worktreeCwd) {
    try {
      const wt = await invoke<CreatedWorktree>("create_session_worktree", {
        project: task.projectCwd,
        cwd: task.projectCwd,
        base: task.baseBranch || "HEAD",
        includeChanges: false,
        fetchLatest: false,
        branchSlug: `task-${task.number}`,
      });
      rememberWorktreeProjects([{ cwd: wt.cwd, project: task.projectCwd }]);
      execCwd = wt.cwd;
      sessionPath = wt.sessionPath;
      task = await apiTeamTaskPatch(task.id, {
        status: "in_progress",
        worktreeId: wt.id,
        worktreeCwd: wt.cwd,
        branch: wt.branch,
        taskSessionPath: wt.sessionPath,
      });
      useTeamStore.getState().upsertTaskLocal(task);
    } catch {
      // Non-git folder fallback: run cleanly in projectCwd (`local`).
      execCwd = task.projectCwd;
      task = await apiTeamTaskPatch(task.id, { status: "in_progress" });
      useTeamStore.getState().upsertTaskLocal(task);
    }
  } else if (task.status !== "in_progress") {
    task = await apiTeamTaskPatch(task.id, {
      status: "in_progress",
      externalWaitNote: null,
    });
    useTeamStore.getState().upsertTaskLocal(task);
  }

  const foregroundConn = useWorkspace.getState().connectionId;
  const targetConnId = `${execCwd}#team:task:${task.id}`;
  let connectionId = sessionPath ? connectionOwningSession(sessionPath) ?? "" : "";
  if (!connectionId || !hasWorkspaceConnection(connectionId)) {
    connectionId =
      (await openWorkspaceConnection(execCwd, targetConnId, {
        keepTranscript: true,
        background: true,
        ...(sessionPath ? { sessionPath } : {}),
      })) || targetConnId;
    if (foregroundConn && foregroundConn !== connectionId) {
      restoreProjectRoute(execCwd, foregroundConn);
    }
  }

  clearIdleRelease(connectionId);
  useTeamStore.getState().patchTaskTelemetry(task.id, {
    running: true,
    connectionId,
    tokensPerSec: null,
    phase: "正在准备执行环境…",
  });

  try {
    const store = useTeamStore.getState();
    const systemPrompt = buildTeamSystemPrompt({
      lane: "task",
      room,
      member,
      members: store.members,
      tasks: store.tasks,
      task,
    });
    const rosterSummary = room ? buildRosterSummary(room, store.members, store.tasks) : "";
    const actualSessionPath = await configureMemberConnection(connectionId, member, {
      lane: "task",
      roomId: room?.id,
      roomName: room?.name,
      memberId: member.id,
      memberName: member.name,
      systemPrompt,
      rosterSummary,
      taskId: task.id,
      taskNumber: task.number,
    });

    if (actualSessionPath && actualSessionPath !== sessionPath) {
      sessionPath = actualSessionPath;
      task = await apiTeamTaskPatch(task.id, { taskSessionPath: actualSessionPath });
      useTeamStore.getState().upsertTaskLocal(task);
    }

    const promptToSend = continuationPrompt || buildTaskInitialPrompt(task, room?.name);
    let firstDeltaAt = 0;
    let estimatedTokens = 0;
    let lastAssistantText = "";
    let explicitFinish = false;
    const handledSeqs = new Set<number>();

    await new Promise<void>((resolve, reject) => {
      let finalMsg: PiMessage | undefined;
      const unsub = subscribeSessionEvents(connectionId, ({ event }) => {
        if (event.type === "message_update") {
          const ame = event.assistantMessageEvent;
          if (
            (ame?.type === "text_delta" || ame?.type === "thinking_delta") &&
            typeof ame.delta === "string"
          ) {
            if (!firstDeltaAt) firstDeltaAt = Date.now();
            estimatedTokens += estimateDeltaTokens(ame.delta);
            const sec = Math.max(0.25, (Date.now() - firstDeltaAt) / 1000);
            useTeamStore.getState().patchTaskTelemetry(task!.id, {
              tokensPerSec: Math.max(1, Math.round(estimatedTokens / sec)),
            });
          }
          return;
        }

        if (event.type === "tool_execution_start") {
          useTeamStore.getState().patchTaskTelemetry(task!.id, {
            phase: `执行 ${String(event.toolName ?? "tool")}`,
          });
          return;
        }

        if (event.type === "extension_ui_request" && event.method === "setStatus") {
          if (event.statusKey === "gui-team-steps" && typeof event.statusText === "string") {
            try {
              const parsed = JSON.parse(event.statusText) as { steps?: TeamStep[] };
              if (Array.isArray(parsed.steps)) {
                void apiTeamTaskPatch(task!.id, { steps: parsed.steps }).then((saved) => {
                  useTeamStore.getState().upsertTaskLocal(saved);
                });
                if (room) {
                  useTeamStore.getState().patchMemberSteps(room.id, member.id, parsed.steps);
                }
              }
            } catch {
              /* ignore */
            }
            return;
          }

          if (event.statusKey === "gui-team-event" && typeof event.statusText === "string") {
            try {
              const ev = JSON.parse(event.statusText) as Record<string, unknown>;
              const seq = typeof ev.seq === "number" ? ev.seq : -1;
              if (seq > 0 && !handledSeqs.has(seq)) {
                handledSeqs.add(seq);
                if (ev.type === "wait_external") {
                  explicitFinish = true;
                  const note = typeof ev.summary === "string" ? ev.summary : "等待外部依赖";
                  void apiTeamTaskPatch(task!.id, {
                    status: "wait_external",
                    externalWaitNote: note,
                  }).then((saved) => useTeamStore.getState().upsertTaskLocal(saved));
                } else if (ev.type === "finish_task") {
                  explicitFinish = true;
                  const outcome = ev.outcome === "blocked" ? "blocked" : "in_review";
                  const summary = typeof ev.summary === "string" ? ev.summary : "";
                  const notify = Array.isArray(ev.notify)
                    ? ev.notify.filter((n): n is string => typeof n === "string")
                    : [];
                  void finalizeTaskAndNotifyGroup(task!.id, member, outcome, summary, notify);
                }
              }
            } catch {
              /* ignore */
            }
          }
          return;
        }

        if (event.type === "message_end" && event.message?.role === "assistant") {
          finalMsg = event.message;
          const plain = messagePlainText(event.message).trim();
          if (plain) lastAssistantText = plain;
          return;
        }

        if (event.type === "agent_settled") {
          unsub();
          if (event.aborted) reject(new Error("__ABORTED__"));
          else if (finalMsg?.stopReason === "error") {
            reject(new Error(finalMsg.errorMessage || "后台任务执行出错"));
          } else {
            resolve();
          }
        }
      });

      void sendPrompt({ type: "prompt", message: promptToSend }, connectionId, false).catch(
        (err) => {
          unsub();
          reject(err);
        },
      );
    });

    // Fallback if the model completed cleanly without calling `finish_task` explicitly.
    if (!explicitFinish) {
      await finalizeTaskAndNotifyGroup(
        task.id,
        member,
        "in_review",
        lastAssistantText || "已完成后台任务修改，请审查工作树变更。",
        [],
      );
    }
  } catch (error) {
    const aborted = error instanceof Error && error.message === "__ABORTED__";
    if (!aborted) {
      const reason = error instanceof Error ? error.message : String(error);
      const blocked = await apiTeamTaskPatch(task.id, {
        status: "blocked",
        resultSummary: `执行异常：${reason}`,
      }).catch(() => null);
      if (blocked) useTeamStore.getState().upsertTaskLocal(blocked);
    }
  } finally {
    useTeamStore.getState().patchTaskTelemetry(task.id, {
      running: false,
      tokensPerSec: null,
      phase: "",
    });
    scheduleIdleRelease(connectionId, true);
    const boot = await apiTeamBootstrap().catch(() => null);
    if (boot) useTeamStore.getState().applyBootstrap(boot);
  }
}

async function finalizeTaskAndNotifyGroup(
  taskId: string,
  executor: TeamMember,
  outcome: "in_review" | "blocked",
  summary: string,
  notifyNames: string[],
): Promise<void> {
  const updated = await apiTeamTaskPatch(taskId, {
    status: outcome,
    resultSummary: summary,
    incrementGroupWake: true,
    comment: {
      authorKind: "member",
      memberId: executor.id,
      text: summary,
    },
  });
  useTeamStore.getState().upsertTaskLocal(updated);

  if (!updated.roomId) return;
  const store = useTeamStore.getState();
  const room = store.rooms.find((r) => r.id === updated.roomId);
  if (!room) return;

  const roomMembers = room.participants
    .map((p) => store.members.find((m) => m.id === p.memberId))
    .filter((m): m is TeamMember => Boolean(m));

  const wakeTargets: string[] = [];
  if (
    room.stewardMemberId &&
    room.stewardMemberId !== executor.id &&
    room.participants.some((p) => p.memberId === room.stewardMemberId)
  ) {
    wakeTargets.push(room.stewardMemberId);
  }
  const extra = resolveNamedMembers(notifyNames, roomMembers, executor.id);
  for (const id of extra.ids) {
    if (!wakeTargets.includes(id)) wakeTargets.push(id);
  }

  const withinBudget = updated.groupWakesSpent <= GROUP_WAKE_BUDGET;
  const actualWakes = withinBudget ? wakeTargets : [];
  const label = outcome === "in_review" ? "已完成并提交待审" : "遇到阻塞需协助";
  const branchNote = updated.branch ? `（分支 \`${updated.branch}\`）` : "";

  const reportRow = await apiTeamTimelineAppend({
    roomId: room.id,
    kind: "reply",
    authorKind: "member",
    memberId: executor.id,
    status: "done",
    text: `**任务 #${updated.number} ${updated.title}** ${label}${branchNote}：\n\n${summary}`,
    mentions: actualWakes,
    data: {
      taskId: updated.id,
      taskNumber: updated.number,
      taskWake: updated.id,
      woke: actualWakes,
    },
  });
  useTeamStore.getState().upsertTimelineEntryLocal(room.id, reportRow);

  for (const targetId of actualWakes) {
    const queuedReply = await apiTeamTimelineAppend({
      roomId: room.id,
      kind: "reply",
      authorKind: "member",
      memberId: targetId,
      replyToId: reportRow.id,
      status: "queued",
      text: "",
    });
    useTeamStore.getState().upsertTimelineEntryLocal(room.id, queuedReply);
    useTeamStore.getState().patchMemberTelemetry(room.id, targetId, { chatStatus: "queued" });
    enqueueMemberWake(room.id, targetId, reportRow, queuedReply, false);
  }
}

/** Comment on a task: steers the active run if running, else resumes the task's persistent Worktree session! */
export async function commentOnTeamTask(taskId: string, text: string): Promise<void> {
  const clean = text.trim();
  if (!clean) return;
  const updated = await apiTeamTaskPatch(taskId, {
    resetGroupWake: true,
    comment: { authorKind: "user", text: clean },
  });
  useTeamStore.getState().upsertTaskLocal(updated);
  if (updated.status === "done" || updated.status === "cancelled") return;

  const tele = useTeamStore.getState().taskTelemetry[taskId];
  if (tele?.running && tele.connectionId && hasWorkspaceConnection(tele.connectionId)) {
    await request({ type: "steer", message: clean }, 30_000, tele.connectionId).catch(report);
    return;
  }
  enqueueTaskRun(
    taskId,
    `用户对任务 #${updated.number}（当前状态：${updated.status}）发表了新评论/反馈：\n\n${clean}\n\n请在当前工作树继续处理，完成后调用 finish_task 汇报最新结果。`,
  );
}

/** Stop an in-flight background task run. */
export async function stopTeamTaskRun(taskId: string): Promise<void> {
  const tele = useTeamStore.getState().taskTelemetry[taskId];
  if (tele?.connectionId && hasWorkspaceConnection(tele.connectionId)) {
    await stop(tele.connectionId).catch(report);
  }
}

/** Mark a task done or cancelled (and stop any active run). */
export async function setTeamTaskStatus(
  taskId: string,
  status: TeamTask["status"],
): Promise<void> {
  if (status === "done" || status === "cancelled") {
    await stopTeamTaskRun(taskId);
  }
  const updated = await apiTeamTaskPatch(taskId, { status });
  useTeamStore.getState().upsertTaskLocal(updated);
  const boot = await apiTeamBootstrap().catch(() => null);
  if (boot) useTeamStore.getState().applyBootstrap(boot);
}

/** Save or create a member persona in the global Roster. */
export async function saveTeamMember(input: TeamMemberUpsert): Promise<TeamMember> {
  const saved = await apiTeamMemberUpsert(input);
  useTeamStore.getState().upsertMemberLocal(saved);
  return saved;
}

/** Delete a custom member persona from the global Roster. */
export async function deleteTeamMember(memberId: string): Promise<void> {
  const boot = await apiTeamMemberDelete(memberId);
  useTeamStore.getState().applyBootstrap(boot);
}

/** Run Captain's global patrol sweep (auto-archives `done` tasks and updates watched PR counts). */
export async function runCaptainPatrolSweep(projectCwd?: string): Promise<void> {
  let prCount: number | undefined;
  if (projectCwd) {
    try {
      const items = await invoke<{ items?: unknown[] }>("git_github_work_items", {
        cwd: projectCwd,
        kind: "pr",
        state: "open",
      });
      if (Array.isArray(items?.items)) prCount = items.items.length;
    } catch {
      /* repository may not be connected to GitHub CLI; keep existing count */
    }
  }
  const boot = await apiTeamCaptainPatrol(prCount);
  useTeamStore.getState().applyBootstrap(boot);
}
