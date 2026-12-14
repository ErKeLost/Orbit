import { useEffect, useState, type MouseEvent as ReactMouseEvent } from "react";
import type { Part, Tool, WorkflowSnapshot } from "../../lib/protocol";
import { report } from "../../lib/rpc";
import { useWorkspace } from "../../lib/store";
import { workspaceTabs } from "../shell/use-workspace-tabs";
import { openSubagentTab } from "./subagentTab";
import { Shimmer } from "../../shared/ui/Shimmer";
import {
  copyText,
  openContextMenu,
  type ContextMenuEntry,
} from "../../shared/ui/contextMenu";
import {
  Bot,
  ChevronRight,
  Copy,
  ExternalLink,
  GitBranch,
  Loader,
  MessageSquare,
  PanelRight,
  X,
} from "../../shared/ui/icons";

type WorkflowTask = WorkflowSnapshot["phases"][number]["tasks"][number];

function parseWorkflowStatus(raw: string | undefined): WorkflowSnapshot | null {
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
 * Fallback for historical `run_workflow` calls recorded before `details.workflow`
 * existed: rebuild the phase/task structure from the tool call's arguments.
 */
function workflowFromArguments(part: Part, tool?: Tool): WorkflowSnapshot | null {
  const args = part.arguments;
  if (!args || typeof args !== "object") return null;
  const rawPhases = args.phases;
  if (!Array.isArray(rawPhases) || rawPhases.length === 0) return null;
  const title = typeof args.title === "string" && args.title.trim() ? args.title.trim() : "多阶段编排";
  const status: WorkflowSnapshot["status"] = tool?.running
    ? "running"
    : tool?.isError
      ? "failed"
      : "completed";
  const phases: WorkflowSnapshot["phases"] = [];
  for (const item of rawPhases) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const p = item as Record<string, unknown>;
    const rawTasks = p.tasks;
    if (typeof p.name !== "string" || !Array.isArray(rawTasks)) continue;
    const tasks: WorkflowTask[] = [];
    for (const rawTask of rawTasks) {
      if (!rawTask || typeof rawTask !== "object" || Array.isArray(rawTask)) continue;
      const t = rawTask as Record<string, unknown>;
      if (typeof t.name !== "string") continue;
      tasks.push({
        name: t.name,
        ...(typeof t.role === "string" ? { role: t.role } : {}),
        status: status === "running" ? "running" : status === "failed" ? "failed" : "completed",
      });
    }
    phases.push({
      name: p.name,
      mode: p.mode === "sequential" ? "sequential" : "parallel",
      status: status === "running" ? "running" : status === "failed" ? "failed" : "completed",
      tasks,
    });
  }
  if (phases.length === 0) return null;
  return { id: part.id ?? "wf", title, status, startedAt: 0, phases };
}

function formatDurationMs(ms: number | undefined): string {
  if (ms == null || !Number.isFinite(ms) || ms < 500) return "";
  const secs = ms / 1000;
  if (secs < 60) return `${secs >= 10 ? Math.round(secs) : secs.toFixed(1)}s`;
  const mins = Math.floor(secs / 60);
  const rem = Math.round(secs % 60);
  return rem ? `${mins}m ${rem}s` : `${mins}m`;
}

