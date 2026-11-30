import { useId, useState, useSyncExternalStore } from "react";
import { normalizePathKey } from "../../../lib/inbox";
import { subscribeCiRepairs, getCiRepairs, type TrackedCiRepair } from "../model/ciRepairTracking";
import {
  checkState,
  githubActionsJobId,
  type CheckState,
  type PrChecks,
  type PrChecksView,
} from "../model/inboxChecks";
import type { PrCheck } from "../../../lib/inbox";
import { CheckCircle, ChevronRight, CircleDashed, CircleX, LoaderCircle, MessageSquare, type IconComponent } from "../../../shared/ui/icons";
import type { CheckRepair } from "./CheckRepairForm";

type RepairState = CheckState | "repairing" | "waiting" | "stale" | "refreshing" | "stopped" | "interrupted" | "agent-error";
type RepairItem = {
  attempt: TrackedCiRepair;
  check: TrackedCiRepair["checks"][number];
  state: RepairState;
};
export type RepairGroup = { sessionId: string; items: RepairItem[] };

/**
 * Repair progress for the Checks tab, ported from monocode's
 * `ui/CheckRepairProgress.tsx`.
 *
 * Every tracked attempt contributes one item per included check. An item is
 * `repairing` while its conversation runs, `waiting` until a *distinct, newer*
 * CI job for the same check reports back on a newer PR commit — then it takes
 * that job's state. The same job URL or the same commit can never verify a
 * repair, and a name shared by two jobs stays `waiting` rather than letting one
 * green result vouch for both.
 */
export function findCheckRepair(groups: RepairGroup[], check: PrCheck, current: PrChecks): RepairItem | undefined {
  const candidates = groups
    .flatMap((group) => group.items)
    .filter((item) => item.check.name === check.name && item.check.workflow === check.workflow);
  const exact = candidates.find((item) => item.attempt.headOid === current.headOid && item.check.url === check.url);
  if (exact) return exact;
  // A new commit changes job URLs. Match by name only when both sides are unique.
  if (candidates.length !== 1 || candidates[0].attempt.headOid === current.headOid) return undefined;
  return current.checks.filter((entry) => entry.name === check.name && entry.workflow === check.workflow).length === 1 ? candidates[0] : undefined;
}

function repairState(attempt: TrackedCiRepair, check: RepairItem["check"], view: PrChecksView, ambiguous: boolean): RepairState {
  if (attempt.phase === "running") return "repairing";
  if (attempt.phase === "failed") return "agent-error";
  if (attempt.phase === "cancelled") return "stopped";
  if (attempt.phase === "interrupted") return "interrupted";
  if (view.stale || view.error) return "stale";
  if (view.loading || view.refreshing) return "refreshing";
  const current = view.checks;
  if (!current || current.headOid === attempt.headOid || ambiguous) return "waiting";
  const matches = current.checks.filter((item) => item.name === check.name && item.workflow === check.workflow);
  const originals = attempt.checks.filter((item) => item.name === check.name && item.workflow === check.workflow);
  if (matches.length !== 1 || originals.length !== 1) return "waiting";
  const latest = matches[0];
  // Only a distinct, newer job can verify a completed repair attempt.
  if (
    (githubActionsJobId(check.url, attempt.repo) && latest.url === check.url) ||
    !latest.startedAt ||
    !Number.isFinite(Date.parse(latest.startedAt)) ||
    Date.parse(latest.startedAt) < attempt.startedAt
  )
    return "waiting";
  return checkState(latest.state);
}

