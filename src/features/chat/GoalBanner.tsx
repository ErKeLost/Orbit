import { useEffect, useState } from "react";
import { report, request } from "../../lib/rpc";
import { useWorkspace } from "../../lib/store";
import { Check, Square, X } from "../../shared/ui/icons";

type GoalState = {
  id: string;
  objective: string;
  startedAt: number;
  continuations: number;
  status: "active" | "completed" | "cancelled";
  summary?: string;
  evidence?: string[];
  endedAt?: number;
};

function parseGoal(raw: string | undefined): GoalState | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<GoalState>;
    if (typeof parsed.id !== "string" || typeof parsed.objective !== "string") return null;
    if (parsed.status !== "active" && parsed.status !== "completed" && parsed.status !== "cancelled") return null;
    return parsed as GoalState;
  } catch {
    return null;
  }
}

function formatDuration(ms: number): string {
  const secs = Math.max(0, Math.floor(ms / 1000));
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  return rem ? `${mins}m ${rem}s` : `${mins}m`;
}

/**
 * `/goal` 长任务自主闭环状态条：展示目标、续跑次数、已用时长与一键取消。
 */
export function GoalBanner() {
  const raw = useWorkspace((state) => state.statuses["gui-goal"]);
  const connectionId = useWorkspace((state) => state.connectionId);
  const goal = parseGoal(raw);
  const [now, setNow] = useState(() => Date.now());
  const active = goal?.status === "active";

  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [active]);

  if (!goal) return null;

  const elapsed = formatDuration((goal.endedAt ?? now) - goal.startedAt);
  const cancelGoal = () => {
    if (!connectionId) return;
    void request({ type: "prompt", message: "/gui-goal-cancel" }, 15_000, connectionId).catch(report);
  };

  return (
    <div className="mx-auto mb-1.5 flex w-full max-w-4xl items-center justify-between gap-2 rounded-xl border border-line-strong bg-surface-card px-3 py-1.5 font-sans text-xs">
      <div className="flex min-w-0 items-center gap-2">
        {active ? (
          <span className="inline-block size-2 shrink-0 animate-pulse rounded-full bg-accent" />
        ) : goal.status === "completed" ? (
          <Check aria-hidden className="size-3.5 shrink-0 text-positive" />
        ) : (
          <X aria-hidden className="size-3.5 shrink-0 text-ink-3" />
        )}
        <span className="shrink-0 rounded bg-accent/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-accent-ink">
          /goal
        </span>
        <span className="truncate font-medium text-ink-1" title={goal.objective}>
          {goal.objective}
        </span>
        <span className="shrink-0 font-mono text-2xs text-ink-3">
          {active ? `续跑 ${goal.continuations} 次 · ${elapsed}` : goal.status === "completed" ? `已核验完成 · ${elapsed}` : "已取消"}
        </span>
      </div>
      <button
        type="button"
        onClick={cancelGoal}
        className="inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-0.5 text-2xs text-ink-2 hover:bg-fill hover:text-ink-1"
        title={active ? "取消当前 Goal 模式" : "关闭横幅"}
      >
        {active ? <Square aria-hidden className="size-2.5 text-negative" /> : <X aria-hidden className="size-3" />}
        {active ? "停止目标" : "收起"}
      </button>
    </div>
  );
}
