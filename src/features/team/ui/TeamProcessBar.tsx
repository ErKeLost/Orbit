import { memo, useState } from "react";
import { Check, ChevronDown, ExternalLink } from "lucide-react";
import type { TeamProcessSummary, TeamTimelineStatus } from "../model/types";

function formatSec(ms?: number): string {
  if (!ms || ms <= 0) return "";
  if (ms < 1000) return `${ms}ms`;
  return `${Math.max(1, Math.round(ms / 1000))}s`;
}

export const TeamProcessBar = memo(function TeamProcessBar({
  status,
  summary,
  onOpenLog,
}: {
  status: TeamTimelineStatus;
  summary?: TeamProcessSummary;
  onOpenLog?: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const running = status === "working" || status === "queued";

  if (!running && (!summary || (summary.stepCount === 0 && !summary.tools?.length))) {
    return null;
  }

  const steps = summary?.stepCount ?? 0;
  const headline = summary?.headline || (running ? "正在思考与执行…" : "已完成执行");
  const dur = formatSec(summary?.durationMs);
  const tools = summary?.tools ?? [];

  return (
    <div className="mb-2.5 rounded-[8px] border border-[var(--team-border)] bg-[var(--team-sidebar)]">
      <div className="flex min-h-[32px] items-center justify-between gap-2 px-3 py-1 text-[12px] text-[var(--team-muted)]">
        <button
          type="button"
          onClick={() => tools.length > 0 && setExpanded((v) => !v)}
          className="flex min-w-0 flex-1 items-center gap-1.5 text-left hover:text-[var(--team-ink)]"
        >
          {running ? (
            <span className="inline-block size-[6px] shrink-0 animate-pulse rounded-[1.5px] bg-[var(--team-blue)]" />
          ) : (
            <Check className="size-3.5 shrink-0 text-[var(--team-green)]" strokeWidth={2.2} />
          )}
          <span className="team-tabular truncate">
            {running ? "处理中" : "过程"}
            {steps > 0 ? ` · ${steps} 步` : ""}
            {headline ? ` · ${headline}` : ""}
            {!running && dur ? ` · ${dur}` : ""}
          </span>
          {tools.length > 0 ? (
            <ChevronDown
              className={`size-3.5 shrink-0 opacity-70 transition-transform ${expanded ? "rotate-180" : ""}`}
            />
          ) : null}
        </button>

        {onOpenLog ? (
          <button
            type="button"
            onClick={onOpenLog}
            className="inline-flex shrink-0 items-center gap-1 rounded-[5px] px-1.5 py-0.5 text-[11.5px] text-[var(--team-muted)] transition-colors hover:bg-[var(--team-selected)] hover:text-[var(--team-ink)]"
          >
            <ExternalLink className="size-3 opacity-75" />
            <span>日志</span>
          </button>
        ) : null}
      </div>

      {expanded && tools.length > 0 ? (
        <div className="flex flex-col gap-1 border-t border-[var(--team-border)] px-3 py-2 text-[11.5px]">
          {tools.map((tool, index) => (
            <div key={`${tool.id}-${index}`} className="flex items-center justify-between gap-2 text-[var(--team-muted)]">
              <div className="flex min-w-0 items-center gap-2">
                <span
                  className="inline-block size-[5px] shrink-0 rounded-[1px]"
                  style={{
                    backgroundColor: tool.isError ? "var(--team-red)" : "var(--team-green)",
                  }}
                />
                <span className="font-mono text-[11px] font-medium text-[var(--team-ink-secondary)]">
                  {tool.name}
                </span>
                <span className="truncate text-[var(--team-faint)]">{tool.summary}</span>
              </div>
              {tool.durationMs != null ? (
                <span className="team-tabular shrink-0 text-[11px] text-[var(--team-faint)]">
                  {formatSec(tool.durationMs)}
                </span>
              ) : null}
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
});
