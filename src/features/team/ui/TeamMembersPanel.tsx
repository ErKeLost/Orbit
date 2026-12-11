import { ArrowUpRight, MoreHorizontal, Plus } from "lucide-react";
import { memo, useEffect, useState } from "react";
import { report } from "../../../lib/rpc";
import { MenuItem, MenuSeparator } from "../../../shared/ui/controls";
import { Popover } from "../../../shared/ui/Popover";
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

function taskDotClass(status: TeamTask["status"]): string {
  switch (status) {
    case "in_progress":
    case "todo":
      return "bg-positive";
    case "in_review":
      return "bg-accent";
    case "wait_external":
      return "bg-warning";
    case "blocked":
      return "bg-negative";
    default:
      return "bg-ink-3";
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
  const [openMenu, setOpenMenu] = useState<{
    memberId: string;
    anchor: HTMLElement;
  } | null>(null);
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
    setOpenMenu(null);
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
    setOpenMenu(null);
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
    <div className="flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto p-3">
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
            className="relative rounded-card border border-line bg-surface-card p-3 transition-colors hover:border-line-strong"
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
                <span className="truncate text-ui font-semibold text-ink-1">
                  {member.name}
                </span>

                {compacting ? (
                  <span className="inline-flex items-center gap-1 rounded-keycap bg-accent-soft px-1.5 py-0.5 text-2xs font-medium text-accent-ink">
                    <span className="size-1.5 animate-pulse rounded-full bg-current" />
                    <span>压缩中</span>
                  </span>
                ) : working ? (
                  <span className="inline-flex items-center gap-1 rounded-keycap bg-accent-soft px-1.5 py-0.5 text-2xs font-medium text-accent-ink">
                    <span className="size-1.5 rounded-full bg-current" />
                    <span>工作中</span>
                  </span>
                ) : (
                  <span className="rounded-keycap bg-fill px-1.5 py-0.5 text-2xs font-medium text-ink-2">
                    空闲
                  </span>
                )}

                {runningBgCount > 0 ? (
                  <span className="tabular-nums rounded-keycap bg-accent-soft px-1.5 py-0.5 text-2xs font-medium text-accent-ink">
                    后台 {runningBgCount}
                  </span>
                ) : null}

                {displayRate != null ? (
                  <span className="tabular-nums text-2xs font-medium text-accent-ink">
                    {displayRate} t/s
                  </span>
                ) : null}
              </div>

              <div className="flex shrink-0 items-center gap-0.5 text-xs text-ink-3">
                <button
                  type="button"
                  onClick={() =>
                    useTeamStore.getState().setInspectTarget({
                      roomId: room.id,
                      memberId: member.id,
                    })
                  }
                  className="rounded-keycap px-1.5 py-0.5 transition-colors hover:bg-fill-strong hover:text-ink-1"
                >
                  查看
                </button>
                <div className="relative">
                  <button
                    type="button"
                    aria-label={`${member.name} 操作菜单`}
                    aria-expanded={openMenu?.memberId === member.id}
                    aria-haspopup="menu"
                    onClick={(e) => {
                      e.stopPropagation();
                      const button = e.currentTarget;
                      setOpenMenu((cur) =>
                        cur?.memberId === member.id
                          ? null
                          : { memberId: member.id, anchor: button },
                      );
                    }}
                    className="grid size-6 place-items-center rounded-keycap transition-colors hover:bg-fill-strong hover:text-ink-1"
                  >
                    <MoreHorizontal className="size-3.5" />
                  </button>

                  {openMenu?.memberId === member.id ? (
                    <Popover
                      anchor={openMenu.anchor}
                      side="bottom"
                      align="end"
                      width={184}
                      constrainHeight={false}
                      onDismiss={() => setOpenMenu(null)}
                      role="menu"
                      aria-label={`${member.name} 操作菜单`}
                      className="p-1"
                    >
                      {room.kind === "group" ? (
                        <MenuItem
                          onClick={() =>
                            void setSteward(isSteward ? null : member.id)
                          }
                        >
                          {isSteward ? "取消群主理人" : "设为群主理人"}
                        </MenuItem>
                      ) : null}
                      <MenuItem
                        disabled={working || compacting || !part.piSessionPath}
                        onClick={() => {
                          setOpenMenu(null);
                          void compactTeamMemberContext(room.id, member.id);
                        }}
                      >
                        压缩上下文
                      </MenuItem>
                      {part.piSessionPath ? (
                        <MenuItem
                          onClick={() => {
                            setOpenMenu(null);
                            void tabs
                              .openSession({ path: part.piSessionPath! })
                              .catch(report);
                          }}
                        >
                          打开原始 Pi 会话
                        </MenuItem>
                      ) : null}
                      <MenuItem
                        onClick={() => {
                          setOpenMenu(null);
                          useTeamStore.getState().setEditingMember(member);
                        }}
                      >
                        编辑角色与模型
                      </MenuItem>
                      {room.kind === "group" && room.participants.length > 1 ? (
                        <>
                          <MenuSeparator />
                          <MenuItem
                            danger
                            onClick={() => void removeMember(member.id)}
                          >
                            移出当前群聊
                          </MenuItem>
                        </>
                      ) : null}
                    </Popover>
                  ) : null}
                </div>
              </div>
            </div>

            {/* 第 2 行：步骤 X/Y ▾ + 群主理人/活跃任务数 + ctx 42% */}
            {steps.length > 0 || isSteward || memberTasks.length > 0 || ctxFraction != null ? (
              <div className="mt-2 flex items-center justify-between gap-2 text-2xs text-ink-2">
                <div className="flex min-w-0 items-center gap-2">
                  {steps.length > 0 ? (
                    <button
                      type="button"
                      onClick={() =>
                        setExpandedStepsMember((cur) => (cur === member.id ? null : member.id))
                      }
                      className="tabular-nums shrink-0 font-medium transition-colors hover:text-ink-1"
                    >
                      步骤 {completedSteps}/{steps.length} ▾
                    </button>
                  ) : null}
                  <span className="truncate text-ink-3">
                    {isSteward
                      ? "群主理人"
                      : memberTasks.length > 0
                        ? `${memberTasks.length} 个活跃任务`
                        : member.roleTitle}
                  </span>
                </div>

                {ctxFraction != null ? (
                  <span className="tabular-nums shrink-0 text-ink-3">
                    ctx {Math.round(ctxFraction * 100)}%
                  </span>
                ) : null}
              </div>
            ) : null}

            {/* 第 3 行：三段式进度条 */}
            {steps.length > 0 ? (
              <div className="mt-1.5 flex gap-1">
                {steps.map((step) => (
                  <div
                    key={step.id}
                    title={`${step.title} (${step.status})`}
                    className={`h-[3px] flex-1 rounded-full transition-colors ${
                      step.status === "completed"
                        ? "bg-positive"
                        : step.status === "in_progress"
                          ? "bg-accent"
                          : "bg-fill-strong"
                    }`}
                  />
                ))}
              </div>
            ) : null}

            {/* 展开的步骤明细账本 */}
            {stepsOpen && steps.length > 0 ? (
              <div className="mt-2 flex flex-col gap-1 rounded-control bg-fill-weak px-2.5 py-2 text-2xs">
                {steps.map((step) => (
                  <div key={step.id} className="flex items-center gap-2">
                    <span
                      className={`font-mono text-2xs ${
                        step.status === "completed"
                          ? "text-positive"
                          : step.status === "in_progress"
                            ? "text-accent-ink"
                            : "text-ink-3"
                      }`}
                    >
                      {step.status === "completed"
                        ? "✓"
                        : step.status === "in_progress"
                          ? "▸"
                          : "·"}
                    </span>
                    <span className="truncate text-ink-2">
                      {step.title}
                    </span>
                  </div>
                ))}
              </div>
            ) : null}

            {/* 第 4 行：成员名下挂载的任务行 */}
            {memberTasks.length > 0 ? (
              <div className="mt-2.5 flex flex-col gap-0.5 border-t border-line pt-2">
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
                    className="flex items-center justify-between gap-2 rounded-sm px-1.5 py-1 text-left text-xs transition-colors hover:bg-fill"
                  >
                    <div className="flex min-w-0 items-center gap-1.5">
                      <span
                        className={`inline-block size-1.5 shrink-0 rounded-full ${taskDotClass(task.status)}`}
                      />
                      <span className="tabular-nums shrink-0 font-mono text-2xs text-ink-3">
                        #{task.number}
                      </span>
                      <span className="truncate text-ink-2">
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

      {/* 底部常驻 Captain 舰队总控巡检卡 */}
      {captainMember && room.kind !== "captain" ? (
        <div className="rounded-card border border-line bg-surface-card p-3 transition-colors hover:border-line-strong">
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2.5">
              <div className="grid size-9 shrink-0 place-items-center">
                <AgentFace seed={captainMember.avatarSeed} size={26} />
              </div>
              <span className="truncate text-ui font-semibold text-ink-1">
                {captainMember.name}
              </span>
              <span className="rounded-keycap bg-positive/12 px-1.5 py-0.5 text-2xs font-medium text-positive">
                巡检
              </span>
            </div>

            <button
              type="button"
              onClick={() => {
                void runCaptainPatrolSweep(room.projectCwd).catch(() => undefined);
                void createAndOpenTeamRoom({
                  projectCwd: room.projectCwd,
                  name: "Captain 全局巡检",
                  kind: "captain",
                });
              }}
              className="inline-flex shrink-0 items-center gap-0.5 rounded-keycap px-1.5 py-0.5 text-xs text-ink-3 transition-colors hover:bg-fill-strong hover:text-ink-1"
            >
              <span>打开</span>
              <ArrowUpRight className="size-3.5" />
            </button>
          </div>

          <div className="mt-2 flex items-center justify-between gap-2 text-2xs text-ink-3">
            <span className="tabular-nums truncate">
              刚归档 {captainState.archivedCount} 项 · 盯守 {captainState.watchedPrCount} PR
            </span>
            {captainState.pendingApprovalCount > 0 ? (
              <span className="tabular-nums shrink-0 rounded-xs bg-negative/12 px-1.5 py-0.5 text-2xs font-medium text-negative">
                {captainState.pendingApprovalCount} 待批
              </span>
            ) : (
              <span className="text-2xs text-positive">无待批</span>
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
          className="mt-0.5 inline-flex h-9 w-full shrink-0 items-center justify-center gap-1.5 rounded-control border border-line bg-fill-weak text-xs font-medium text-ink-2 transition-colors hover:border-line-strong hover:bg-fill hover:text-ink-1"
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
        <span className="tabular-nums shrink-0 text-2xs font-medium text-positive">
          {formatElapsedMinutes(task.startedAt, now)}
        </span>
      );
    case "in_review":
      return (
        <span className="shrink-0 text-2xs font-medium text-accent-ink">
          待审
        </span>
      );
    case "wait_external":
      return (
        <span className="shrink-0 text-2xs font-medium text-warning">
          等待外部
        </span>
      );
    case "blocked":
      return (
        <span className="shrink-0 text-2xs font-medium text-negative">
          阻塞
        </span>
      );
    default:
      return null;
  }
}
