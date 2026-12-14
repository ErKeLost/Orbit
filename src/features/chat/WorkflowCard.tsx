import { useState } from "react";
import { report, request } from "../../lib/rpc";
import { useWorkspace } from "../../lib/store";
import { Check, ChevronRight, GitBranch, X } from "../../shared/ui/icons";

type WorkflowTask = {
  name: string;
  role?: string;
  status: "pending" | "running" | "completed" | "failed";
  summary?: string;
  error?: string;
  worktreeBranch?: string;
};

type WorkflowPhase = {
  name: string;
  mode: "parallel" | "sequential";
  status: "pending" | "running" | "completed" | "failed";
  tasks: WorkflowTask[];
};

type WorkflowSnapshot = {
  id: string;
  title: string;
  status: "running" | "completed" | "failed";
  startedAt: number;
  endedAt?: number;
  phases: WorkflowPhase[];
};

function parseWorkflow(raw: string | undefined): WorkflowSnapshot | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<WorkflowSnapshot>;
    if (typeof parsed.id !== "string" || !Array.isArray(parsed.phases)) return null;
    return parsed as WorkflowSnapshot;
  } catch {
    return null;
  }
}

/**
 * `/run-workflow` 多阶段编排进度卡片：按 Phase 展开每个隔离任务的角色、状态和工作树分支。
 */
export function WorkflowCard() {
  const raw = useWorkspace((state) => state.statuses["gui-workflow"]);
  const connectionId = useWorkspace((state) => state.connectionId);
  const wf = parseWorkflow(raw);
  const [expanded, setExpanded] = useState(true);

  if (!wf) return null;

  const totalTasks = wf.phases.reduce((sum, p) => sum + p.tasks.length, 0);
  const doneTasks = wf.phases.reduce((sum, p) => sum + p.tasks.filter((t) => t.status === "completed" || t.status === "failed").length, 0);
  const activePhase = wf.phases.find((p) => p.status === "running")?.name ?? wf.phases.at(-1)?.name ?? "";

  const dismiss = () => {
    if (!connectionId) return;
    void request({ type: "prompt", message: "/gui-workflow-dismiss" }, 15_000, connectionId).catch(report);
  };

  return (
    <div className="mx-auto mb-2 w-full max-w-4xl overflow-hidden rounded-xl border border-line-strong bg-surface-card font-sans text-xs">
      <div className="flex items-center justify-between gap-2 px-3 py-2">
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="flex min-w-0 flex-1 items-center gap-2 text-left"
        >
          <ChevronRight
            aria-hidden
            className={`size-3.5 shrink-0 text-ink-3 transition-transform ${expanded ? "rotate-90" : ""}`}
          />
          <span className={`inline-block size-2 shrink-0 rounded-full ${wf.status === "running" ? "animate-pulse bg-accent" : wf.status === "completed" ? "bg-positive" : "bg-negative"}`} />
          <span className="truncate font-medium text-ink-1">workflow · {wf.title}</span>
          {activePhase ? <span className="shrink-0 text-2xs text-ink-3">· {activePhase}</span> : null}
          <span className="shrink-0 font-mono text-2xs text-ink-3">
            {doneTasks}/{totalTasks}
          </span>
        </button>
        {wf.status !== "running" ? (
          <button
            type="button"
            onClick={dismiss}
            aria-label="收起工作流进度"
            className="rounded-md p-1 text-ink-3 hover:bg-fill hover:text-ink-1"
          >
            <X aria-hidden className="size-3.5" />
          </button>
        ) : null}
      </div>

      {expanded ? (
        <div className="space-y-2 border-t border-line px-3 py-2">
          {wf.phases.map((phase, idx) => (
            <div key={`${phase.name}-${idx}`} className="space-y-1">
              <div className="flex items-center gap-1.5 text-2xs font-medium text-ink-2">
                <span>{phase.name}</span>
                <span className="rounded bg-fill px-1 py-0.5 font-mono text-[10px] text-ink-3">
                  {phase.mode === "sequential" ? "串行" : "并行"}
                </span>
              </div>
              <div className="grid grid-cols-1 gap-1 sm:grid-cols-2">
                {phase.tasks.map((task, tIdx) => (
                  <div
                    key={`${task.name}-${tIdx}`}
                    className="flex items-center justify-between gap-2 rounded-lg border border-line/70 bg-surface-raised/60 px-2.5 py-1.5"
                  >
                    <div className="flex min-w-0 items-center gap-1.5">
                      {task.status === "completed" ? (
                        <Check aria-hidden className="size-3 shrink-0 text-positive" />
                      ) : task.status === "failed" ? (
                        <X aria-hidden className="size-3 shrink-0 text-negative" />
                      ) : (
                        <span className={`inline-block size-2 shrink-0 rounded-full ${task.status === "running" ? "animate-pulse bg-accent" : "bg-ink-3/40"}`} />
                      )}
                      <span className="truncate font-mono text-2xs text-ink-1">{task.name}</span>
                      {task.role ? <span className="rounded bg-fill px-1 py-0.5 font-mono text-[10px] text-ink-3">{task.role}</span> : null}
                    </div>
                    {task.worktreeBranch ? (
                      <span className="inline-flex shrink-0 items-center gap-0.5 font-mono text-[10px] text-accent-ink">
                        <GitBranch aria-hidden className="size-2.5" />
                        {task.worktreeBranch}
                      </span>
                    ) : task.error ? (
                      <span className="truncate text-[10px] text-negative" title={task.error}>{task.error}</span>
                    ) : null}
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}
