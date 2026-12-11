import { create } from "zustand";
import { normalizeProjectPath } from "../../lib/projects";
import type {
  CaptainPatrolStatus,
  MemberLiveTelemetry,
  TeamBootstrap,
  TeamMember,
  TeamRoom,
  TeamStep,
  TeamTask,
  TeamTimelineEntry,
} from "./model/types";

export function sessionRoomKey(sessionPath?: string | null): string {
  return sessionPath ? normalizeProjectPath(sessionPath) : "";
}

export function memberTelemetryKey(roomId: string, memberId: string): string {
  return `${roomId}:${memberId}`;
}

type TaskLiveTelemetry = {
  running: boolean;
  tokensPerSec: number | null;
  connectionId: string | null;
  phase: string;
};

type TeamInspectTarget = {
  roomId: string;
  memberId?: string;
  taskId?: string;
};

type TeamStoreState = {
  loaded: boolean;
  loading: boolean;
  members: TeamMember[];
  rooms: TeamRoom[];
  tasks: TeamTask[];
  captain: CaptainPatrolStatus;
  timelines: Record<string, TeamTimelineEntry[]>;
  /** WorkspaceTab.id -> active TeamRoom.id when a tab is viewing a Team Room directly. */
  roomByWorkspace: Record<string, string>;
  /** normalized(originSessionPath) -> TeamRoom.id for in-place upgraded single sessions. */
  roomByOriginSession: Record<string, string>;
  liveTelemetry: Record<string, MemberLiveTelemetry>;
  taskTelemetry: Record<string, TaskLiveTelemetry>;
  inspectTarget: TeamInspectTarget | null;
  inviteModal: { open: boolean; roomId?: string; upgradeWorkspaceId?: string } | null;
  editingMember: TeamMember | "new" | null;

  applyBootstrap: (boot: TeamBootstrap) => void;
  upsertMemberLocal: (member: TeamMember) => void;
  upsertRoomLocal: (room: TeamRoom, timeline?: TeamTimelineEntry[]) => void;
  setRoomTimeline: (roomId: string, timeline: TeamTimelineEntry[]) => void;
  upsertTimelineEntryLocal: (roomId: string, entry: TeamTimelineEntry) => void;
  upsertTaskLocal: (task: TeamTask) => void;
  bindWorkspaceRoom: (workspaceId: string, roomId: string | null) => void;
  patchMemberTelemetry: (
    roomId: string,
    memberId: string,
    patch: Partial<MemberLiveTelemetry>,
  ) => void;
  patchMemberSteps: (roomId: string, memberId: string, steps: TeamStep[]) => void;
  patchTaskTelemetry: (taskId: string, patch: Partial<TaskLiveTelemetry>) => void;
  setInspectTarget: (target: TeamInspectTarget | null) => void;
  setInviteModal: (modal: { open: boolean; roomId?: string; upgradeWorkspaceId?: string } | null) => void;
  setEditingMember: (member: TeamMember | "new" | null) => void;
};

const DEFAULT_TELEMETRY: MemberLiveTelemetry = {
  chatStatus: "idle",
  compacting: false,
  tokensPerSec: null,
  ctxFraction: null,
  steps: [],
  connectionId: null,
  lastActiveAt: 0,
};

const DEFAULT_TASK_TELEMETRY: TaskLiveTelemetry = {
  running: false,
  tokensPerSec: null,
  connectionId: null,
  phase: "",
};

function buildOriginMap(rooms: readonly TeamRoom[]): Record<string, string> {
  const map: Record<string, string> = {};
  for (const room of rooms) {
    const key = sessionRoomKey(room.originSessionPath);
    if (key) map[key] = room.id;
  }
  return map;
}

export const useTeamStore = create<TeamStoreState>((set) => ({
  loaded: false,
  loading: false,
  members: [],
  rooms: [],
  tasks: [],
  captain: {
    enabled: true,
    archivedCount: 0,
    watchedPrCount: 0,
    pendingApprovalCount: 0,
    headline: "巡检正常",
  },
  timelines: {},
  roomByWorkspace: {},
  roomByOriginSession: {},
  liveTelemetry: {},
  taskTelemetry: {},
  inspectTarget: null,
  inviteModal: null,
  editingMember: null,

  applyBootstrap: (boot) =>
    set({
      loaded: true,
      loading: false,
      members: boot.members,
      rooms: boot.rooms,
      tasks: boot.tasks,
      captain: boot.captain,
      roomByOriginSession: buildOriginMap(boot.rooms),
    }),

  upsertMemberLocal: (member) =>
    set((state) => {
      const exists = state.members.some((m) => m.id === member.id);
      const members = exists
        ? state.members.map((m) => (m.id === member.id ? member : m))
        : [...state.members, member];
      return { members };
    }),

  upsertRoomLocal: (room, timeline) =>
    set((state) => {
      const exists = state.rooms.some((r) => r.id === room.id);
      const rooms = exists
        ? state.rooms.map((r) => (r.id === room.id ? room : r))
        : [room, ...state.rooms];
      const timelines = timeline ? { ...state.timelines, [room.id]: timeline } : state.timelines;
      return {
        rooms,
        timelines,
        roomByOriginSession: buildOriginMap(rooms),
      };
    }),

  setRoomTimeline: (roomId, timeline) =>
    set((state) => ({
      timelines: { ...state.timelines, [roomId]: timeline },
    })),

  upsertTimelineEntryLocal: (roomId, entry) =>
    set((state) => {
      const list = state.timelines[roomId] ?? [];
      const idx = list.findIndex((item) => item.id === entry.id);
      const next =
        idx >= 0
          ? list.map((item, i) => (i === idx ? entry : item))
          : [...list, entry].sort((a, b) => a.seq - b.seq);
      return {
        timelines: { ...state.timelines, [roomId]: next },
      };
    }),

  upsertTaskLocal: (task) =>
    set((state) => {
      const exists = state.tasks.some((t) => t.id === task.id);
      const tasks = exists
        ? state.tasks.map((t) => (t.id === task.id ? task : t))
        : [task, ...state.tasks];
      return { tasks };
    }),

  bindWorkspaceRoom: (workspaceId, roomId) =>
    set((state) => {
      const next = { ...state.roomByWorkspace };
      if (roomId) next[workspaceId] = roomId;
      else delete next[workspaceId];
      return { roomByWorkspace: next };
    }),

  patchMemberTelemetry: (roomId, memberId, patch) =>
    set((state) => {
      const key = memberTelemetryKey(roomId, memberId);
      const current = state.liveTelemetry[key] ?? DEFAULT_TELEMETRY;
      return {
        liveTelemetry: {
          ...state.liveTelemetry,
          [key]: { ...current, ...patch },
        },
      };
    }),

  patchMemberSteps: (roomId, memberId, steps) =>
    set((state) => {
      const key = memberTelemetryKey(roomId, memberId);
      const current = state.liveTelemetry[key] ?? DEFAULT_TELEMETRY;
      return {
        liveTelemetry: {
          ...state.liveTelemetry,
          [key]: { ...current, steps },
        },
      };
    }),

  patchTaskTelemetry: (taskId, patch) =>
    set((state) => {
      const current = state.taskTelemetry[taskId] ?? DEFAULT_TASK_TELEMETRY;
      return {
        taskTelemetry: {
          ...state.taskTelemetry,
          [taskId]: { ...current, ...patch },
        },
      };
    }),

  setInspectTarget: (inspectTarget) => set({ inspectTarget }),
  setInviteModal: (inviteModal) => set({ inviteModal }),
  setEditingMember: (editingMember) => set({ editingMember }),
}));