/** Crisp geometric status glyph matching Orbit's `TaskList` / call-chain language. */
function TaskGlyph({ status }: { status: WorkflowTask["status"] }) {
  if (status === "running") {
    return <Loader aria-hidden className="size-3.5 shrink-0 animate-spin text-accent" strokeWidth={1.75} />;
  }
  const done = status === "completed";
  const failed = status === "failed";
  return (
    <svg
      viewBox="0 0 16 16"
      aria-hidden
      className={`size-3.5 shrink-0 ${done ? "text-positive" : failed ? "text-negative" : "text-ink-3"}`}
    >
      <circle cx="8" cy="8" r="5.5" fill="none" stroke="currentColor" strokeWidth="1.25" />
      {done ? (
        <path
          d="M5.2 8.2 7.1 10.1 10.8 6.2"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.35"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      ) : null}
      {failed ? (
        <path
          d="M5.8 5.8 10.2 10.2M10.2 5.8 5.8 10.2"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.35"
          strokeLinecap="round"
        />
      ) : null}
    </svg>
  );
}

/**
 * `run_workflow` 直接嵌入 `Worked for …` 调用链中渲染：
 * - 运行中实时显示每个子任务的进行态、工具/摘要进展与跳动耗时；
 * - 点击任意子 Agent 任务都在右侧面板打开对应子会话标签页（支持多子 Agent 并排标签切换），
 *   不切走当前主会话。
 */
export function WorkflowToolRow({ part, tools }: { part: Part; tools: Record<string, Tool> }) {
  const tool = tools[part.id ?? ""];
  const liveStatusRaw = useWorkspace((state) => (tool?.running ? state.statuses["gui-workflow"] : undefined));
  const cwd = useWorkspace((state) => state.cwd);
  const connectionId = useWorkspace((state) => state.connectionId);
  const [open, setOpen] = useState(true);

  const liveSnapshot = tool?.running ? parseWorkflowStatus(liveStatusRaw) : null;
  const detailSnapshot = tool?.details?.workflow;
  // 运行中优先采用最新的 `gui-workflow` 实时状态（每个子任务进度 tick 都会推送），避免被旧的 tool.details 遮挡。
  const wf =
    (tool?.running && liveSnapshot && (!detailSnapshot?.id || liveSnapshot.id === detailSnapshot.id)
      ? liveSnapshot
      : detailSnapshot) ??
    liveSnapshot ??
    workflowFromArguments(part, tool);

  const running = Boolean(tool?.running) || wf?.status === "running";
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [running]);

  if (!wf) return null;

  const failed = Boolean(tool?.isError) || wf.status === "failed";
  const totalTasks = wf.phases.reduce((sum, p) => sum + p.tasks.length, 0);
  const doneTasks = wf.phases.reduce(
    (sum, p) => sum + p.tasks.filter((t) => t.status === "completed" || t.status === "failed").length,
    0,
  );
  const durationLabel = running
    ? wf.startedAt
      ? formatDurationMs(now - wf.startedAt)
      : ""
    : formatDurationMs(
        typeof tool?.durationMs === "number"
          ? tool.durationMs
          : wf.endedAt && wf.startedAt
            ? wf.endedAt - wf.startedAt
            : undefined,
      );

  const openTaskInRightPanel = (task: WorkflowTask, phaseIndex: number) => {
    openSubagentTab({
      workflowId: wf.id,
      phaseIndex,
      agentId: task.agentId,
      name: task.name,
      role: task.role,
      model: task.model,
      sessionPath: task.sessionPath,
      cwd: task.cwd || cwd,
      connectionId,
      worktreeBranch: task.worktreeBranch,
      status: task.status,
      summary: task.summary,
      error: task.error,
      startedAt: task.startedAt,
      endedAt: task.endedAt,
    });
  };

  const openTaskStandalone = (task: WorkflowTask) => {
    if (!task.sessionPath) return;
    void workspaceTabs.openSession({ path: task.sessionPath, cwd: task.cwd || cwd }).catch(report);
  };

  const onTaskContextMenu = (event: ReactMouseEvent, task: WorkflowTask, phaseIndex: number) => {
    const items: ContextMenuEntry[] = [
      {
        label: "在右侧面板打开",
        icon: <PanelRight strokeWidth={1.75} />,
        onSelect: () => openTaskInRightPanel(task, phaseIndex),
      },
    ];
    if (task.sessionPath) {
      items.push(
        {
          label: "在顶栏独立会话打开",
          icon: <MessageSquare strokeWidth={1.75} />,
          onSelect: () => openTaskStandalone(task),
        },
        { type: "separator" },
        {
          label: "复制会话路径",
          icon: <Copy strokeWidth={1.75} />,
          onSelect: () => copyText(task.sessionPath!, "已复制会话路径"),
        },
      );
    }
    items.push({
      label: "复制任务名",
      icon: <Copy strokeWidth={1.75} />,
      onSelect: () => copyText(task.name, "已复制任务名"),
    });
    if (task.summary) {
      items.push({
        label: "复制结果摘要",
        icon: <Copy strokeWidth={1.75} />,
        onSelect: () => copyText(task.summary!, "已复制摘要"),
      });
    }
    if (task.worktreeBranch) {
      items.push({
        label: `复制分支名 (${task.worktreeBranch})`,
        icon: <GitBranch strokeWidth={1.75} />,
        onSelect: () => copyText(task.worktreeBranch!, "已复制分支名"),
      });
    }
    openContextMenu(event, { label: `子 Agent ${task.name}`, width: 220, items });
  };

  return (
    <div className="flex min-w-0 flex-col py-0.5" data-workflow-call={wf.id}>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="group flex min-w-0 items-center gap-1.5 py-1 text-left"
      >
        <span className="grid size-3.5 shrink-0 place-items-center">
          {running ? (
            <Loader className="size-3.5 shrink-0 animate-spin text-accent" strokeWidth={1.75} />
          ) : (
            <Bot className={`size-3.5 shrink-0 ${failed ? "text-negative/80" : "text-ink-3"}`} strokeWidth={1.75} />
          )}
        </span>
        {running ? (
          <Shimmer className="min-w-0 flex-1 truncate font-sans text-sm" duration={1.6}>
            {wf.title}
          </Shimmer>
        ) : (
          <span
            className={`min-w-0 flex-1 truncate font-sans text-sm transition-colors duration-150 ${
              failed ? "text-negative" : "text-ink-2 group-hover:text-ink-1"
            }`}
          >
            {wf.title}
          </span>
        )}
        <span className="flex shrink-0 items-center gap-2 font-sans text-2xs tabular-nums text-ink-3">
          {running ? <span className="text-accent">运行中</span> : null}
          <span>
            {doneTasks}/{totalTasks}
          </span>
          {durationLabel ? <span>{durationLabel}</span> : null}
        </span>
        {failed ? <X className="size-3.5 shrink-0 text-negative" strokeWidth={2} /> : null}
        <ChevronRight
          className={`size-3.5 shrink-0 text-ink-3 transition-transform duration-150 ${open ? "rotate-90" : ""}`}
          strokeWidth={1.75}
        />
      </button>

      {open ? (
        <div className="ml-[6px] space-y-2 border-l border-stroke pb-1.5 pl-3 pt-0.5">
          {wf.phases.map((phase, pIdx) => (
            <div key={`${phase.name}-${pIdx}`} className="min-w-0">
              <div className="flex items-center gap-1.5 pb-0.5 font-sans text-2xs text-ink-3">
                <span className="min-w-0 truncate font-medium text-ink-2">{phase.name}</span>
                <span className="shrink-0 text-ink-3/80">· {phase.mode === "sequential" ? "串行" : "并行"}</span>
              </div>
              <div className="flex flex-col">
                {phase.tasks.map((task, tIdx) => {
                  const taskRunning = task.status === "running";
                  const taskDuration = taskRunning
                    ? task.startedAt
                      ? formatDurationMs(now - task.startedAt)
                      : ""
                    : task.startedAt && task.endedAt
                      ? formatDurationMs(task.endedAt - task.startedAt)
                      : "";
                  return (
                    <button
                      key={`${task.name}-${tIdx}`}
                      type="button"
                      title={`在右侧面板查看子会话：${task.name}${task.role ? ` (${task.role})` : ""}`}
                      onClick={() => openTaskInRightPanel(task, pIdx)}
                      onContextMenu={(event) => onTaskContextMenu(event, task, pIdx)}
                      className="group/task -mx-1.5 flex min-h-7 min-w-0 items-center gap-2 rounded-md px-1.5 text-left transition-colors duration-150 hover:bg-fill"
                    >
                      <TaskGlyph status={task.status} />
                      <span
                        className={`shrink-0 font-sans text-xs font-medium ${
                          task.status === "pending" ? "text-ink-3" : "text-ink-1"
                        }`}
                      >
                        {task.name}
                      </span>
                      {task.role ? (
                        <span className="shrink-0 font-mono text-2xs text-ink-3">{task.role}</span>
                      ) : null}
                      {task.error ? (
                        <span className="min-w-0 flex-1 truncate font-sans text-2xs text-negative" title={task.error}>
                          {task.error}
                        </span>
                      ) : taskRunning ? (
                        <Shimmer className="min-w-0 flex-1 truncate font-sans text-2xs" duration={1.6}>
                          {task.summary || "运行中"}
                        </Shimmer>
                      ) : task.summary ? (
                        <span className="min-w-0 flex-1 truncate font-sans text-2xs text-ink-3" title={task.summary}>
                          {task.summary}
                        </span>
                      ) : (
                        <span className="flex-1" />
                      )}
                      {task.worktreeBranch ? (
                        <span
                          className="inline-flex shrink-0 items-center gap-0.5 font-mono text-2xs text-accent-ink"
                          title={task.worktreeBranch}
                        >
                          <GitBranch aria-hidden className="size-3" strokeWidth={1.75} />
                          {task.worktreeBranch}
                        </span>
                      ) : null}
                      {taskDuration ? (
                        <span className="shrink-0 font-sans text-2xs tabular-nums text-ink-3">{taskDuration}</span>
                      ) : null}
                      <ExternalLink
                        aria-hidden
                        className="size-3 shrink-0 text-ink-3 opacity-0 transition-opacity duration-150 group-hover/task:opacity-100"
                        strokeWidth={1.75}
                      />
                    </button>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}
