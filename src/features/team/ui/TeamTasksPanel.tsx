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
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="flex items-center gap-1 border-b border-line px-3 py-2">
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
            className={`rounded-sm px-2.5 py-1 text-2xs font-medium transition-colors ${
              filter === id
                ? "bg-selection text-ink-1"
                : "text-ink-3 hover:bg-fill hover:text-ink-1"
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto p-3">
        {visible.length === 0 ? (
          <p className="py-8 text-center text-xs text-ink-3">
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
                className="cursor-pointer rounded-card border border-line bg-surface-card p-3 transition-colors hover:border-line-strong"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="tabular-nums font-mono text-2xs text-ink-3">
                    #{task.number}
                  </span>
                  <TaskStatusPill status={task.status} />
                </div>

                <div className="mt-1.5 text-ui font-semibold leading-snug text-ink-1">
                  {task.title}
                </div>

                {task.externalWaitNote ? (
                  <div className="mt-1 text-2xs text-warning">
                    {task.externalWaitNote}
                  </div>
                ) : null}

                <div className="mt-2.5 flex items-center justify-between gap-2 text-2xs text-ink-2">
                  <div className="flex min-w-0 items-center gap-1.5">
                    {assignee ? <AgentFace seed={assignee.avatarSeed} size={16} /> : null}
                    <span className="truncate">{assignee?.name ?? task.assigneeMemberId}</span>
                    {task.branch ? (
                      <span className="inline-flex items-center gap-0.5 truncate rounded-xs bg-fill px-1.5 py-0.5 font-mono text-2xs text-ink-3">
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
                      className="primary-action inline-flex shrink-0 items-center gap-1 rounded-keycap px-2 py-0.5 text-2xs font-medium transition-colors"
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
  const map: Record<TeamTask["status"], { label: string; className: string }> = {
    todo: { label: "待启动", className: "bg-fill text-ink-2" },
    in_progress: { label: "运行中", className: "bg-positive/12 text-positive" },
    in_review: { label: "待审", className: "bg-accent-soft text-accent-ink" },
    wait_external: { label: "等待外部", className: "bg-warning/12 text-warning" },
    blocked: { label: "阻塞", className: "bg-negative/12 text-negative" },
    done: { label: "已完成", className: "bg-fill text-ink-2" },
    cancelled: { label: "已取消", className: "bg-fill text-ink-3" },
  };
  const item = map[status];
  return (
    <span className={`rounded-xs px-1.5 py-0.5 text-2xs font-medium ${item.className}`}>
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
    <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto p-3">
      {items.length === 0 ? (
        <p className="py-8 text-center text-xs text-ink-3">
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
            className="group flex items-center justify-between gap-2 rounded-card border border-line bg-surface-card p-3 text-left transition-colors hover:border-line-strong"
          >
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5 text-2xs text-ink-3">
                <FileText className="size-3" />
                <span>{artifactLabel(art.kind)}</span>
              </div>
              <div className="mt-1 truncate text-ui font-semibold text-ink-1">
                {art.title}
              </div>
            </div>
            <ArrowUpRight className="size-3.5 shrink-0 text-ink-3 transition-colors group-hover:text-ink-1" />
          </button>
        ))
      )}
    </div>
  );
});
