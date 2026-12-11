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
    <div className="mb-2.5 rounded-control border border-line bg-fill-weak">
      <div className="flex min-h-8 items-center justify-between gap-2 px-3 py-1 text-xs text-ink-2">
        <button
          type="button"
          onClick={() => tools.length > 0 && setExpanded((v) => !v)}
          className="flex min-w-0 flex-1 items-center gap-1.5 text-left transition-colors hover:text-ink-1"
        >
          {running ? (
            <span className="inline-block size-1.5 shrink-0 animate-pulse rounded-full bg-accent" />
          ) : (
            <Check className="size-3.5 shrink-0 text-positive" strokeWidth={2.2} />
          )}
          <span className="tabular-nums truncate">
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
            className="inline-flex shrink-0 items-center gap-1 rounded-keycap px-1.5 py-0.5 text-2xs text-ink-3 transition-colors hover:bg-fill-strong hover:text-ink-1"
          >
            <ExternalLink className="size-3 opacity-75" />
            <span>日志</span>
          </button>
        ) : null}
      </div>

      {expanded && tools.length > 0 ? (
        <div className="flex flex-col gap-1 border-t border-line px-3 py-2 text-2xs">
          {tools.map((tool, index) => (
            <div key={`${tool.id}-${index}`} className="flex items-center justify-between gap-2 text-ink-2">
              <div className="flex min-w-0 items-center gap-2">
                <span
                  className={`inline-block size-1.5 shrink-0 rounded-full ${
                    tool.isError ? "bg-negative" : "bg-positive"
                  }`}
                />
                <span className="font-mono text-2xs font-medium text-ink-2">
                  {tool.name}
                </span>
                <span className="truncate text-ink-3">{tool.summary}</span>
              </div>
              {tool.durationMs != null ? (
                <span className="tabular-nums shrink-0 text-2xs text-ink-3">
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
