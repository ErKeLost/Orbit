import { memo, useEffect, useState } from "react";
import { ArrowUpRight, CheckCircle2, FileText, GitBranch } from "lucide-react";
import {
  ARTIFACTS_CHANGED_EVENT,
  artifactLabel,
  listArtifacts,
  type Artifact,
} from "../../artifacts/artifacts";
import { useShell } from "../../shell/shellStore";
import type { TeamRoom, TeamTask } from "../model/types";
import { setTeamTaskStatus } from "../teamRuntime";
import { useTeamStore } from "../teamStore";
import { AgentFace } from "./AgentFace";

export const TeamTasksPanel = memo(function TeamTasksPanel({
  room,
}: {
  room: TeamRoom;
}) {
  const tasks = useTeamStore((s) => s.tasks);
  const members = useTeamStore((s) => s.members);
  const [filter, setFilter] = useState<"active" | "review" | "done">("active");

  const scoped = tasks.filter(
    (t) => t.roomId === room.id || t.projectCwd === room.projectCwd,
  );

  const visible = scoped.filter((t) => {
    if (filter === "active") {
      return !t.archived && (t.status === "in_progress" || t.status === "todo" || t.status === "wait_external" || t.status === "blocked");
    }
    if (filter === "review") {
      return !t.archived && t.status === "in_review";
    }
    return t.status === "done" || t.status === "cancelled" || t.archived;
  });

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-[var(--team-sidebar)]">
      <div className="flex items-center gap-1 border-b border-[var(--team-border)] px-3 py-2">
        {(
          [
            ["active", "进行中"],
            ["review", "待审"],
            ["done", "已归档"],
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            onClick={() => setFilter(id)}
            className={`rounded-[6px] px-2.5 py-1 text-[11.5px] font-medium transition-colors ${
              filter === id
                ? "bg-[var(--team-canvas)] text-[var(--team-ink)] ring-1 ring-[var(--team-border)]"
                : "text-[var(--team-muted)] hover:text-[var(--team-ink)]"
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto p-3">
        {visible.length === 0 ? (
          <p className="py-8 text-center text-[12px] text-[var(--team-faint)]">
            当前分类下暂无团队任务
          </p>
        ) : (
          visible.map((task) => {
            const assignee = members.find((m) => m.id === task.assigneeMemberId);
            return (
              <div
                key={task.id}
                onClick={() =>
                  useTeamStore.getState().setInspectTarget({
                    roomId: room.id,
                    taskId: task.id,
                  })
                }
                className="cursor-pointer rounded-[10px] border border-[var(--team-border)] bg-[var(--team-canvas)] p-3 transition-colors hover:border-[var(--team-border-strong)]"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="team-tabular font-mono text-[11.5px] text-[var(--team-faint)]">
                    #{task.number}
                  </span>
                  <TaskStatusPill status={task.status} />
                </div>

                <div className="mt-1.5 text-[13px] font-semibold leading-snug text-[var(--team-ink)]">
                  {task.title}
                </div>

                {task.externalWaitNote ? (
                  <div className="mt-1 text-[11.5px] text-[var(--team-amber)]">
                    {task.externalWaitNote}
                  </div>
                ) : null}

                <div className="mt-2.5 flex items-center justify-between gap-2 text-[11.5px] text-[var(--team-muted)]">
                  <div className="flex min-w-0 items-center gap-1.5">
                    {assignee ? <AgentFace seed={assignee.avatarSeed} size={16} /> : null}
                    <span className="truncate">{assignee?.name ?? task.assigneeMemberId}</span>
                    {task.branch ? (
                      <span className="inline-flex items-center gap-0.5 truncate rounded bg-[var(--team-chip)] px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--team-faint)]">
                        <GitBranch className="size-2.5 shrink-0" />
                        <span className="truncate">{task.branch}</span>
                      </span>
                    ) : null}
                  </div>

                  {task.status === "in_review" ? (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        void setTeamTaskStatus(task.id, "done");
                      }}
                      className="inline-flex shrink-0 items-center gap-1 rounded-[5px] bg-[var(--team-primary-btn)] px-2 py-0.5 text-[11px] font-medium text-[var(--team-primary-btn-ink)]"
                    >
                      <CheckCircle2 className="size-3" />
                      <span>通过</span>
                    </button>
                  ) : null}
                </div>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
});

function TaskStatusPill({ status }: { status: TeamTask["status"] }) {
  const map: Record<TeamTask["status"], { label: string; bg: string; fg: string }> = {
    todo: { label: "待启动", bg: "var(--team-chip)", fg: "var(--team-muted)" },
    in_progress: { label: "运行中", bg: "var(--team-green-fill)", fg: "var(--team-green)" },
    in_review: { label: "待审", bg: "var(--team-blue-fill)", fg: "var(--team-blue)" },
    wait_external: { label: "等待外部", bg: "var(--team-amber-fill)", fg: "var(--team-amber)" },
    blocked: { label: "阻塞", bg: "var(--team-red-fill)", fg: "var(--team-red)" },
    done: { label: "已完成", bg: "var(--team-chip)", fg: "var(--team-muted)" },
    cancelled: { label: "已取消", bg: "var(--team-chip)", fg: "var(--team-faint)" },
  };
  const item = map[status];
  return (
    <span
      className="rounded-[4px] px-1.5 py-0.5 text-[11px] font-medium"
      style={{ backgroundColor: item.bg, color: item.fg }}
    >
      {item.label}
    </span>
  );
}

export const TeamArtifactsPanel = memo(function TeamArtifactsPanel({
  projectCwd,
}: {
  projectCwd: string;
}) {
  const [items, setItems] = useState<Artifact[]>([]);

  useEffect(() => {
    const load = () => {
      void listArtifacts()
        .then((all) => {
          const safeAll = Array.isArray(all) ? all : [];
          const filtered = projectCwd
            ? safeAll.filter((a) => !a.sourceCwd || a.sourceCwd === projectCwd)
            : safeAll;
          setItems(filtered);
        })
        .catch(() => undefined);
    };
    load();
    window.addEventListener(ARTIFACTS_CHANGED_EVENT, load);
    return () => window.removeEventListener(ARTIFACTS_CHANGED_EVENT, load);
  }, [projectCwd]);

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto bg-[var(--team-sidebar)] p-3">
      {items.length === 0 ? (
        <p className="py-8 text-center text-[12px] text-[var(--team-faint)]">
          暂无团队产物（成员调用 write_artifact 生成交互稿或文档后将在此汇聚）
        </p>
      ) : (
        items.map((art) => (
          <button
            key={art.id}
            type="button"
            onClick={() => {
              useShell.getState().openWorkbenchPanel("artifact", { artifactId: art.id });
            }}
            className="group flex items-center justify-between gap-2 rounded-[10px] border border-[var(--team-border)] bg-[var(--team-canvas)] p-3 text-left transition-colors hover:border-[var(--team-border-strong)]"
          >
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5 text-[11px] text-[var(--team-faint)]">
                <FileText className="size-3" />
                <span>{artifactLabel(art.kind)}</span>
              </div>
              <div className="mt-1 truncate text-[13px] font-semibold text-[var(--team-ink)]">
                {art.title}
              </div>
            </div>
            <ArrowUpRight className="size-3.5 shrink-0 text-[var(--team-faint)] group-hover:text-[var(--team-ink)]" />
          </button>
        ))
      )}
    </div>
  );
});
