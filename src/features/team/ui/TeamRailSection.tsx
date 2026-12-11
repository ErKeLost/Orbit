import { memo } from "react";
import { Bell, ListTodo, Plus } from "lucide-react";
import { useWorkspace } from "../../../lib/store";
import { useShell } from "../../shell/shellStore";
import { createAndOpenTeamRoom, openExistingTeamRoom, runCaptainPatrolSweep } from "../teamRuntime";
import { useTeamStore } from "../teamStore";
import { useActiveTeamRoom } from "../useActiveTeamRoom";
import { AgentAvatarStack, AgentFace } from "./AgentFace";

function formatRelativeShort(epochMs: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - epochMs) / 1000));
  if (diffSec < 60) return "刚刚";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h`;
  return "昨天";
}

export const TeamRailSection = memo(function TeamRailSection() {
  const loaded = useTeamStore((s) => s.loaded);
  const members = useTeamStore((s) => s.members);
  const rooms = useTeamStore((s) => s.rooms);
  const tasks = useTeamStore((s) => s.tasks);
  const captainState = useTeamStore((s) => s.captain);
  const activeRoom = useActiveTeamRoom();
  const cwd = useWorkspace((s) => s.cwd);
  const homeDir = useWorkspace((s) => s.homeDir);

  if (!loaded) return null;

  const captainMember = members.find((m) => m.systemRole === "captain");
  const groupRooms = rooms.filter((r) => r.kind === "group" && !r.archived);
  const activeProject = cwd || homeDir;

  const openCaptain = () => {
    void runCaptainPatrolSweep(activeProject).catch(() => undefined);
    void createAndOpenTeamRoom({
      projectCwd: activeProject,
      name: "Captain 全局巡检",
      kind: "captain",
    });
  };

  return (
    <div className="mb-1 flex flex-col">
      <div className="flex flex-col gap-1 px-2">
        {/* 左上角 Captain 舰队总控巡检状态卡 */}
        {captainMember ? (
          <button
            type="button"
            onClick={openCaptain}
            className={`flex w-full items-center gap-2.5 rounded-lg border px-2.5 py-2 text-left transition-colors ${
              activeRoom?.kind === "captain"
                ? "border-line-strong bg-selection"
                : "border-line bg-fill-weak hover:border-line-strong hover:bg-fill"
            }`}
          >
            <AgentFace seed={captainMember.avatarSeed} size={28} />
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5">
                <span className="text-ui font-semibold text-ink-1">Captain</span>
                <span className="inline-block size-1.5 rounded-full bg-positive" />
              </div>
              <div className="tabular-nums truncate text-2xs text-ink-3">
                {captainState.headline} · 刚归档 {captainState.archivedCount} 项
              </div>
            </div>
          </button>
        ) : null}

        {/* 待处理 & 团队任务快捷行 */}
        {groupRooms.length > 0 || captainState.pendingApprovalCount > 0 ? (
          <div className="flex flex-col gap-0.5">
            <button
              type="button"
              onClick={() => {
                const roomWithPending =
                  groupRooms.find((r) => r.pendingDraftCount > 0) ?? groupRooms[0];
                if (roomWithPending) {
                  void openExistingTeamRoom(roomWithPending.id);
                  useShell.getState().openWorkbenchPanel("inspector", { inspectorTab: "tasks" });
                } else {
                  openCaptain();
                }
              }}
              className="flex h-8 w-full items-center justify-between rounded-control px-2 text-left text-ui text-ink-3 transition-colors hover:bg-fill-strong hover:text-ink-1"
            >
              <span className="inline-flex items-center gap-2">
                <Bell className="size-3.5 opacity-75" />
                <span>待处理</span>
              </span>
              {captainState.pendingApprovalCount > 0 ? (
                <span className="tabular-nums inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-negative px-1 text-2xs font-medium text-on-status">
                  {captainState.pendingApprovalCount}
                </span>
              ) : null}
            </button>

            {activeRoom ? (
              <button
                type="button"
                onClick={() =>
                  useShell.getState().openWorkbenchPanel("inspector", { inspectorTab: "tasks" })
                }
                className="flex h-8 w-full items-center justify-between rounded-control px-2 text-left text-ui text-ink-3 transition-colors hover:bg-fill-strong hover:text-ink-1"
              >
                <span className="inline-flex items-center gap-2">
                  <ListTodo className="size-3.5 opacity-75" />
                  <span>团队任务</span>
                </span>
                <span className="tabular-nums text-2xs text-ink-3">
                  {
                    tasks.filter(
                      (t) => !t.archived && t.status !== "done" && t.status !== "cancelled",
                    ).length
                  }
                </span>
              </button>
            ) : null}
          </div>
        ) : null}
      </div>

      {/* 群聊与会话 (Team War Rooms) — 对齐「项目」分段头排版 */}
      <div className="flex h-8 items-center gap-1 px-3 pb-1 pt-2">
        <span className="min-w-0 flex-1 truncate px-0.5 text-2xs leading-5 text-ink-3">
          团队群聊
        </span>
        <button
          type="button"
          title="新建团队协同群聊"
          aria-label="新建团队协同群聊"
          onClick={() => useTeamStore.getState().setInviteModal({ open: true })}
          className="grid size-5 shrink-0 place-items-center rounded-md text-ink-3 transition-colors hover:bg-fill-strong hover:text-ink-1"
        >
          <Plus className="size-3.5" strokeWidth={1.75} />
        </button>
      </div>

      {groupRooms.length > 0 ? (
        <div className="flex flex-col gap-0.5 px-2">
          {groupRooms.map((room) => {
            const isSelected = activeRoom?.id === room.id;
            const seeds = room.participants
              .map((p) => members.find((m) => m.id === p.memberId)?.avatarSeed)
              .filter((s): s is string => Boolean(s));

            const runningTask = tasks.find(
              (t) => !t.archived && t.roomId === room.id && t.status === "in_progress",
            );
            const runningAssignee = runningTask
              ? members.find((m) => m.id === runningTask.assigneeMemberId)?.name
              : undefined;
            const subtitle = runningTask
              ? `${runningAssignee ?? "成员"} 正在执行 #${runningTask.number}…`
              : room.lastPreview || `${room.participants.length} 位成员在线协同`;

            return (
              <button
                key={room.id}
                type="button"
                onClick={() => void openExistingTeamRoom(room.id)}
                className={`flex w-full flex-col gap-0.5 rounded-control px-2 py-1.5 text-left transition-colors ${
                  isSelected
                    ? "bg-selection text-ink-1"
                    : "hover:bg-fill-strong"
                }`}
              >
                <div className="flex w-full items-center justify-between gap-2">
                  <span className="truncate text-ui font-medium text-ink-1">
                    {room.name}
                  </span>
                  <AgentAvatarStack seeds={seeds} size={16} max={3} />
                </div>

                <div className="flex w-full items-center justify-between gap-2 text-2xs">
                  <span className="truncate text-ink-3">{subtitle}</span>
                  {room.pendingDraftCount > 0 ? (
                    <span className="tabular-nums inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-warning px-1 text-2xs font-medium text-on-status">
                      {room.pendingDraftCount}
                    </span>
                  ) : (
                    <span className="tabular-nums shrink-0 text-2xs text-ink-3">
                      {formatRelativeShort(room.updatedAt)}
                    </span>
                  )}
                </div>
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
});
