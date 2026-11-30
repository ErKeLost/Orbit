import { useMemo, useState, type ReactNode } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { Markdown } from "../../../components/Markdown";
import { report } from "../../../lib/rpc";
import { toast } from "../../../shared/ui/toast";
import { TextArea } from "../../../shared/ui/controls";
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

const FOLD_CHARS = 640;
const FOLD_LINES = 10;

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
  const [open, setOpen] = useState(false);
  const folded = body.length > FOLD_CHARS || body.split("\n").length > FOLD_LINES;
  if (!folded || open) {
    return (
      <div className="text-ui leading-relaxed text-ink-1 [&>*:first-child]:mt-0 [&>*:last-child]:mb-0">
        <Markdown content={body || "（无内容）"} />
      </div>
    );
  }
  const lines = body.split("\n").slice(0, FOLD_LINES).join("\n");
  return (
    <div className="flex flex-col gap-1">
      <div className="relative max-h-40 overflow-hidden text-ui leading-relaxed text-ink-1 [&>*:first-child]:mt-0">
        <Markdown content={lines} />
        <span className="pointer-events-none absolute inset-x-0 bottom-0 h-8 bg-gradient-to-t from-background-base to-transparent" />
      </div>
      <button type="button" onClick={() => setOpen(true)} className="self-start text-2xs text-ink-3 hover:text-ink-1">
        展开全文
      </button>
    </div>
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
  const [draft, setDraft] = useState("");
  const [replyTo, setReplyTo] = useState<WorkItemComment | null>(null);
  const [posting, setPosting] = useState(false);
  const entries = useMemo(() => (thread ? activityTimeline(thread) : []), [thread]);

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
            <TimelineEntry key={entry.kind === "commit" ? `c:${entry.oid}` : `m:${entry.comment.id}`} entry={entry} onReply={setReplyTo} />
          ))}
        </div>
      )}
      {thread?.truncated ? <p className="text-2xs text-ink-3">讨论较多，仅显示最近部分；完整内容请在浏览器查看。</p> : null}
      <div className="sticky bottom-0 flex flex-col gap-2 bg-background-base/85 py-2 backdrop-blur">
        {replyTo ? (
          <div className="flex items-center gap-2 text-2xs text-ink-3">
            <CornerDownRight className="size-3" strokeWidth={1.75} />
            回复 {replyTo.author} 的评审串
            <button type="button" onClick={() => setReplyTo(null)} className="hover:text-ink-1">
              <X className="size-3" strokeWidth={2} />
            </button>
          </div>
        ) : null}
        <TextArea
          rows={3}
          value={draft}
          placeholder="写下评论，支持 Markdown…"
          aria-label="评论输入"
          onChange={(event) => setDraft(event.target.value)}
        />
        <div className="flex justify-end">
          <button
            type="button"
            disabled={!canPostComment(draft, posting)}
            onClick={() => void post()}
            className="inline-flex h-7 items-center gap-1.5 rounded-md bg-ink-1 px-3 text-xs font-medium text-background-base hover:bg-ink-1/70 disabled:opacity-40"
          >
            {posting ? <Loader className="size-3.5 animate-spin" /> : null}
            发送评论
          </button>
        </div>
      </div>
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
