import { useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { Markdown } from "../../../components/Markdown";
import { report } from "../../../lib/rpc";
import { toast } from "../../../shared/ui/toast";
import { Button } from "../../../shared/ui/controls";
import {
  formatRelativeTime,
  githubWorkItemComment,
  gitlabWorkItemComment,
  type InboxProvider,
  type WorkItem,
  type WorkItemComment,
  type WorkItemThread,
} from "../../../lib/inbox";
import { Check, ChevronDown, CornerDownRight, Loader, MessageSquare, X } from "../../../shared/ui/icons";
import { canPostComment, commentBody, reviewDecisionLabel } from "../model/inboxView";
import { recordInboxSelfActivity } from "../model/inboxSelfActivity";
import { Avatar } from "./InboxList";

/**
 * The discussion timeline, ported from monocode's `InboxComments`: comments and
 * commits in one chronological rail, long bodies folded until asked for, review
 * verdicts as chips, and one composer at the bottom.
 */

const COMMENT_PREVIEW_HEIGHT = 160;

type Entry = { at: number; kind: "comment"; comment: WorkItemComment } | { at: number; kind: "commit"; oid: string; message: string; author: string; url: string };

function timeOf(value: string): number {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function activityTimeline(thread: WorkItemThread): Entry[] {
  const entries: Entry[] = thread.comments.map((comment) => ({ at: timeOf(comment.createdAt), kind: "comment" as const, comment }));
  for (const commit of thread.commits ?? []) {
    entries.push({ at: timeOf(commit.committedDate), kind: "commit", oid: commit.oid, message: commit.messageHeadline, author: commit.author, url: commit.url });
  }
  return entries.sort((left, right) => left.at - right.at);
}

function CollapsibleBody({ body }: { body: string }) {
  const bodyId = useId();
  const contentRef = useRef<HTMLDivElement>(null);
  const [overflows, setOverflows] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const collapsed = overflows && !expanded;

  useLayoutEffect(() => {
    const content = contentRef.current;
    if (!content) return;
    const measure = () => setOverflows(content.getBoundingClientRect().height > COMMENT_PREVIEW_HEIGHT);
    measure();
    // Observe the unclipped content so wrapping, fonts and media can change the preview.
    const observer = new ResizeObserver(measure);
    observer.observe(content);
    return () => observer.disconnect();
  }, []);

  return (
    <>
      <div
        id={bodyId}
        style={collapsed ? { maxHeight: COMMENT_PREVIEW_HEIGHT } : undefined}
        className={collapsed ? "overflow-clip [mask-image:linear-gradient(black_calc(100%_-_24px),transparent)]" : undefined}
      >
        <div ref={contentRef} inert={collapsed} className="flow-root text-ink-1">
          <Markdown content={body || "（无内容）"} />
        </div>
      </div>
      {overflows ? (
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls={bodyId}
          onClick={() => setExpanded((current) => !current)}
          className="inline-flex min-h-7 items-center gap-1 self-start rounded-md px-2 text-xs text-ink-2 transition-colors hover:bg-fill hover:text-ink-1 focus-visible:outline-2 focus-visible:outline-accent"
        >
          <ChevronDown aria-hidden className={`size-3.5 ${expanded ? "rotate-180" : ""}`} strokeWidth={1.75} />
          {expanded ? "收起全文" : "展开全文"}
        </button>
      ) : null}
    </>
  );
}

function CommentRow({ comment, onReply }: { comment: WorkItemComment; onReply: (comment: WorkItemComment) => void }) {
  return (
    <div className="flex gap-2.5">
      <span className="mt-0.5">
        <Avatar login={comment.author} url={comment.authorAvatarUrl} size={18} />
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <header className="flex flex-wrap items-center gap-1.5">
          <span className="text-xs font-medium text-ink-1">{comment.author || "未知用户"}</span>
          {comment.kind === "review" && comment.state ? (
            <span className="rounded bg-fill-strong px-1.5 py-px text-2xs font-medium text-ink-2">{reviewDecisionLabel(comment.state)}</span>
          ) : null}
          {comment.kind === "review_comment" ? (
            <span className="inline-flex items-center gap-1 rounded bg-fill-strong px-1.5 py-px text-2xs text-ink-2">
              <MessageSquare className="size-3" strokeWidth={1.75} />
              评审意见
            </span>
          ) : null}
          <span className="text-2xs text-ink-3">{formatRelativeTime(comment.createdAt)}</span>
        </header>
        {comment.path ? (
          <p className="flex items-center gap-1.5 text-2xs text-ink-3">
            <span className="truncate rounded bg-fill-strong px-1.5 py-px font-mono">{comment.path}</span>
            {comment.line ? <span className="shrink-0">:{comment.line}</span> : null}
            {comment.resolved ? (
              <span className="inline-flex shrink-0 items-center gap-1 rounded bg-positive/10 px-1.5 py-px text-positive">
                <Check className="size-3" strokeWidth={2} />
                已解决
              </span>
            ) : null}
          </p>
        ) : null}
        <CollapsibleBody body={comment.body} />
        {comment.kind === "review_comment" && comment.threadId ? (
          <button type="button" onClick={() => onReply(comment)} className="inline-flex items-center gap-1 self-start text-2xs text-ink-3 hover:text-ink-1">
            <CornerDownRight className="size-3" strokeWidth={1.75} />
            回复此评审串
          </button>
        ) : null}
        {comment.replies.length > 0 ? (
          <div className="mt-1 flex flex-col gap-2.5 border-l border-stroke pl-3">
            {comment.replies.map((reply) => (
              <CommentRow key={reply.id} comment={reply} onReply={onReply} />
            ))}
          </div>
        ) : null}
      </div>
    </div>
  );
}

export function InboxComments({
  provider,
  cwd,
  item,
  thread,
  threadError,
  onRefresh,
}: {
  provider: InboxProvider;
  cwd: string;
  item: WorkItem;
  thread?: WorkItemThread;
  threadError?: string | null;
  onRefresh: () => void;
}) {
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const composerHintId = useId();
  const [draft, setDraft] = useState("");
  const [replyTo, setReplyTo] = useState<WorkItemComment | null>(null);
  const [posting, setPosting] = useState(false);
  const entries = useMemo(() => (thread ? activityTimeline(thread) : []), [thread]);

  const replyToComment = (comment: WorkItemComment) => {
    setReplyTo(comment);
    composerRef.current?.focus();
  };

  const post = async () => {
    const body = commentBody(draft);
    if (!canPostComment(draft, posting)) return;
    setPosting(true);
    try {
      if (provider === "github") {
        await githubWorkItemComment(cwd, item.repo, item.kind, item.number, body, replyTo?.threadId ?? "");
      } else {
        await gitlabWorkItemComment(item.repo, item.kind, item.number, body);
      }
      // This revision is ours: linked conversations must not announce it back.
      recordInboxSelfActivity({ provider, repo: item.repo, kind: item.kind, number: item.number });
      setDraft("");
      setReplyTo(null);
      onRefresh();
      toast.success("评论已发送");
    } catch (error) {
      report(error);
      toast.warning("评论发送失败", { description: String(error) });
    } finally {
      setPosting(false);
    }
  };

  return (
    <section className="flex flex-col gap-4">
      <h2 className="text-xs font-medium text-ink-2">讨论</h2>
      {threadError ? (
        <p className="text-xs text-negative">{threadError}</p>
      ) : !thread ? (
        <div className="flex items-center gap-2 text-xs text-ink-3">
          <Loader className="size-3.5 animate-spin" />
          读取讨论…
        </div>
      ) : entries.length === 0 ? (
        <p className="text-ui text-ink-3">还没有讨论。</p>
      ) : (
        <div className="flex flex-col gap-4">
          {entries.map((entry) => (
            <TimelineEntry key={entry.kind === "commit" ? `c:${entry.oid}` : `m:${entry.comment.id}`} entry={entry} onReply={replyToComment} />
          ))}
        </div>
      )}
      {thread?.truncated ? <p className="text-2xs text-ink-3">讨论较多，仅显示最近部分；完整内容请在浏览器查看。</p> : null}
      <form
        className="flex min-w-0 flex-col gap-2 border-t border-stroke pt-4"
        onSubmit={(event) => {
          event.preventDefault();
          void post();
        }}
      >
        {replyTo ? (
          <div className="flex items-center gap-2 text-xs text-ink-2">
            <CornerDownRight className="size-3.5 shrink-0" strokeWidth={1.75} />
            <span className="min-w-0 truncate">回复 {replyTo.author} 的评审串</span>
            <Button size="icon" title="取消回复" onClick={() => setReplyTo(null)}>
              <X strokeWidth={1.75} />
            </Button>
          </div>
        ) : null}
        <div className="flex min-w-0 flex-col rounded-lg border border-line-strong bg-surface-card/90 focus-within:border-accent/70">
          <textarea
            ref={composerRef}
            rows={3}
            value={draft}
            disabled={posting}
            spellCheck={false}
            placeholder={replyTo ? "写下回复…" : "写下评论…"}
            aria-label={replyTo ? "回复输入" : "评论输入"}
            aria-describedby={composerHintId}
            onChange={(event) => setDraft(event.target.value)}
            className="field-sizing-content min-h-20 max-h-40 w-full resize-none overflow-y-auto bg-transparent px-3 py-2 text-ui text-ink-1 outline-none placeholder:text-ink-2"
          />
          <div className="flex flex-wrap items-center justify-between gap-2 px-2 pb-2 pl-3">
            <span id={composerHintId} className="text-xs text-ink-2">支持 Markdown</span>
            <Button type="submit" variant="default" disabled={!canPostComment(draft, posting)}>
              {posting ? <Loader className="animate-spin" /> : null}
              {replyTo ? "发送回复" : "发送评论"}
            </Button>
          </div>
        </div>
      </form>
    </section>
  );
}

function TimelineEntry({ entry, onReply }: { entry: Entry; onReply: (comment: WorkItemComment) => void }) {
  if (entry.kind === "comment") return <CommentRow comment={entry.comment} onReply={onReply} />;
  return (
    <button
      type="button"
      onClick={() => entry.url && void openUrl(entry.url).catch(report)}
      className="flex min-w-0 items-center gap-2 text-left text-xs text-ink-2 hover:text-ink-1"
    >
      <ChevronDown className="size-3 shrink-0 -rotate-90 opacity-50" strokeWidth={2} />
      <span className="shrink-0 rounded bg-fill-strong px-1.5 py-px font-mono text-2xs text-ink-2">{entry.oid.slice(0, 7)}</span>
      <span className="min-w-0 flex-1 truncate">{entry.message}</span>
      <span className="shrink-0 text-2xs text-ink-3">{entry.author}</span>
    </button>
  );
}

/** Wrapper so a summary can put the timeline behind a heading of its own. */
export function InboxCommentsSection(props: Parameters<typeof InboxComments>[0]): ReactNode {
  return <InboxComments {...props} />;
}
