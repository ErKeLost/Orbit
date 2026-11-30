import { useMemo, useState } from "react";
import { ChevronDown, ChevronRight, Loader } from "../../../shared/ui/icons";
import { formatRelativeTime, type PrDiff, type WorkItemThread } from "../../../lib/inbox";
import { Markdown } from "../../../components/Markdown";
import { descriptionExcerpt } from "../model/inboxExcerpt";

/**
 * Summary-pane building blocks, ported from monocode's `InboxPrOverview`:
 * a description excerpt that keeps images and code blocks unloaded, and a
 * "changed files" glance that shows churn before the full patch is opened.
 */

const GLANCE_FILES = 6;

export function InboxDescriptionSummary({ body }: { body: string }) {
  const excerpt = useMemo(() => descriptionExcerpt(body), [body]);
  const [expanded, setExpanded] = useState(false);

  if (!body.trim()) return <p className="text-ui text-ink-3">没有描述。</p>;
  if (!excerpt.truncated) {
    return (
      <div className="text-ui leading-relaxed text-ink-1 [&>*:first-child]:mt-0 [&>*:last-child]:mb-0">
        <Markdown content={body} />
      </div>
    );
  }
  return (
    <section data-inbox-description className="flex flex-col gap-2 rounded-lg border border-stroke bg-fill/40 px-3.5 py-3">
      {expanded ? (
        <div className="text-ui leading-relaxed text-ink-1 [&>*:first-child]:mt-0 [&>*:last-child]:mb-0">
          <Markdown content={body} />
        </div>
      ) : excerpt.text ? (
        <p className="line-clamp-4 whitespace-pre-line text-ui leading-relaxed text-ink-2">{excerpt.text}</p>
      ) : (
        <p className="text-ui text-ink-3">描述只有媒体内容。</p>
      )}
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((current) => !current)}
        className="inline-flex items-center gap-1 self-start text-xs text-ink-3 hover:text-ink-1"
      >
        <ChevronDown className={`size-3.5 transition-transform ${expanded ? "rotate-180" : ""}`} strokeWidth={1.75} />
        {expanded ? "收起描述" : "展开完整描述"}
        {!expanded && excerpt.images > 0 ? (
          <span className="text-ink-3/70">
            · {excerpt.images} 张图
          </span>
        ) : null}
      </button>
    </section>
  );
}

export function InboxPrChangesGlance({
  diff,
  loading,
  error,
  onOpenFile,
}: {
  diff?: PrDiff;
  loading: boolean;
  error?: string | null;
  onOpenFile: (path?: string) => void;
}) {
  const files = diff?.files ?? [];
  const maxChurn = Math.max(1, ...files.map((file) => file.additions + file.deletions));
  const shown = files.slice(0, GLANCE_FILES);

  return (
    <section data-inbox-pr-glance className="flex flex-col gap-2">
      <div className="flex items-center gap-2 text-xs text-ink-3">
        <h2 className="text-ink-2">变更文件</h2>
        {diff ? (
          <>
            <span className="tabular-nums">{files.length} 个文件</span>
            <span className="flex items-center gap-1.5 text-2xs font-semibold tabular-nums">
              <span className="text-positive">+{diff.additions}</span>
              <span className="text-negative">−{diff.deletions}</span>
            </span>
          </>
        ) : null}
        {loading ? <Loader className="size-3 animate-spin text-ink-3" /> : null}
        {files.length > 0 ? (
          <button type="button" onClick={() => onOpenFile()} className="ml-auto inline-flex items-center gap-0.5 hover:text-ink-1">
            {files.length > shown.length ? `查看全部 ${files.length} 个` : "查看补丁"}
            <ChevronRight className="size-3.5" strokeWidth={1.75} />
          </button>
        ) : null}
      </div>
      {error && !diff ? (
        <p className="text-xs text-ink-3">{error}</p>
      ) : diff && files.length === 0 ? (
        <p className="text-xs text-ink-3">没有文件变更。</p>
      ) : shown.length > 0 ? (
        <ul className="flex flex-col overflow-hidden rounded-lg border border-stroke">
          {shown.map((file) => {
            const slash = file.path.lastIndexOf("/");
            const dir = slash >= 0 ? file.path.slice(0, slash + 1) : "";
            const name = file.path.slice(slash + 1);
            const churn = file.additions + file.deletions;
            const width = Math.max(8, Math.round((churn / maxChurn) * 48));
            const added = churn > 0 ? (file.additions / churn) * width : 0;
            return (
              <li key={file.path} className="border-b border-stroke last:border-b-0">
                <button
                  type="button"
                  title={file.path}
                  onClick={() => onOpenFile(file.path)}
                  className="flex w-full min-w-0 items-center gap-2 px-3 py-1.5 text-left hover:bg-fill"
                >
                  <span className="flex min-w-0 flex-1 font-mono text-xs">
                    <span className="min-w-0 truncate text-ink-3">{dir}</span>
                    <span className="shrink-0 text-ink-1">{name}</span>
                  </span>
                  <span aria-hidden className="flex h-1.5 shrink-0 overflow-hidden rounded-full" style={{ width }}>
                    <span className="shrink-0 bg-positive/80" style={{ width: added }} />
                    <span className="flex-1 bg-negative/80" />
                  </span>
                  <span className="flex w-20 shrink-0 items-center justify-end gap-1.5 text-2xs font-semibold tabular-nums">
                    {file.additions > 0 ? <span className="text-positive">+{file.additions}</span> : null}
                    {file.deletions > 0 ? <span className="text-negative">−{file.deletions}</span> : null}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      ) : null}
    </section>
  );
}

/** Header line of a summary: who wrote it, and when it last moved. */
export function InboxThreadSummaryLine({ thread, updatedAt }: { thread?: WorkItemThread; updatedAt: string }) {
  const comments = thread?.comments.length ?? 0;
  return (
    <p className="text-2xs text-ink-3">
      {comments > 0 ? `${comments} 条讨论 · ` : null}更新于 {formatRelativeTime(updatedAt)}
    </p>
  );
}
