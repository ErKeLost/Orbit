import { memo, useEffect, useState } from "react";
import { ArrowUpRight, MoreHorizontal, Plus } from "lucide-react";
import { report } from "../../../lib/rpc";
import { useWorkspaceTabs } from "../../shell/use-workspace-tabs";
import type { TeamMember, TeamRoom, TeamStep, TeamTask } from "../model/types";
import { apiTeamRoomUpdate } from "../model/types";
import {
  compactTeamMemberContext,
  createAndOpenTeamRoom,
  loadTeamRoomDetail,
  runCaptainPatrolSweep,
} from "../teamRuntime";
import { memberTelemetryKey, useTeamStore } from "../teamStore";
import { AgentFace } from "./AgentFace";
import { ContextRing } from "./ContextRing";

function formatElapsedMinutes(startedAt?: number, now = Date.now()): string {
  if (!startedAt) return "1m";
  const mins = Math.max(1, Math.round((now - startedAt) / 60_000));
  if (mins < 60) return `${mins}m`;
  return `${Math.floor(mins / 60)}h`;
}

function taskDotColor(status: TeamTask["status"]): string {
  switch (status) {
    case "in_progress":
    case "todo":
      return "var(--team-green)";
    case "in_review":
      return "var(--team-blue)";
    case "wait_external":
      return "var(--team-amber)";
    case "blocked":
      return "var(--team-red)";
    default:
      return "var(--team-faint)";
  }
}

