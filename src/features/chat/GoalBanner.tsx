import { useEffect, useState } from "react";
import { report, request } from "../../lib/rpc";
import { useWorkspace } from "../../lib/store";
import { Check, Loader, Square, X } from "../../shared/ui/icons";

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
 * `/goal` 长任务自主闭环状态条：
 * 采用与输入框一致的暖色玻璃材质、齐平宽度和克制的文本层级。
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
    <div className="mx-auto w-full max-w-4xl px-1.5 pb-1.5">
      <div className="flex min-h-9 items-center justify-between gap-2 rounded-lg border border-line bg-fill-weak px-3 font-sans backdrop-blur-sm">
        <div className="flex min-w-0 items-center gap-2">
          {active ? (
            <Loader aria-hidden className="size-3.5 shrink-0 animate-spin text-accent" strokeWidth={1.75} />
          ) : goal.status === "completed" ? (
            <Check aria-hidden className="size-3.5 shrink-0 text-positive" strokeWidth={2} />
          ) : (
            <X aria-hidden className="size-3.5 shrink-0 text-ink-3" strokeWidth={1.75} />
          )}
          <span className="shrink-0 text-xs text-ink-3">目标</span>
          <span className="min-w-0 truncate text-ui font-medium text-ink-1" title={goal.objective}>
            {goal.objective}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <span className="text-2xs tabular-nums text-ink-3">
            {active
              ? `续跑 ${goal.continuations} 次 · ${elapsed}`
              : goal.status === "completed"
                ? `已核验完成 · ${elapsed}`
                : "已取消"}
          </span>
          <button
            type="button"
            onClick={cancelGoal}
            className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-2 text-2xs text-ink-2 transition-colors hover:bg-fill-strong hover:text-ink-1"
            title={active ? "停止当前目标循环" : "关闭"}
          >
            {active ? <Square aria-hidden className="size-2.5 text-negative" /> : <X aria-hidden className="size-3" />}
            {active ? "停止" : "收起"}
          </button>
        </div>
      </div>
    </div>
  );
}