export function useCheckRepairs(cwd: string, repo: string, number: number | undefined, view: PrChecksView): RepairGroup[] {
  const attempts = useSyncExternalStore(subscribeCiRepairs, getCiRepairs, getCiRepairs);
  const seen = new Map<string, { headOid: string; urls: Set<string | null> }>();
  const groups = new Map<string, RepairGroup>();
  const counts = new Map<string, number>();
  for (const attempt of attempts) {
    if (normalizePathKey(attempt.cwd) !== normalizePathKey(cwd) || attempt.repo.toLowerCase() !== repo.toLowerCase() || attempt.number !== number)
      continue;
    for (const check of attempt.checks) {
      const key = JSON.stringify([check.workflow, check.name]);
      const previous = seen.get(key);
      if (previous && (previous.headOid !== attempt.headOid || previous.urls.has(check.url))) continue;
      if (previous) previous.urls.add(check.url);
      else seen.set(key, { headOid: attempt.headOid, urls: new Set([check.url]) });
      const group = groups.get(attempt.sessionId) ?? { sessionId: attempt.sessionId, items: [] };
      group.items.push({ attempt, check, state: "waiting" });
      counts.set(key, (counts.get(key) ?? 0) + 1);
      groups.set(attempt.sessionId, group);
    }
  }
  for (const group of groups.values()) {
    for (const item of group.items) {
      const key = JSON.stringify([item.check.workflow, item.check.name]);
      item.state = repairState(item.attempt, item.check, view, (counts.get(key) ?? 0) > 1);
    }
  }
  return [...groups.values()];
}

const neutral = "text-ink-3";
const positive = "text-positive";
const negative = "text-negative";
const active = "text-accent";

const states: Record<RepairState, { label: string; summary: string; Icon: IconComponent; color: string }> = {
  repairing: { label: "修复中", summary: "修复进行中", Icon: LoaderCircle, color: active },
  waiting: { label: "等待 CI", summary: "等待新的 CI 结果", Icon: CircleDashed, color: neutral },
  refreshing: { label: "刷新中", summary: "正在刷新 CI 结果", Icon: LoaderCircle, color: neutral },
  stale: { label: "已过期", summary: "CI 结果可能过期", Icon: CircleDashed, color: neutral },
  pass: { label: "CI 通过", summary: "通过", Icon: CheckCircle, color: positive },
  fail: { label: "仍然失败", summary: "仍失败", Icon: CircleX, color: negative },
  pending: { label: "CI 运行中", summary: "运行中", Icon: LoaderCircle, color: active },
  cancel: { label: "CI 已取消", summary: "已取消", Icon: CircleDashed, color: neutral },
  skipping: { label: "CI 已跳过", summary: "已跳过", Icon: CircleDashed, color: neutral },
  unknown: { label: "未知", summary: "未知", Icon: CircleDashed, color: neutral },
  stopped: { label: "已停止", summary: "修复已停止", Icon: CircleDashed, color: neutral },
  interrupted: { label: "已中断", summary: "跟踪已中断", Icon: CircleDashed, color: neutral },
  "agent-error": { label: "Agent 未能完成", summary: "Agent 未能完成", Icon: CircleX, color: negative },
};

function StatusIcon({ state }: { state: RepairState }) {
  const { Icon, color } = states[state];
  return (
    <Icon
      aria-hidden="true"
      strokeWidth={1.75}
      className={`size-3.5 shrink-0 ${color} ${["repairing", "refreshing", "pending"].includes(state) ? "animate-spin motion-reduce:animate-none" : ""}`}
    />
  );
}

export function CheckRepairStatus({ item }: { item: RepairItem }) {
  const status = states[item.state];
  return (
    <span
      data-repair-status
      role="status"
      title={status.summary}
      className={`inline-flex shrink-0 items-center gap-1.5 text-2xs font-medium ${status.color}`}
    >
      <StatusIcon state={item.state} />
      {status.label}
    </span>
  );
}

