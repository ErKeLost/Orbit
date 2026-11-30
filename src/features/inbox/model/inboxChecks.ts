import type { PrCheck, PrChecks } from "../../../lib/inbox";

export type { PrChecks };

/** What the Checks tab knows about one PR's checks right now (monocode's `GithubPrChecksView`). */
export type PrChecksView = {
  checks: PrChecks | null;
  loading: boolean;
  refreshing: boolean;
  /** A failed refresh kept the previous rows on screen behind an out-of-date notice. */
  stale: boolean;
  error: string | null;
  refresh: () => void;
};

/**
 * Pull request check helpers, ported from monocode's `model/githubPrChecks.ts`.
 *
 * The backend owns the run/conclusion → state mapping; this module only names,
 * orders and counts what came back, so the Checks tab and the repair tracker
 * agree on what "fail", "pending" and a duplicate job mean.
 */

export type CheckState = "pass" | "fail" | "pending" | "skipping" | "cancel" | "unknown";

export function checkState(state: string): CheckState {
  return state === "pass" || state === "fail" || state === "pending" || state === "skipping" || state === "cancel"
    ? state
    : "unknown";
}

/** A GitHub Actions job id when the check URL is one of this repo's jobs. */
export function githubActionsJobId(url: string | null, repo: string): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    if (parsed.origin !== "https://github.com") return null;
    const prefix = `/${repo}/`;
    if (!parsed.pathname.toLowerCase().startsWith(prefix.toLowerCase())) return null;
    const path = parsed.pathname.slice(prefix.length);
    return /^(?:actions\/runs\/\d+\/job|runs\/\d+\/jobs)\/([1-9]\d*)\/?$/.exec(path)?.[1] ?? null;
  } catch {
    return null;
  }
}

export const CHECK_STATES: readonly CheckState[] = ["fail", "pending", "cancel", "unknown", "pass", "skipping"];

const CHECK_STATE_LABELS: Record<CheckState, string> = {
  pass: "通过",
  fail: "失败",
  pending: "进行中",
  cancel: "已取消",
  unknown: "未知",
  skipping: "已跳过",
};

export function checkStateLabel(state: string): string {
  return CHECK_STATE_LABELS[checkState(state)];
}

/** Group checks by outcome; the sort is stable so each group keeps its arrival order. */
export function sortChecks(checks: readonly PrCheck[]): PrCheck[] {
  return [...checks].sort((a, b) => CHECK_STATES.indexOf(checkState(a.state)) - CHECK_STATES.indexOf(checkState(b.state)));
}

export function countChecks(checks: readonly Pick<PrCheck, "state">[]): Record<CheckState, number> {
  const counts: Record<CheckState, number> = { pass: 0, fail: 0, pending: 0, skipping: 0, cancel: 0, unknown: 0 };
  for (const check of checks) counts[checkState(check.state)] += 1;
  return counts;
}

/** One clause per non-zero state, so color never carries the counts alone. */
export function describeCheckCounts(counts: Record<CheckState, number>): string | null {
  const parts = CHECK_STATES.filter((state) => counts[state] > 0).map((state) => `${counts[state]} ${CHECK_STATE_LABELS[state]}`);
  return parts.length > 0 ? parts.join("，") : null;
}

export type PrChecksOverall =
  | { kind: "loading"; description: string }
  | { kind: "error"; description: string }
  | { kind: "fail"; failed: number; description: string }
  | { kind: "pending"; description: string }
  | { kind: "neutral"; description: string }
  | { kind: "pass"; description: string };

/**
 * Overall indicator priority: load error, then fail, pending, cancel/unknown,
 * and success only when a pass exists beside passing/skipping checks. An empty
 * or skipping-only list stays neutral, and initial loading never reads as
 * "no checks".
 */
export function summarizePrChecks(input: { loading: boolean; error: string | null; checks: readonly PrCheck[] | null }): PrChecksOverall {
  if (input.loading) return { kind: "loading", description: "读取检查中" };
  if (input.error) {
    const counts = input.checks ? countChecks(input.checks) : null;
    const saved = counts ? describeCheckCounts(counts) : null;
    return {
      kind: "error",
      description: saved ? `检查读取失败，显示的是可能过期的结果：${saved}` : "检查读取失败",
    };
  }
  const checks = input.checks ?? [];
  const counts = countChecks(checks);
  if (counts.fail > 0) return { kind: "fail", failed: counts.fail, description: describeCheckCounts(counts) ?? "没有检查" };
  if (counts.pending > 0) return { kind: "pending", description: describeCheckCounts(counts) ?? "没有检查" };
  if (counts.cancel > 0 || counts.unknown > 0) return { kind: "neutral", description: describeCheckCounts(counts) ?? "没有检查" };
  if (counts.pass > 0) return { kind: "pass", description: describeCheckCounts(counts) ?? "没有检查" };
  return { kind: "neutral", description: describeCheckCounts(counts) ?? "没有检查" };
}

/** Duration only exists when both stamps parse and complete at or after start. */
export function checkDuration(startedAt: string | null, completedAt: string | null): string | null {
  if (!startedAt || !completedAt) return null;
  const start = Date.parse(startedAt);
  const end = Date.parse(completedAt);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return null;
  const totalSeconds = Math.round((end - start) / 1000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${String(minutes % 60).padStart(2, "0")}m`;
}

export function isHttpUrl(url: string | null): url is string {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

/** The checks tab keeps polling while something is still running. */
export function checksPollInterval(checks: PrCheck[] | undefined): number | false {
  return checks?.some((check) => checkState(check.state) === "pending") ? 30_000 : false;
}
