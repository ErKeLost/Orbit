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
    void runCaptainPatrolSweep(activeProject);
    void createAndOpenTeamRoom({
      projectCwd: activeProject,
      name: "Captain 全局巡检",
      kind: "captain",
    });
  };

  return (
    <div className="mb-2 flex flex-col gap-1.5 px-2">
      {/* 左上角 Captain 舰队总控巡检状态卡 (1:1 对齐 Eta 截图左上角!) */}
      {captainMember ? (
        <button
          type="button"
          onClick={openCaptain}
          className={`flex w-full items-center gap-2.5 rounded-[10px] border p-2.5 text-left transition-colors ${
            activeRoom?.kind === "captain"
              ? "border-[var(--team-border-strong)] bg-[var(--team-selected)]"
              : "border-[var(--team-border)] bg-[var(--team-canvas)] hover:border-[var(--team-border-strong)]"
          }`}
        >
          <AgentFace seed={captainMember.avatarSeed} size={30} />
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5">
              <span className="text-[13px] font-semibold text-[var(--team-ink)]">
                Captain
              </span>
              <span
                className="inline-block size-[6px] rounded-[1.5px]"
                style={{ backgroundColor: "var(--team-green)" }}
              />
            </div>
            <div className="team-tabular truncate text-[11px] text-[var(--team-muted)]">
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
            className="flex h-7.5 w-full items-center justify-between rounded-[7px] px-2 text-left text-[12.5px] text-[var(--team-muted)] transition-colors hover:bg-[var(--team-hover)] hover:text-[var(--team-ink)]"
          >
            <span className="inline-flex items-center gap-2">
              <Bell className="size-3.5 opacity-75" />
              <span>待处理</span>
            </span>
            {captainState.pendingApprovalCount > 0 ? (
              <span
                className="team-tabular inline-flex h-[17px] min-w-[17px] items-center justify-center rounded-full px-1 text-[10.5px] font-semibold text-white"
                style={{ backgroundColor: "var(--team-red)" }}
              >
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
              className="flex h-7.5 w-full items-center justify-between rounded-[7px] px-2 text-left text-[12.5px] text-[var(--team-muted)] transition-colors hover:bg-[var(--team-hover)] hover:text-[var(--team-ink)]"
            >
              <span className="inline-flex items-center gap-2">
                <ListTodo className="size-3.5 opacity-75" />
                <span>团队任务</span>
              </span>
              <span className="team-tabular text-[11px] text-[var(--team-faint)]">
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

      {/* 群聊与会话 (Team War Rooms) */}
      <div className="mt-1 flex items-center justify-between px-1.5">
        <span className="text-[11px] font-medium text-[var(--team-faint)]">
          团队群聊
        </span>
        <button
          type="button"
          title="新建团队协同群聊"
          onClick={() => useTeamStore.getState().setInviteModal({ open: true })}
          className="grid size-5 place-items-center rounded-[5px] text-[var(--team-muted)] hover:bg-[var(--team-hover)] hover:text-[var(--team-ink)]"
        >
          <Plus className="size-3.5" />
        </button>
      </div>

      {groupRooms.length > 0 ? (
        <div className="flex flex-col gap-1">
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
                className={`flex w-full flex-col gap-1 rounded-[9px] px-2.5 py-2 text-left transition-colors ${
                  isSelected
                    ? "bg-[var(--team-selected)] ring-1 ring-[var(--team-border)]"
                    : "hover:bg-[var(--team-hover)]"
                }`}
              >
                <div className="flex w-full items-center justify-between gap-2">
                  <span className="truncate text-[13px] font-semibold text-[var(--team-ink)]">
                    {room.name}
                  </span>
                  <AgentAvatarStack seeds={seeds} size={16} max={3} />
                </div>

                <div className="flex w-full items-center justify-between gap-2 text-[11.5px]">
                  <span className="truncate text-[var(--team-muted)]">{subtitle}</span>
                  {room.pendingDraftCount > 0 ? (
                    <span
                      className="team-tabular inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full px-1 text-[10px] font-semibold text-white"
                      style={{ backgroundColor: "var(--team-amber)" }}
                    >
                      {room.pendingDraftCount}
                    </span>
                  ) : (
                    <span className="team-tabular shrink-0 text-[10.5px] text-[var(--team-faint)]">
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
