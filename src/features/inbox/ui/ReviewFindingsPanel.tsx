import { useMemo, useState } from "react";
import { ChevronDown } from "../../../shared/ui/icons";
import {
  SEVERITY_LABEL,
  SEVERITY_ORDER,
  type ReviewSeverity,
} from "../model/inboxReview";
import { countBySeverity, sortFindings, type ReviewFinding, type ReviewReport } from "../model/reviewFindings";

/**
 * The findings list rendered from the agent's JSON block, the way Claude Code
 * presents a review: a severity summary, one row per finding with `file:line`
 * and why it was flagged, and a selection you can hand straight to the fix loop.
 *
 * Important findings start selected. Pre-existing ones never do: they are real
 * bugs, but they are not this change's job to fix.
 */

const DOT: Record<ReviewSeverity, string> = {
  important: "bg-negative",
  "pre-existing": "bg-ink-3",
  nit: "bg-warning",
};

const TEXT: Record<ReviewSeverity, string> = {
  important: "text-negative",
  "pre-existing": "text-ink-3",
  nit: "text-warning",
};

export function ReviewFindingsPanel({
  report,
  onFix,
  fixing,
}: {
  report: ReviewReport;
  onFix?: (findings: ReviewFinding[]) => void;
  fixing?: boolean;
}) {
  const [open, setOpen] = useState(true);
  const [chosen, setChosen] = useState<Set<number> | null>(null);
  const findings = useMemo(() => sortFindings(report.findings), [report.findings]);
  const counts = useMemo(() => countBySeverity(findings), [findings]);
  const selected = chosen ?? new Set(findings.map((finding, index) => (finding.severity === "important" ? index : -1)).filter((index) => index >= 0));
  const selectedFindings = findings.filter((_, index) => selected.has(index));

  const toggle = (index: number) => {
    const next = new Set(selected);
    if (next.has(index)) next.delete(index);
    else next.add(index);
    setChosen(next);
  };

  if (findings.length === 0) {
    return (
      <div data-review-findings className="flex shrink-0 items-center gap-2 border-b border-stroke bg-positive/[0.06] px-3 py-1.5 text-2xs">
        <span className="size-1.5 rounded-full bg-positive" />
        <span className="text-ink-2">没有可执行的问题</span>
        {report.summary ? <span className="min-w-0 truncate text-ink-3">· {report.summary}</span> : null}
      </div>
    );
  }

  return (
    <section data-review-findings className="flex min-h-0 shrink-0 flex-col border-b border-stroke bg-fill/30">
      <div className="flex h-8 shrink-0 items-center gap-2 px-3 text-2xs">
        {SEVERITY_ORDER.map((severity) =>
          counts[severity] > 0 ? (
            <span key={severity} className={`inline-flex items-center gap-1 ${TEXT[severity]}`}>
              <span className={`size-1.5 rounded-full ${DOT[severity]}`} />
              {SEVERITY_LABEL[severity]} {counts[severity]}
            </span>
          ) : null,
        )}
        <span className="min-w-0 flex-1 truncate text-ink-3">{report.summary}</span>
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((value) => !value)}
          className="inline-flex shrink-0 items-center gap-0.5 text-ink-3 hover:text-ink-1"
        >
          <ChevronDown className={`size-3 transition-transform ${open ? "rotate-180" : ""}`} strokeWidth={2} />
          {open ? "收起" : "展开"}
        </button>
      </div>
      {open ? (
        <div className="min-h-0 max-h-72 overflow-y-auto overscroll-none">
          <ul className="flex flex-col">
            {findings.map((finding, index) => (
              <li key={`${finding.file}:${finding.line ?? 0}:${index}`} className="flex gap-2 border-t border-stroke/60 px-3 py-1.5">
                <input
                  type="checkbox"
                  checked={selected.has(index)}
                  onChange={() => toggle(index)}
                  aria-label={`选择 ${finding.file} 的发现`}
                  className="mt-0.5 size-3.5 shrink-0"
                />
                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <div className="flex min-w-0 items-center gap-2 text-2xs">
                    <span className={`inline-flex shrink-0 items-center gap-1 ${TEXT[finding.severity]}`}>
                      <span className={`size-1.5 rounded-full ${DOT[finding.severity]}`} />
                      {SEVERITY_LABEL[finding.severity]}
                    </span>
                    <span className="min-w-0 shrink truncate font-mono text-ink-2">
                      {finding.file}
                      {finding.line != null ? `:${finding.line}` : ""}
                    </span>
                  </div>
                  <p className="text-xs leading-snug text-ink-1">{finding.issue}</p>
                  {finding.why ? (
                    <details className="group">
                      <summary className="cursor-pointer list-none text-2xs text-ink-3 hover:text-ink-2">
                        为什么这样判断
                      </summary>
                      <p className="mt-1 whitespace-pre-line text-2xs leading-relaxed text-ink-3">{finding.why}</p>
                    </details>
                  ) : null}
                  {finding.fix ? <p className="text-2xs text-ink-3">建议：{finding.fix}</p> : null}
                </div>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {onFix && open ? (
        <div className="flex shrink-0 items-center gap-2 border-t border-stroke px-3 py-1.5">
          <button
            type="button"
            disabled={selectedFindings.length === 0 || fixing}
            onClick={() => onFix(selectedFindings)}
            className="h-6 rounded-md bg-ink-1 px-2.5 text-2xs font-medium text-background-base hover:bg-ink-1/80 disabled:opacity-40"
          >
            {fixing ? "发送中…" : `修复选中（${selectedFindings.length}）`}
          </button>
          <span className="text-2xs text-ink-3">只修勾选的；Pre-existing 默认不选</span>
        </div>
      ) : null}
    </section>
  );
}
