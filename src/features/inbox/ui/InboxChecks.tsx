import { useEffect, useId, useRef, useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { report } from "../../../lib/rpc";
import type { GithubCheckDetails, PrCheck, PrChecks } from "../../../lib/inbox";
import { githubCheckDetails } from "../../../lib/inbox";
import {
  CircleAlert,
  CheckCircle,
  ChevronRight,
  CircleDashed,
  CircleHelp,
  CircleX,
  ExternalLink,
  LoaderCircle,
  Minus,
  RefreshCw,
  Sparkles,
  type IconComponent,
} from "../../../shared/ui/icons";
import {
  CHECK_STATES,
  checkDuration,
  checkState,
  checkStateLabel,
  countChecks,
  describeCheckCounts,
  githubActionsJobId,
  isHttpUrl,
  sortChecks,
  summarizePrChecks,
  type PrChecksView,
} from "../model/inboxChecks";
import { CheckRepairForm, type CheckRepair } from "./CheckRepairForm";
import { CheckRepairProgress, CheckRepairStatus, findCheckRepair, useCheckRepairs, type RepairGroup } from "./CheckRepairProgress";
import { CheckEvidence } from "./CheckEvidence";

/**
 * The Checks tab, ported from monocode's `ui/InboxPrChecks.tsx`.
 *
 * Failing checks come first and are the ones a repair can target; each row
 * shows either CI's own state or, once a repair session exists for it, the
 * repair tracker's verdict. Rows for GitHub Actions jobs expand into the job's
 * evidence: error annotations as source cards plus the run steps.
 */

const REFRESH_BUTTON =
  "grid size-6 shrink-0 place-items-center rounded-md text-ink-3 hover:bg-fill-strong hover:text-ink-1 disabled:cursor-default disabled:opacity-30 disabled:hover:bg-transparent disabled:hover:text-ink-3";

function checkMark(state: string): { Icon: IconComponent; className: string } {
  switch (checkState(state)) {
    case "pass":
      return { Icon: CheckCircle, className: "text-positive" };
    case "fail":
      return { Icon: CircleX, className: "text-negative" };
    case "pending":
      return { Icon: LoaderCircle, className: "animate-spin text-ink-3" };
    case "cancel":
      return { Icon: Minus, className: "text-ink-3" };
    case "unknown":
      return { Icon: CircleHelp, className: "text-ink-3" };
    case "skipping":
      return { Icon: CircleDashed, className: "text-ink-3/70" };
  }
}

function selectedChecksStillFailed(selected: readonly PrCheck[], current: readonly PrCheck[]): boolean {
  const failures = new Map<string, number>();
  const identity = (check: PrCheck) => JSON.stringify([check.workflow, check.name, check.url]);
  for (const check of current) {
    if (checkState(check.state) !== "fail") continue;
    const key = identity(check);
    failures.set(key, (failures.get(key) ?? 0) + 1);
  }
  return selected.every((check) => {
    const key = identity(check);
    const count = failures.get(key) ?? 0;
    if (count === 0) return false;
    failures.set(key, count - 1);
    return true;
  });
}

function PrCheckRow({
  check,
  cwd,
  repo,
  headOid,
  autoExpand,
  refreshToken,
  onFix,
  fixDisabled,
  fixAnchor,
  repairItem,
  wideStatus,
  revealToken,
}: {
  check: PrCheck;
  cwd: string;
  repo: string;
  headOid: string;
  autoExpand: boolean;
  refreshToken: unknown;
  onFix?: (anchor: HTMLButtonElement) => void;
  fixDisabled?: boolean;
  fixAnchor?: HTMLButtonElement;
  repairItem?: RepairGroup["items"][number];
  wideStatus: boolean;
  revealToken?: number;
}) {
  const rowRef = useRef<HTMLLIElement>(null);
  const fixRef = useRef<HTMLButtonElement>(null);
  const fixOpen = Boolean(fixAnchor && fixAnchor === fixRef.current);
  const jobId = githubActionsJobId(check.url, repo);
  const expandable = Boolean(cwd && jobId);
  const [expanded, setExpanded] = useState(autoExpand && expandable);
  useEffect(() => {
    if (!revealToken) return;
    if (expandable) setExpanded(true);
    const row = rowRef.current;
    if (!row) return;
    row.focus({ preventScroll: true });
    const scroller = row.closest<HTMLElement>("[data-inbox-detail-scroll]");
    if (!scroller) return;
    const bounds = scroller.getBoundingClientRect();
    const scaleY = scroller.offsetHeight ? bounds.height / scroller.offsetHeight : 1;
    // scrollIntoView also scrolls hidden ancestors, including the desktop shell.
    // Move only the PR viewport, accounting for browser preview zoom.
    scroller.scrollTop += (row.getBoundingClientRect().top - bounds.top) / (scaleY || 1) - scroller.clientTop;
  }, [revealToken, expandable]);
  const [details, setDetails] = useState<GithubCheckDetails | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [retry, setRetry] = useState(0);
  const detailsId = useId();
  const detailsKey = JSON.stringify([cwd, repo, headOid, jobId, check.state, check.startedAt, check.completedAt]);
  useEffect(() => {
    if (autoExpand && expandable) setExpanded(true);
  }, [autoExpand, expandable]);
  useEffect(() => {
    setDetails(null);
  }, [detailsKey]);
  useEffect(() => {
    if (!expanded || !jobId || !cwd) return;
    let active = true;
    setLoading(true);
    setError(null);
    // Routine polls keep evidence mounted while fetching updated job steps.
    githubCheckDetails(cwd, repo, jobId)
      .then(
        (result) => {
          if (active) setDetails(result);
        },
        (reason: unknown) => {
          if (active) setError(reason instanceof Error ? reason.message : String(reason));
        },
      )
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [expanded, cwd, repo, jobId, detailsKey, refreshToken, retry]);
  const mark = checkMark(check.state);
  const status = checkStateLabel(check.state);
  const duration = checkDuration(check.startedAt, check.completedAt);
  const workflow = check.workflow.trim();
  const meta = [workflow, status, duration].filter((part) => part).join(" · ");
  const failedStep = details?.steps
    .filter((step) => step.state === "fail")
    .map((step) => step.name)
    .join(", ");
  const failureMessage = details?.annotations
    .find((annotation) => annotation.level === "failure")
    ?.message.split(/\r?\n/)
    .find((line) => line.trim());
  const subtitle = failureMessage || (failedStep ? `失败于 ${failedStep}` : status);
  const title = `${check.name} · ${status}${duration ? `，用时 ${duration}` : ""}${workflow ? `，${workflow}` : ""}`;
  const url = check.url;
  const linked = isHttpUrl(url);
  const body = (
    <>
      <span className="grid h-7 w-5 shrink-0 place-items-center">
        <mark.Icon className={`size-4 ${mark.className}`} strokeWidth={1.75} />
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="flex min-w-0 items-baseline gap-2.5">
          <span
            data-check-name
            title={check.name}
            className="min-w-0 truncate text-sm font-medium leading-snug tracking-[-0.15px] text-ink-1 @max-[420px]/checks:text-xs"
          >
            {check.name}
          </span>
          {workflow ? <span className="min-w-0 shrink-[2] truncate text-2xs text-ink-3 @max-[560px]/checks:hidden">{workflow}</span> : null}
        </span>
        {(!repairItem || expanded) && (failureMessage || failedStep) ? (
          <span
            title={subtitle}
            className="mt-0.5 min-w-0 truncate text-xs leading-relaxed text-ink-3 @max-[420px]/checks:text-2xs"
          >
            {subtitle}
          </span>
        ) : null}
        <span className="sr-only">
          {meta}
          {failureMessage && failedStep ? `; 失败于 ${failedStep}` : ""}
        </span>
      </span>
    </>
  );
  const className = "flex w-full min-w-0 flex-1 items-center gap-2.5 rounded-md text-left";
  return (
    <li ref={rowRef} tabIndex={-1} className={`min-w-0 rounded-xl outline-none ${expanded ? "bg-fill-weak/60" : ""}`}>
      <div className="group/check flex min-w-0 items-center gap-2 rounded-xl px-2 py-2 hover:bg-fill-weak/60 @max-[420px]/checks:gap-1">
        {expandable ? (
          <button
            type="button"
            aria-label={`${check.name} 详情`}
            aria-expanded={expanded}
            aria-controls={detailsId}
            onClick={() => setExpanded(!expanded)}
            className={`${className} min-w-0 flex-1 focus-visible:outline focus-visible:outline-1 focus-visible:outline-ink-1/50`}
          >
            {body}
          </button>
        ) : linked ? (
          // The desktop WebView cannot rely on target=_blank, so rows open
          // through the same opener as every other external link.
          <button type="button" title={title} aria-label={title} onClick={() => void openUrl(url).catch(report)} className={className}>
            {body}
          </button>
        ) : (
          <div title={title} className={className}>
            {body}
          </div>
        )}
        <span className={`shrink-0 text-left ${wideStatus ? "w-24" : "w-14"}`}>
          {repairItem ? (
            <CheckRepairStatus item={repairItem} />
          ) : (
            <span className={`text-2xs ${mark.className.replace("animate-spin", "")}`}>{status}</span>
          )}
        </span>
        <span className="mr-1 w-11 shrink-0 whitespace-nowrap text-right text-[10px] tabular-nums text-ink-3 @max-[480px]/checks:hidden">{duration}</span>
        {onFix ? (
          <button
            type="button"
            ref={fixRef}
            onClick={(event) => onFix(event.currentTarget)}
            disabled={fixDisabled}
            aria-haspopup="dialog"
            aria-expanded={fixOpen}
            aria-label={`用 AI 修复 ${check.name}`}
            title="用 AI 修复"
            className="grid size-7 shrink-0 place-items-center rounded-lg bg-fill text-ink-2 hover:bg-selection hover:text-ink-1 focus-visible:outline focus-visible:outline-1 focus-visible:outline-ink-1/50"
          >
            <Sparkles className="size-3.5" strokeWidth={1.75} />
          </button>
        ) : (
          <span className="size-7 shrink-0" aria-hidden="true" />
        )}
        {expandable ? (
          <button
            type="button"
            aria-label={`${expanded ? "收起" : "展开"} ${check.name} 详情`}
            aria-expanded={expanded}
            aria-controls={detailsId}
            onClick={() => setExpanded(!expanded)}
            className="grid size-7 shrink-0 place-items-center rounded-lg text-ink-3 hover:bg-fill hover:text-ink-1 focus-visible:outline focus-visible:outline-1 focus-visible:outline-ink-1/50"
          >
            <ChevronRight className={`size-3 transition-transform motion-reduce:transition-none ${expanded ? "rotate-90" : ""}`} strokeWidth={1.75} />
          </button>
        ) : (
          <span className="size-7 shrink-0" aria-hidden="true" />
        )}
        {linked ? (
          <button
            type="button"
            title="在 GitHub 查看完整日志"
            aria-label={`在 GitHub 查看 ${check.name}`}
            onClick={() => void openUrl(url).catch(report)}
            className={`${REFRESH_BUTTON} opacity-60 group-hover/check:opacity-100 focus-visible:opacity-100`}
          >
            <ExternalLink className="size-3" strokeWidth={1.75} />
          </button>
        ) : (
          <span className="size-6 shrink-0" aria-hidden="true" />
        )}
      </div>
      {expanded ? (
        <div id={detailsId} className="min-w-0 space-y-3 py-3 pl-10 pr-3 text-xs @max-[420px]/checks:pl-3">
          {loading && !details ? (
            <p role="status" className="flex items-center gap-2 px-2 py-1 text-ink-3">
              <LoaderCircle className="size-4 shrink-0 animate-spin" strokeWidth={1.75} />
              读取步骤…
            </p>
          ) : null}
          {error ? (
            <div role="alert" className="space-y-2 text-ink-2">
              <p>无法读取 job 详情。</p>
              <p className="break-words text-2xs">{error}</p>
              <button type="button" onClick={() => setRetry((value) => value + 1)} className="rounded px-2 py-1 hover:bg-fill">
                重试
              </button>
            </div>
          ) : null}
          {details ? (
            <>
              {details.annotations.length ? <CheckEvidence annotations={details.annotations} cwd={cwd} repo={repo} headOid={headOid} /> : null}
              {details.steps.length ? (
                <details className="group/steps">
                  <summary className="flex cursor-pointer list-none items-center gap-1 text-2xs text-ink-3 hover:text-ink-1 [&::-webkit-details-marker]:hidden">
                    <ChevronRight className="size-3 transition-transform group-open/steps:rotate-90 motion-reduce:transition-none" />
                    查看运行步骤
                    <span className="ml-auto pl-2 text-right text-[10px] text-ink-3/70 @max-[420px]/checks:hidden">
                      {describeCheckCounts(countChecks(details.steps))}
                    </span>
                  </summary>
                  <ol className="space-y-1" aria-label={`${check.name} 步骤`}>
                    {details.steps.map((step, index) => {
                      const stepMark = checkMark(step.state);
                      return (
                        <li key={index} className={`flex items-center gap-2 rounded px-2 py-1 ${step.state === "fail" ? "bg-negative/5" : ""}`}>
                          <stepMark.Icon className={`size-4 shrink-0 ${stepMark.className}`} strokeWidth={1.75} />
                          <span className="min-w-0 flex-1 break-words text-ink-2">
                            {step.name}
                            <span className="sr-only">：{checkStateLabel(step.state)}</span>
                          </span>
                          <span className="shrink-0 tabular-nums text-ink-3">{checkDuration(step.startedAt, step.completedAt)}</span>
                        </li>
                      );
                    })}
                  </ol>
                </details>
              ) : (
                <p className="text-ink-3">这个 job 没有报告步骤。</p>
              )}
              {check.state === "fail" && !details.annotations.length && !details.notice ? (
                <p className="mt-3 text-ink-3">没有错误注解。请在 GitHub 查看完整日志。</p>
              ) : null}
              {details.notice ? <p role="status" className="mt-3 text-ink-3">{details.notice}</p> : null}
            </>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}

/**
 * Checks tab body: manual refresh, initial loading, the no-checks state and a
 * load error with retry. A failed refresh keeps the previous rows on screen
 * behind an explicit out-of-date notice.
 */
export function InboxPrChecks({
  view,
  onRefresh,
  cwd = "",
  repo = "",
  url = "",
  repair,
}: {
  view: PrChecksView;
  onRefresh: () => void;
  cwd?: string;
  repo?: string;
  url?: string;
  repair?: CheckRepair;
}) {
  const { checks, loading, refreshing, error, stale } = view;
  const repairGroups = useCheckRepairs(cwd, repo, repair?.number, view);
  const revealScope = JSON.stringify([cwd, repo, repair?.number, checks?.headOid]);
  const [revealed, setRevealed] = useState<{ name: string; workflow: string; scope: string; token: number } | null>(null);
  const [filter, setFilter] = useState<"attention" | "all">("attention");
  const [showOthers, setShowOthers] = useState(false);
  const allFixRef = useRef<HTMLButtonElement>(null);
  const [selection, setSelection] = useState<{ checks: PrCheck[]; anchor: HTMLButtonElement; scope: string } | null>(null);
  const selectionValid = Boolean(
    selection && checks && selection.scope === revealScope && selectedChecksStillFailed(selection.checks, checks.checks),
  );
  useEffect(() => {
    if (selection && !selectionValid) setSelection(null);
  }, [selection, selectionValid]);
  if (loading) {
    return (
      <div className="flex justify-center py-10 text-ink-3">
        <LoaderCircle className="size-4 animate-spin" strokeWidth={1.75} />
      </div>
    );
  }
  if (!checks && error) {
    return (
      <div className="flex flex-col items-start gap-2 px-6 py-6" data-inbox-pr-checks>
        <p role="alert" className="text-xs text-ink-3">
          {error}
        </p>
        <button
          type="button"
          title="重试读取检查"
          aria-label="重试读取检查"
          onClick={onRefresh}
          className="inline-flex h-7 items-center gap-1.5 rounded-md border border-stroke px-3 text-xs text-ink-2 hover:bg-fill"
        >
          <RefreshCw className="size-3.5" strokeWidth={1.75} />
          重试
        </button>
      </div>
    );
  }
  const rows = checks ? sortChecks(checks.checks) : [];
  const counts = countChecks(rows);
  const attention = counts.fail + counts.pending + counts.cancel + counts.unknown;
  const activeFilter = attention ? filter : "all";
  const groups = CHECK_STATES.map((state) => ({
    state,
    rows: rows.filter((row) => checkState(row.state) === state),
    hidden: activeFilter === "attention" && !showOthers && (state === "pass" || state === "skipping"),
  }));
  const headline = counts.fail
    ? `${counts.fail} 项检查需要修复`
    : counts.pending
      ? `${counts.pending} 项检查正在运行`
      : attention
        ? `${attention} 项检查需要关注`
        : counts.pass
          ? "检查全部通过"
          : "没有运行检查";
  const summary = describeCheckCounts({ ...counts, fail: 0 });
  return (
    <section data-inbox-pr-checks aria-label="Pull Request 检查" className="@container/checks mx-auto flex w-full max-w-5xl flex-col gap-2 px-8 py-5">
      <div className="mb-3 flex min-w-0 flex-wrap items-start justify-between gap-3 px-2">
        <div className="min-w-0">
          {rows.length ? (
            <>
              <h2 className="text-lg font-medium leading-snug tracking-[-0.35px] @max-[420px]/checks:text-base">{headline}</h2>
              {summary ? <p className="mt-1 text-xs text-ink-3">{summary}。</p> : null}
              <span className="sr-only">{describeCheckCounts(counts)}</span>
            </>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {repair && rows.some((row) => row.state === "fail") ? (
            <button
              ref={allFixRef}
              type="button"
              disabled={refreshing || stale || Boolean(error)}
              onClick={(event) =>
                setSelection({
                  checks: rows.filter((row) => row.state === "fail"),
                  anchor: event.currentTarget,
                  scope: revealScope,
                })
              }
              aria-haspopup="dialog"
              aria-label="修复全部失败项"
              aria-expanded={Boolean(selection && selection.anchor === allFixRef.current)}
              className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg bg-ink-1 px-2.5 text-xs font-medium text-background-base hover:bg-ink-1/80 focus-visible:outline focus-visible:outline-1 focus-visible:outline-ink-1/50"
            >
              <Sparkles className="size-3.5" strokeWidth={1.75} />
              修复全部失败项
              <span aria-hidden="true" className="ml-1 border-l border-current/20 pl-2 text-[10px] opacity-55">
                {counts.fail}
              </span>
            </button>
          ) : null}
          <button type="button" title="刷新检查" aria-label="刷新检查" disabled={refreshing} onClick={onRefresh} className={REFRESH_BUTTON}>
            {refreshing ? <LoaderCircle className="size-3.5 animate-spin" strokeWidth={1.75} /> : <RefreshCw className="size-3.5" strokeWidth={1.75} />}
          </button>
        </div>
      </div>
      {repair ? (
        <CheckRepairProgress
          cwd={cwd}
          repo={repo}
          repair={repair}
          view={view}
          onShowCheck={(check) => {
            setFilter("all");
            setSelection(null);
            setRevealed((previous) => ({ name: check.name, workflow: check.workflow, scope: revealScope, token: (previous?.token ?? 0) + 1 }));
          }}
        />
      ) : null}
      {stale && error ? <p role="status" className="px-2 text-xs text-ink-3">显示的可能不是最新结果。</p> : null}
      {selection && selectionValid && repair ? (
        <CheckRepairForm
          key={`${selection.scope}:${JSON.stringify(selection.checks)}`}
          anchor={selection.anchor}
          checks={selection.checks}
          headOid={checks?.headOid ?? ""}
          cwd={cwd}
          repo={repo}
          url={url}
          repair={repair}
          blocked={refreshing || stale || Boolean(error)}
          onClose={() => setSelection(null)}
        />
      ) : null}
      {rows.length > 0 ? (
        <div className="flex items-center justify-between gap-3 py-2">
          <div className="inline-flex gap-0.5 rounded-lg border border-stroke bg-fill-weak/60 p-0.5" aria-label="筛选检查">
            {(
              [
                ["attention", "需要关注", attention],
                ["all", "全部检查", rows.length],
              ] as const
            ).map(([value, label, count]) => (
              <button
                key={value}
                type="button"
                aria-label={`${label}: ${count}`}
                aria-pressed={activeFilter === value}
                disabled={value === "attention" && !attention}
                onClick={() => {
                  setFilter(value);
                  setShowOthers(false);
                  setSelection(null);
                }}
                className={`inline-flex items-center gap-2 rounded-md px-2.5 py-1 text-xs disabled:opacity-40 ${
                  activeFilter === value ? "bg-selection text-ink-1 shadow-sm" : "text-ink-3 hover:text-ink-1"
                }`}
              >
                {label}
                <span className="tabular-nums text-ink-3">{count}</span>
              </button>
            ))}
          </div>
          <span className="text-[10px] text-ink-3 @max-[420px]/checks:hidden">{counts.fail ? "失败项在前" : ""}</span>
        </div>
      ) : null}
      {rows.length === 0 ? (
        <p className="text-xs text-ink-3">这个 Pull Request 没有 CI 检查。</p>
      ) : (
        <>
          {groups.map((group) =>
            group.rows.length ? (
              <div key={group.state} hidden={group.hidden} className={group.hidden ? "hidden" : ""}>
                <h3 className="mb-1.5 mt-3 flex items-center gap-2 px-2 text-xs font-normal text-ink-3">
                  {checkStateLabel(group.state)}
                  <span className="text-[10px] text-ink-3/70">{group.rows.length}</span>
                </h3>
                <ul className="flex flex-col gap-0.5">
                  {group.rows.map((check, index) => (
                    <PrCheckRow
                      key={JSON.stringify([
                        cwd,
                        repo,
                        repair?.number,
                        checks?.headOid,
                        check.workflow,
                        check.name,
                        check.url,
                        group.rows.slice(0, index).filter((row) => row.workflow === check.workflow && row.name === check.name && row.url === check.url)
                          .length,
                      ])}
                      check={check}
                      wideStatus={repairGroups.length > 0}
                      revealToken={
                        revealed?.scope === revealScope && revealed.name === check.name && revealed.workflow === check.workflow ? revealed.token : undefined
                      }
                      repairItem={checks ? findCheckRepair(repairGroups, check, checks) : undefined}
                      onFix={
                        repair && check.state === "fail"
                          ? (anchor) => setSelection({ checks: [check], anchor, scope: revealScope })
                          : undefined
                      }
                      fixDisabled={refreshing || stale || Boolean(error)}
                      fixAnchor={selection?.anchor}
                      cwd={cwd}
                      repo={repo}
                      headOid={checks?.headOid ?? ""}
                      autoExpand={repairGroups.length === 0 && check === rows.find((row) => row.state === "fail")}
                      refreshToken={checks}
                    />
                  ))}
                </ul>
              </div>
            ) : null,
          )}
          {activeFilter === "attention" && counts.pass + counts.skipping > 0 ? (
            <button
              type="button"
              aria-expanded={showOthers}
              onClick={() => setShowOthers(!showOthers)}
              className="mt-3 flex items-center gap-2 border-t border-stroke px-2 pt-4 text-left text-2xs text-ink-3 hover:text-ink-1"
            >
              <ChevronRight className={`size-3 ${showOthers ? "rotate-90" : ""}`} />
              {describeCheckCounts({ ...countChecks([]), pass: counts.pass, skipping: counts.skipping })}
            </button>
          ) : null}
        </>
      )}
    </section>
  );
}

/** The Checks tab label plus an overall mark whose name spells out the counts. */
export function PrChecksTab({ overall, selected, onSelect }: { overall: ReturnType<typeof summarizePrChecks>; selected: boolean; onSelect: () => void }) {
  const mark = overallMark(overall);
  const label = `检查：${overall.description}`;
  const failClass = mark.className.split(" ").find((entry) => entry.startsWith("text-")) ?? "";
  return (
    <button
      type="button"
      role="tab"
      aria-selected={selected}
      aria-label={label}
      title={label}
      onClick={onSelect}
      className={`relative flex h-7 items-center gap-1.5 rounded-md px-3 text-xs leading-none select-none ${
        selected ? "bg-selection text-ink-1" : "text-ink-3 hover:text-ink-1"
      }`}
    >
      <span className="leading-none">检查</span>
      <mark.Icon className={`size-3.5 shrink-0 ${mark.className}`} strokeWidth={1.75} />
      {overall.kind === "fail" ? <span className={`tabular-nums leading-none ${failClass}`}>{overall.failed}</span> : null}
    </button>
  );
}

function overallMark(overall: ReturnType<typeof summarizePrChecks>): { Icon: IconComponent; className: string } {
  switch (overall.kind) {
    case "loading":
      return { Icon: LoaderCircle, className: "animate-spin text-ink-3" };
    case "error":
      return { Icon: CircleAlert, className: "text-negative" };
    case "fail":
      return { Icon: CircleX, className: "text-negative" };
    case "pending":
      return { Icon: LoaderCircle, className: "animate-spin text-warning" };
    case "pass":
      return { Icon: CheckCircle, className: "text-positive" };
    case "neutral":
      return { Icon: CircleDashed, className: "text-ink-3" };
  }
}

export type { PrChecks };