function RepairCard({
  group,
  repair,
  view,
  onShowCheck,
}: {
  group: RepairGroup;
  repair: CheckRepair;
  view: PrChecksView;
  onShowCheck?: (check: RepairItem["check"]) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const detailsId = useId();
  const counts = new Map<RepairState, number>();
  for (const item of group.items) counts.set(item.state, (counts.get(item.state) ?? 0) + 1);
  const priority: RepairState[] = [
    "repairing",
    "agent-error",
    "fail",
    "stale",
    "refreshing",
    "pending",
    "waiting",
    "interrupted",
    "stopped",
    "cancel",
    "unknown",
    "skipping",
    "pass",
  ];
  const lead = priority.find((state) => counts.has(state))!;
  const label = `${group.items.length} 项检查`;
  const single = group.items.length === 1 ? group.items[0] : undefined;
  const canShowCheck =
    single?.state === "pass" &&
    onShowCheck &&
    view.checks?.checks.filter((check) => check.name === single.check.name && check.workflow === single.check.workflow).length === 1;
  return (
    <div className="overflow-hidden rounded-lg border border-stroke bg-fill/40">
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2.5">
        <button
          type="button"
          aria-label={`${label}的修复详情`}
          aria-expanded={expanded}
          aria-controls={detailsId}
          onClick={() => setExpanded(!expanded)}
          className="flex min-w-0 flex-1 items-center gap-2.5 rounded text-left focus-visible:outline focus-visible:outline-1 focus-visible:outline-ink-1/50"
        >
          <StatusIcon state={lead} />
          <span className="min-w-0 flex-1">
            <span role="status" className="flex flex-wrap gap-x-3 gap-y-0.5 text-xs font-medium">
              {[...counts].map(([state, count]) => (
                <span key={state} className={states[state].color}>
                  {["pass", "fail", "pending", "cancel", "skipping", "unknown"].includes(state)
                    ? single
                      ? states[state].label
                      : `${count} ${states[state].summary}`
                    : counts.size === 1
                      ? states[state].summary
                      : `${count} ${states[state].label}`}
                </span>
              ))}
            </span>
            <span
              title={single ? `${single.check.workflow}: ${single.check.name}` : undefined}
              className="mt-0.5 block truncate text-2xs text-ink-3"
            >
              {single ? single.check.name : `CI 修复 · ${label}`}
            </span>
          </span>
          <ChevronRight
            aria-hidden="true"
            className={`size-3 shrink-0 text-ink-3 transition-transform motion-reduce:transition-none ${expanded ? "rotate-90" : ""}`}
          />
        </button>
        {canShowCheck ? (
          <button
            type="button"
            onClick={() => onShowCheck?.(single.check)}
            className="shrink-0 rounded-md px-2 py-1.5 text-2xs text-ink-2 hover:bg-selection hover:text-ink-1 focus-visible:outline focus-visible:outline-1 focus-visible:outline-ink-1/50"
          >
            查看检查
          </button>
        ) : null}
        {repair.onOpenSession ? (
          <button
            type="button"
            onClick={() => void repair.onOpenSession?.(group.sessionId)}
            className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-stroke px-2.5 py-1.5 text-2xs text-ink-2 hover:bg-selection hover:text-ink-1 focus-visible:outline focus-visible:outline-1 focus-visible:outline-ink-1/50"
          >
            <MessageSquare aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
            打开会话
          </button>
        ) : null}
      </div>
      {expanded ? (
        <div id={detailsId} className="space-y-2 border-t border-stroke px-3 py-2.5 text-2xs text-ink-3">
          <p>包含的检查</p>
          <ul className="flex max-h-36 flex-wrap gap-1.5 overflow-y-auto">
            {group.items.map(({ check }) => (
              <li
                key={JSON.stringify([check.workflow, check.name, check.url])}
                title={check.workflow}
                className="max-w-full truncate rounded bg-fill px-2 py-1 text-ink-2"
              >
                {check.name}
              </li>
            ))}
          </ul>
          <p>
            PR 最新 commit：<span className="font-mono">{view.checks?.headOid.slice(0, 7) || "未知"}</span>。结果会出现在下方的检查里。
          </p>
        </div>
      ) : null}
    </div>
  );
}

export function CheckRepairProgress({
  cwd,
  repo,
  repair,
  view,
  onShowCheck,
}: {
  cwd: string;
  repo: string;
  repair: CheckRepair;
  view: PrChecksView;
  onShowCheck?: (check: RepairItem["check"]) => void;
}) {
  const groups = useCheckRepairs(cwd, repo, repair.number, view);
  if (!groups.length) return null;
  return (
    <div className="space-y-2" aria-label="修复进度">
      {groups.map((group) => (
        <RepairCard key={group.sessionId} group={group} repair={repair} view={view} onShowCheck={onShowCheck} />
      ))}
    </div>
  );
}