export const TeamMembersPanel = memo(function TeamMembersPanel({
  room,
}: {
  room: TeamRoom;
}) {
  const members = useTeamStore((s) => s.members);
  const tasks = useTeamStore((s) => s.tasks);
  const captainState = useTeamStore((s) => s.captain);
  const liveTelemetry = useTeamStore((s) => s.liveTelemetry);
  const taskTelemetry = useTeamStore((s) => s.taskTelemetry);
  const tabs = useWorkspaceTabs();

  const [expandedStepsMember, setExpandedStepsMember] = useState<string | null>(null);
  const [openMenuMember, setOpenMenuMember] = useState<string | null>(null);
  const [clockNow, setClockNow] = useState(() => Date.now());

  useEffect(() => {
    const timer = window.setInterval(() => setClockNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);

  const captainMember = members.find((m) => m.systemRole === "captain");
  const roomParticipants = room.participants
    .map((part) => ({
      part,
      member: members.find((m) => m.id === part.memberId),
    }))
    .filter((entry): entry is { part: (typeof room.participants)[number]; member: TeamMember } =>
      Boolean(entry.member),
    );

  const setSteward = async (memberId: string | null) => {
    setOpenMenuMember(null);
    try {
      const updated = await apiTeamRoomUpdate({
        roomId: room.id,
        stewardMemberId: memberId,
      });
      useTeamStore.getState().upsertRoomLocal(updated);
      await loadTeamRoomDetail(room.id);
    } catch (err) {
      report(err);
    }
  };

  const removeMember = async (memberId: string) => {
    setOpenMenuMember(null);
    if (room.participants.length <= 1) return;
    try {
      const updated = await apiTeamRoomUpdate({
        roomId: room.id,
        removeMemberIds: [memberId],
      });
      useTeamStore.getState().upsertRoomLocal(updated);
      await loadTeamRoomDetail(room.id);
    } catch (err) {
      report(err);
    }
  };

  return (
    <div
      onClick={() => openMenuMember && setOpenMenuMember(null)}
      className="flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto bg-[var(--team-sidebar)] p-3"
    >
      {roomParticipants.map(({ part, member }) => {
        const tele = liveTelemetry[memberTelemetryKey(room.id, member.id)];
        const chatStatus = tele?.chatStatus ?? "idle";
        const working = chatStatus === "working" || chatStatus === "queued";
        const compacting = tele?.compacting === true;
        const ctxFraction = tele?.ctxFraction ?? part.ctxFraction ?? null;
        const isSteward = room.stewardMemberId === member.id;

        const memberTasks = tasks.filter(
          (t) =>
            !t.archived &&
            t.assigneeMemberId === member.id &&
            (t.roomId === room.id || t.projectCwd === room.projectCwd) &&
            t.status !== "done" &&
            t.status !== "cancelled",
        );

        const runningBgCount = memberTasks.filter(
          (t) => t.status === "in_progress" || taskTelemetry[t.id]?.running,
        ).length;

        const activeBgRate = memberTasks
          .map((t) => taskTelemetry[t.id]?.tokensPerSec)
          .find((r): r is number => r != null);
        const displayRate = tele?.tokensPerSec ?? (working ? null : activeBgRate) ?? null;

        const steps: TeamStep[] =
          tele?.steps && tele.steps.length > 0
            ? tele.steps
            : (memberTasks.find((t) => t.steps.length > 0)?.steps ?? []);
        const completedSteps = steps.filter((s) => s.status === "completed").length;
        const stepsOpen = expandedStepsMember === member.id;

        return (
          <div
            key={member.id}
            className="relative rounded-[10px] border border-[var(--team-border)] bg-[var(--team-canvas)] p-3 transition-colors duration-75 hover:border-[var(--team-border-strong)]"
          >
            {/* 第 1 行：上下文圆环头像 + 名字 + 状态胶囊 + 后台 N + 速率 t/s + 查看/... */}
            <div className="flex items-center gap-2.5">
              <ContextRing
                fraction={ctxFraction}
                size={36}
                compacting={compacting}
                working={working || runningBgCount > 0}
              >
                <AgentFace
                  seed={member.avatarSeed}
                  size={26}
                  working={working || runningBgCount > 0}
                />
              </ContextRing>

              <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
                <span className="truncate text-[13.5px] font-semibold text-[var(--team-ink)]">
                  {member.name}
                </span>

                {compacting ? (
                  <span
                    className="inline-flex items-center gap-1 rounded-[5px] px-1.5 py-0.5 text-[11px] font-medium"
                    style={{
                      backgroundColor: "var(--team-blue-fill)",
                      color: "var(--team-blue)",
                    }}
                  >
                    <span className="size-[5px] animate-pulse rounded-[1px] bg-current" />
                    <span>压缩中</span>
                  </span>
                ) : working ? (
                  <span
                    className="inline-flex items-center gap-1 rounded-[5px] px-1.5 py-0.5 text-[11px] font-medium"
                    style={{
                      backgroundColor: "var(--team-blue-fill)",
                      color: "var(--team-blue)",
                    }}
                  >
                    <span className="size-[5px] rounded-[1px] bg-current" />
                    <span>工作中</span>
                  </span>
                ) : (
                  <span className="rounded-[5px] bg-[var(--team-chip)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--team-muted)]">
                    空闲
                  </span>
                )}

                {runningBgCount > 0 ? (
                  <span
                    className="team-tabular rounded-[5px] px-1.5 py-0.5 text-[11px] font-medium"
                    style={{
                      backgroundColor: "var(--team-blue-fill)",
                      color: "var(--team-blue)",
                    }}
                  >
                    后台 {runningBgCount}
                  </span>
                ) : null}

                {displayRate != null ? (
                  <span
                    className="team-tabular text-[11.5px] font-medium"
                    style={{ color: "var(--team-blue)" }}
                  >
                    {displayRate} t/s
                  </span>
                ) : null}
              </div>

              <div className="flex shrink-0 items-center gap-0.5 text-[12px] text-[var(--team-muted)]">
                <button
                  type="button"
                  onClick={() =>
                    useTeamStore.getState().setInspectTarget({
                      roomId: room.id,
                      memberId: member.id,
                    })
                  }
                  className="rounded-[5px] px-1.5 py-0.5 transition-colors hover:bg-[var(--team-hover)] hover:text-[var(--team-ink)]"
                >
                  查看
                </button>
                <div className="relative">
                  <button
                    type="button"
                    aria-label={`${member.name} 操作菜单`}
                    onClick={(e) => {
                      e.stopPropagation();
                      setOpenMenuMember((cur) => (cur === member.id ? null : member.id));
                    }}
                    className="grid size-6 place-items-center rounded-[5px] transition-colors hover:bg-[var(--team-hover)] hover:text-[var(--team-ink)]"
                  >
                    <MoreHorizontal className="size-3.5" />
                  </button>

                  {openMenuMember === member.id ? (
                    <div
                      onClick={(e) => e.stopPropagation()}
                      className="absolute right-0 top-full z-40 mt-1 w-44 overflow-hidden rounded-[8px] border border-[var(--team-border-strong)] bg-[var(--team-canvas)] p-1 shadow-lg"
                    >
                      {room.kind === "group" ? (
                        <button
                          type="button"
                          onClick={() => void setSteward(isSteward ? null : member.id)}
                          className="flex w-full items-center justify-between rounded-[5px] px-2.5 py-1.5 text-left text-[12px] text-[var(--team-ink)] hover:bg-[var(--team-hover)]"
                        >
                          <span>{isSteward ? "取消群主理人" : "设为群主理人"}</span>
                        </button>
                      ) : null}
                      <button
                        type="button"
                        disabled={working || compacting || !part.piSessionPath}
                        onClick={() => {
                          setOpenMenuMember(null);
                          void compactTeamMemberContext(room.id, member.id);
                        }}
                        className="flex w-full items-center justify-between rounded-[5px] px-2.5 py-1.5 text-left text-[12px] text-[var(--team-ink)] hover:bg-[var(--team-hover)] disabled:opacity-40"
                      >
                        <span>压缩上下文</span>
                      </button>
                      {part.piSessionPath ? (
                        <button
                          type="button"
                          onClick={() => {
                            setOpenMenuMember(null);
                            void tabs.openSession({ path: part.piSessionPath! }).catch(report);
                          }}
                          className="flex w-full items-center justify-between rounded-[5px] px-2.5 py-1.5 text-left text-[12px] text-[var(--team-ink)] hover:bg-[var(--team-hover)]"
                        >
                          <span>打开原始 Pi 会话</span>
                        </button>
                      ) : null}
                      <button
                        type="button"
                        onClick={() => {
                          setOpenMenuMember(null);
                          useTeamStore.getState().setEditingMember(member);
                        }}
                        className="flex w-full items-center justify-between rounded-[5px] px-2.5 py-1.5 text-left text-[12px] text-[var(--team-ink)] hover:bg-[var(--team-hover)]"
                      >
                        <span>编辑角色与模型</span>
                      </button>
                      {room.kind === "group" && room.participants.length > 1 ? (
                        <button
                          type="button"
                          onClick={() => void removeMember(member.id)}
                          className="flex w-full items-center justify-between rounded-[5px] px-2.5 py-1.5 text-left text-[12px] text-[var(--team-red)] hover:bg-[var(--team-hover)]"
                        >
                          <span>移出当前群聊</span>
                        </button>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              </div>
            </div>

            {/* 第 2 行：步骤 X/Y ▾ + 群主理人/活跃任务数 + ctx 42% */}
            {steps.length > 0 || isSteward || memberTasks.length > 0 || ctxFraction != null ? (
              <div className="mt-2 flex items-center justify-between gap-2 text-[11.5px] text-[var(--team-muted)]">
                <div className="flex min-w-0 items-center gap-2">
                  {steps.length > 0 ? (
                    <button
                      type="button"
                      onClick={() =>
                        setExpandedStepsMember((cur) => (cur === member.id ? null : member.id))
                      }
                      className="team-tabular shrink-0 font-medium hover:text-[var(--team-ink)]"
                    >
                      步骤 {completedSteps}/{steps.length} ▾
                    </button>
                  ) : null}
                  <span className="truncate">
                    {isSteward
                      ? "群主理人"
                      : memberTasks.length > 0
                        ? `${memberTasks.length} 个活跃任务`
                        : member.roleTitle}
                  </span>
                </div>

                {ctxFraction != null ? (
                  <span className="team-tabular shrink-0 text-[var(--team-faint)]">
                    ctx {Math.round(ctxFraction * 100)}%
                  </span>
                ) : null}
              </div>
            ) : null}

            {/* 第 3 行：三段式彩色进度条 */}
            {steps.length > 0 ? (
              <div className="mt-1.5 flex gap-1">
                {steps.map((step) => (
                  <div
                    key={step.id}
                    title={`${step.title} (${step.status})`}
                    className="h-[3px] flex-1 rounded-full transition-colors"
                    style={{
                      backgroundColor:
                        step.status === "completed"
                          ? "var(--team-green)"
                          : step.status === "in_progress"
                            ? "var(--team-blue)"
                            : "var(--team-border)",
                    }}
                  />
                ))}
              </div>
            ) : null}

            {/* 展开的步骤明细账本 */}
            {stepsOpen && steps.length > 0 ? (
              <div className="mt-2 flex flex-col gap-1 rounded-[7px] bg-[var(--team-sidebar)] px-2.5 py-2 text-[11.5px]">
                {steps.map((step) => (
                  <div key={step.id} className="flex items-center gap-2">
                    <span
                      className="font-mono text-[11px]"
                      style={{
                        color:
                          step.status === "completed"
                            ? "var(--team-green)"
                            : step.status === "in_progress"
                              ? "var(--team-blue)"
                              : "var(--team-faint)",
                      }}
                    >
                      {step.status === "completed"
                        ? "✓"
                        : step.status === "in_progress"
                          ? "▸"
                          : "·"}
                    </span>
                    <span className="truncate text-[var(--team-ink-secondary)]">
                      {step.title}
                    </span>
                  </div>
                ))}
              </div>
            ) : null}

            {/* 第 4 行：成员名下挂载的任务行 (#803, #811, #810, #808) */}
            {memberTasks.length > 0 ? (
              <div className="mt-2.5 flex flex-col gap-0.5 border-t border-[var(--team-border)] pt-2">
                {memberTasks.map((task) => (
                  <button
                    key={task.id}
                    type="button"
                    onClick={() =>
                      useTeamStore.getState().setInspectTarget({
                        roomId: room.id,
                        taskId: task.id,
                      })
                    }
                    className="flex items-center justify-between gap-2 rounded-[6px] px-1.5 py-1 text-left text-[12px] transition-colors hover:bg-[var(--team-hover)]"
                  >
                    <div className="flex min-w-0 items-center gap-1.5">
                      <span
                        className="inline-block size-[6px] shrink-0 rounded-[1.5px]"
                        style={{ backgroundColor: taskDotColor(task.status) }}
                      />
                      <span className="team-tabular shrink-0 font-mono text-[11.5px] text-[var(--team-faint)]">
                        #{task.number}
                      </span>
                      <span className="truncate text-[var(--team-ink-secondary)]">
                        {task.title}
                      </span>
                    </div>

                    <TaskTrailingStatus task={task} now={clockNow} />
                  </button>
                ))}
              </div>
            ) : null}
          </div>
        );
      })}

      {/* 底部常驻 Captain 舰队总控巡检卡 (1:1 复刻截图第 4 张卡!) */}
      {captainMember && room.kind !== "captain" ? (
        <div className="rounded-[10px] border border-[var(--team-border)] bg-[var(--team-canvas)] p-3 transition-colors duration-75 hover:border-[var(--team-border-strong)]">
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2.5">
              <div className="grid size-[36px] shrink-0 place-items-center">
                <AgentFace seed={captainMember.avatarSeed} size={26} />
              </div>
              <span className="truncate text-[13.5px] font-semibold text-[var(--team-ink)]">
                {captainMember.name}
              </span>
              <span
                className="rounded-[5px] px-1.5 py-0.5 text-[11px] font-medium"
                style={{
                  backgroundColor: "var(--team-teal-fill)",
                  color: "var(--team-teal)",
                }}
              >
                巡检
              </span>
            </div>

            <button
              type="button"
              onClick={() => {
                void runCaptainPatrolSweep(room.projectCwd);
                void createAndOpenTeamRoom({
                  projectCwd: room.projectCwd,
                  name: "Captain 全局巡检",
                  kind: "captain",
                });
              }}
              className="inline-flex shrink-0 items-center gap-0.5 rounded-[5px] px-1.5 py-0.5 text-[12px] text-[var(--team-muted)] transition-colors hover:bg-[var(--team-hover)] hover:text-[var(--team-ink)]"
            >
              <span>打开</span>
              <ArrowUpRight className="size-3.5" />
            </button>
          </div>

          <div className="mt-2 flex items-center justify-between gap-2 text-[11.5px] text-[var(--team-faint)]">
            <span className="team-tabular truncate">
              刚归档 {captainState.archivedCount} 项 · 盯守 {captainState.watchedPrCount} PR
            </span>
            {captainState.pendingApprovalCount > 0 ? (
              <span
                className="team-tabular shrink-0 rounded-[4px] px-1.5 py-0.5 text-[11px] font-medium"
                style={{
                  backgroundColor: "var(--team-red-fill)",
                  color: "var(--team-red)",
                }}
              >
                {captainState.pendingApprovalCount} 待批
              </span>
            ) : (
              <span className="text-[11px] text-[var(--team-green)]">无待批</span>
            )}
          </div>
        </div>
      ) : null}

      {/* + 邀请成员按钮 */}
      {room.kind === "group" ? (
        <button
          type="button"
          onClick={() =>
            useTeamStore.getState().setInviteModal({ open: true, roomId: room.id })
          }
          className="mt-0.5 inline-flex h-9 w-full shrink-0 items-center justify-center gap-1.5 rounded-[9px] border border-[var(--team-border)] bg-[var(--team-canvas)] text-[12.5px] font-medium text-[var(--team-muted)] transition-colors hover:border-[var(--team-border-strong)] hover:text-[var(--team-ink)]"
        >
          <Plus className="size-3.5" />
          <span>邀请成员</span>
        </button>
      ) : null}
    </div>
  );
});

function TaskTrailingStatus({ task, now }: { task: TeamTask; now: number }) {
  switch (task.status) {
    case "in_progress":
    case "todo":
      return (
        <span
          className="team-tabular shrink-0 text-[11.5px] font-medium"
          style={{ color: "var(--team-green)" }}
        >
          {formatElapsedMinutes(task.startedAt, now)}
        </span>
      );
    case "in_review":
      return (
        <span
          className="shrink-0 text-[11.5px] font-medium"
          style={{ color: "var(--team-blue)" }}
        >
          待审
        </span>
      );
    case "wait_external":
      return (
        <span
          className="shrink-0 text-[11.5px] font-medium"
          style={{ color: "var(--team-amber)" }}
        >
          等待外部
        </span>
      );
    case "blocked":
      return (
        <span
          className="shrink-0 text-[11.5px] font-medium"
          style={{ color: "var(--team-red)" }}
        >
          阻塞
        </span>
      );
    default:
      return null;
  }
}
