import { memo, useState } from "react";
import { ArrowUpRight, ChevronRight, FileText, ListChecks, ListTodo } from "lucide-react";
import { useShell } from "../../shell/shellStore";
import { report } from "../../../lib/rpc";
import type { TeamMember, TeamTask, TeamTimelineEntry } from "../model/types";
import { confirmOrCreateTeamTask, discardTeamDraft } from "../teamRuntime";
import { useTeamStore } from "../teamStore";

function taskBadgeMeta(status: TeamTask["status"]): {
  label: string;
  className: string;
} {
  switch (status) {
    case "in_progress":
    case "todo":
      return { label: "运行中", className: "bg-positive/12 text-positive" };
    case "in_review":
      return { label: "待审", className: "bg-accent-soft text-accent-ink" };
    case "wait_external":
      return { label: "等待外部", className: "bg-warning/12 text-warning" };
    case "blocked":
      return { label: "阻塞", className: "bg-negative/12 text-negative" };
    case "done":
      return { label: "已完成", className: "bg-fill text-ink-2" };
    case "cancelled":
      return { label: "已取消", className: "bg-fill text-ink-3" };
  }
}

export const TeamTurnCards = memo(function TeamTurnCards({
  roomId,
  projectCwd,
  cards,
  members,
  tasks,
}: {
  roomId: string;
  projectCwd: string;
  cards: readonly TeamTimelineEntry[];
  members: readonly TeamMember[];
  tasks: readonly TeamTask[];
}) {
  const [busyDraftId, setBusyDraftId] = useState<string | null>(null);
  if (cards.length === 0) return null;

  const memberName = (id?: string) =>
    (id && members.find((m) => m.id === id)?.name) || id || "成员";

  const openArtifact = (artifactId: string) => {
    useShell.getState().openWorkbenchPanel("artifact", { artifactId });
  };

  const openTaskInspect = (taskId: string) => {
    useTeamStore.getState().setInspectTarget({ roomId, taskId });
  };

  return (
    <div className="mt-3 grid grid-cols-1 gap-2.5 sm:grid-cols-2 xl:grid-cols-3">
      {cards.map((card) => {
        if (card.kind === "artifact_card" && card.data.artifact) {
          const art = card.data.artifact;
          return (
            <button
              key={card.id}
              type="button"
              onClick={() => openArtifact(art.id)}
              className="group flex min-h-[114px] flex-col justify-between rounded-card border border-line bg-surface-card p-3.5 text-left transition-colors hover:border-line-strong"
            >
              <div className="flex w-full items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-2xs text-ink-3">
                  <FileText className="size-3.5 opacity-75" strokeWidth={1.75} />
                  <span>产物</span>
                </span>
                <span className="tabular-nums rounded-xs bg-fill px-1.5 py-0.5 text-2xs font-medium text-ink-2">
                  v{art.version}
                </span>
              </div>
              <div className="my-2 line-clamp-2 text-ui font-semibold leading-snug text-ink-1">
                {art.title}
              </div>
              <div className="flex w-full items-center justify-between text-xs text-ink-3">
                <span>{art.subtitle}</span>
                <ArrowUpRight className="size-3.5 transition-transform group-hover:translate-x-0.5 group-hover:-translate-y-0.5 group-hover:text-ink-1" />
              </div>
            </button>
          );
        }

        if (card.kind === "task_card") {
          const task = tasks.find((t) => t.id === card.data.taskId);
          const number = task?.number ?? card.data.taskNumber ?? "?";
          const badge = taskBadgeMeta(task?.status ?? "in_progress");
          const assignee = memberName(task?.assigneeMemberId ?? card.memberId);
          const modeLabel = (task?.workspaceMode ?? "worktree") === "worktree" ? "worktree" : "local";

          return (
            <button
              key={card.id}
              type="button"
              onClick={() => task && openTaskInspect(task.id)}
              className="group flex min-h-[114px] flex-col justify-between rounded-card border border-line bg-surface-card p-3.5 text-left transition-colors hover:border-line-strong"
            >
              <div className="flex w-full items-center justify-between gap-2">
                <span className="tabular-nums inline-flex items-center gap-1.5 text-2xs text-ink-3">
                  <ListTodo className="size-3.5 opacity-75" strokeWidth={1.75} />
                  <span>任务 #{number}</span>
                </span>
                <span className={`rounded-xs px-1.5 py-0.5 text-2xs font-medium ${badge.className}`}>
                  {badge.label}
                </span>
              </div>
              <div className="my-2 line-clamp-2 text-ui font-semibold leading-snug text-ink-1">
                {task?.title ?? card.text}
              </div>
              <div className="flex w-full items-center justify-between text-xs text-ink-3">
                <span className="truncate">
                  {assignee} · {modeLabel}
                </span>
                <ChevronRight className="size-3.5 shrink-0 transition-transform group-hover:translate-x-0.5 group-hover:text-ink-1" />
              </div>
            </button>
          );
        }

        if (card.kind === "task_draft" && card.data.draft) {
          const draft = card.data.draft;
          const discarded = draft.discarded === true;
          const busy = busyDraftId === card.id;
          const assignee = draft.assigneeName || memberName(draft.assigneeMemberId);

          const onConfirm = async () => {
            if (busy || discarded) return;
            setBusyDraftId(card.id);
            try {
              await confirmOrCreateTeamTask({
                projectCwd,
                roomId,
                draftEntryId: card.id,
                turnMessageId: card.turnMessageId,
                title: draft.title,
                description: draft.description,
                acceptanceCriteria: draft.acceptanceCriteria,
                createdByMember: card.memberId,
                assigneeMemberId: draft.assigneeMemberId,
                workspaceMode: draft.workspaceMode,
                baseBranch: draft.baseBranch,
              });
            } catch (err) {
              report(err);
            } finally {
              setBusyDraftId(null);
            }
          };

          const onDiscard = async () => {
            if (busy || discarded) return;
            setBusyDraftId(card.id);
            try {
              await discardTeamDraft(roomId, card.id);
            } catch (err) {
              report(err);
            } finally {
              setBusyDraftId(null);
            }
          };

          return (
            <div
              key={card.id}
              title={draft.description}
              className={`flex min-h-[114px] flex-col justify-between rounded-card border border-line bg-surface-card p-3.5 transition-colors ${
                discarded ? "opacity-55" : "hover:border-line-strong"
              }`}
            >
              <div className="flex w-full items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-2xs text-ink-3">
                  <ListChecks className="size-3.5 opacity-75" strokeWidth={1.75} />
                  <span>草案</span>
                </span>
                {discarded ? (
                  <span className="rounded-xs bg-fill px-1.5 py-0.5 text-2xs font-medium text-ink-3">
                    已驳回
                  </span>
                ) : (
                  <span className="rounded-xs bg-warning/12 px-1.5 py-0.5 text-2xs font-medium text-warning">
                    待确认
                  </span>
                )}
              </div>

              <div className="my-2 line-clamp-2 text-ui font-semibold leading-snug text-ink-1">
                {draft.title}
              </div>

              <div className="flex w-full items-center justify-between gap-2">
                <span className="truncate text-xs text-ink-3">{assignee}</span>
                {!discarded ? (
                  <div className="flex shrink-0 items-center gap-1.5">
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void onDiscard()}
                      className="rounded-sm px-2 py-1 text-xs text-ink-3 transition-colors hover:bg-fill-strong hover:text-ink-1 disabled:opacity-45"
                    >
                      驳回
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void onConfirm()}
                      className="primary-action rounded-sm px-2.5 py-1 text-xs font-medium transition-colors disabled:cursor-default"
                    >
                      {busy ? "启动…" : "确认"}
                    </button>
                  </div>
                ) : null}
              </div>
            </div>
          );
        }

        return null;
      })}
    </div>
  );
});
