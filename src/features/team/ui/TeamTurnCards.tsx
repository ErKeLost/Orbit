import { memo, useState } from "react";
import { ArrowUpRight, ChevronRight, FileText, ListChecks, ListTodo } from "lucide-react";
import { useShell } from "../../shell/shellStore";
import { report } from "../../../lib/rpc";
import type { TeamMember, TeamTask, TeamTimelineEntry } from "../model/types";
import { confirmOrCreateTeamTask, discardTeamDraft } from "../teamRuntime";
import { useTeamStore } from "../teamStore";

function taskBadgeMeta(status: TeamTask["status"]): {
  label: string;
  bg: string;
  fg: string;
} {
  switch (status) {
    case "in_progress":
    case "todo":
      return { label: "运行中", bg: "var(--team-green-fill)", fg: "var(--team-green)" };
    case "in_review":
      return { label: "待审", bg: "var(--team-blue-fill)", fg: "var(--team-blue)" };
    case "wait_external":
      return { label: "等待外部", bg: "var(--team-amber-fill)", fg: "var(--team-amber)" };
    case "blocked":
      return { label: "阻塞", bg: "var(--team-red-fill)", fg: "var(--team-red)" };
    case "done":
      return { label: "已完成", bg: "var(--team-chip)", fg: "var(--team-muted)" };
    case "cancelled":
      return { label: "已取消", bg: "var(--team-chip)", fg: "var(--team-faint)" };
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
              className="group flex min-h-[114px] flex-col justify-between rounded-[10px] border border-[var(--team-border)] bg-[var(--team-canvas)] p-3.5 text-left transition-colors duration-75 hover:border-[var(--team-border-strong)]"
            >
              <div className="flex w-full items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-[11.5px] text-[var(--team-muted)]">
                  <FileText className="size-3.5 opacity-75" strokeWidth={1.75} />
                  <span>产物</span>
                </span>
                <span className="team-tabular rounded-[4px] bg-[var(--team-chip)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--team-muted)]">
                  v{art.version}
                </span>
              </div>
              <div className="my-2 line-clamp-2 text-[13.5px] font-semibold leading-snug text-[var(--team-ink)]">
                {art.title}
              </div>
              <div className="flex w-full items-center justify-between text-[12px] text-[var(--team-faint)]">
                <span>{art.subtitle}</span>
                <ArrowUpRight className="size-3.5 transition-transform group-hover:translate-x-0.5 group-hover:-translate-y-0.5 group-hover:text-[var(--team-ink)]" />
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
              className="group flex min-h-[114px] flex-col justify-between rounded-[10px] border border-[var(--team-border)] bg-[var(--team-canvas)] p-3.5 text-left transition-colors duration-75 hover:border-[var(--team-border-strong)]"
            >
              <div className="flex w-full items-center justify-between gap-2">
                <span className="team-tabular inline-flex items-center gap-1.5 text-[11.5px] text-[var(--team-muted)]">
                  <ListTodo className="size-3.5 opacity-75" strokeWidth={1.75} />
                  <span>任务 #{number}</span>
                </span>
                <span
                  className="rounded-[4px] px-1.5 py-0.5 text-[11px] font-medium"
                  style={{ backgroundColor: badge.bg, color: badge.fg }}
                >
                  {badge.label}
                </span>
              </div>
              <div className="my-2 line-clamp-2 text-[13.5px] font-semibold leading-snug text-[var(--team-ink)]">
                {task?.title ?? card.text}
              </div>
              <div className="flex w-full items-center justify-between text-[12px] text-[var(--team-faint)]">
                <span className="truncate">
                  {assignee} · {modeLabel}
                </span>
                <ChevronRight className="size-3.5 shrink-0 transition-transform group-hover:translate-x-0.5 group-hover:text-[var(--team-ink)]" />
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
              className={`flex min-h-[114px] flex-col justify-between rounded-[10px] border border-[var(--team-border)] bg-[var(--team-canvas)] p-3.5 transition-colors duration-75 ${
                discarded ? "opacity-55" : "hover:border-[var(--team-border-strong)]"
              }`}
            >
              <div className="flex w-full items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-[11.5px] text-[var(--team-muted)]">
                  <ListChecks className="size-3.5 opacity-75" strokeWidth={1.75} />
                  <span>草案</span>
                </span>
                {discarded ? (
                  <span className="rounded-[4px] bg-[var(--team-chip)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--team-faint)]">
                    已驳回
                  </span>
                ) : (
                  <span
                    className="rounded-[4px] px-1.5 py-0.5 text-[11px] font-medium"
                    style={{
                      backgroundColor: "var(--team-amber-fill)",
                      color: "var(--team-amber)",
                    }}
                  >
                    待确认
                  </span>
                )}
              </div>

              <div className="my-2 line-clamp-2 text-[13.5px] font-semibold leading-snug text-[var(--team-ink)]">
                {draft.title}
              </div>

              <div className="flex w-full items-center justify-between gap-2">
                <span className="truncate text-[12px] text-[var(--team-faint)]">{assignee}</span>
                {!discarded ? (
                  <div className="flex shrink-0 items-center gap-1.5">
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void onDiscard()}
                      className="rounded-[6px] px-2 py-1 text-[12px] text-[var(--team-muted)] transition-colors hover:bg-[var(--team-hover)] hover:text-[var(--team-ink)] disabled:opacity-45"
                    >
                      驳回
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void onConfirm()}
                      className="rounded-[6px] bg-[var(--team-primary-btn)] px-2.5 py-1 text-[12px] font-medium text-[var(--team-primary-btn-ink)] transition-opacity hover:opacity-90 disabled:opacity-45"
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
