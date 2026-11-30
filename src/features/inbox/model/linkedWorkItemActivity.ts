import type { InboxProvider, WorkItemComment, WorkItemThread } from "../../../lib/inbox";
import type { LinkedSessionUpdate } from "./linkedSessionUpdates";

/**
 * The one-shot "what changed on the item since this conversation last ran"
 * card, ported from monocode's `model/linkedWorkItemActivity.ts`.
 *
 * The update only knows the item's `updatedAt`. The card fetches the thread,
 * keeps the comments, reviews and commits newer than the baseline, and turns
 * them into a summary plus an explicit agent action ("address the new feedback",
 * "review the new commit") whose text can go straight into the composer.
 */

export type LinkedWorkItemActivityKind = "comment" | "review" | "review_comment" | "commit";

export type LinkedWorkItemActivityEntry = {
  id: string;
  kind: LinkedWorkItemActivityKind;
  author: string;
  text: string;
  createdAt: string;
  url: string;
};

export type LinkedWorkItemActivityCounts = {
  comments: number;
  reviews: number;
  commits: number;
};

export type LinkedWorkItemTerminalState = "issue_closed" | "pr_merged" | "pr_closed";

/** In-memory, one-shot context shown when an updated linked session is opened. */
export type LinkedWorkItemUpdateCard = {
  provider: InboxProvider;
  kind: "issue" | "pr";
  repo: string;
  number: number;
  title: string;
  url: string;
  state: string;
  since: number;
  updatedAt: number;
  status: "loading" | "ready" | "error";
  counts: LinkedWorkItemActivityCounts;
  entries: LinkedWorkItemActivityEntry[];
  truncated: boolean;
};

const EMPTY_COUNTS: LinkedWorkItemActivityCounts = { comments: 0, reviews: 0, commits: 0 };

export function reviewStateLabel(state: string): string {
  switch (state.trim().toUpperCase()) {
    case "APPROVED":
      return "Approved";
    case "CHANGES_REQUESTED":
      return "Requested changes";
    case "DISMISSED":
      return "Dismissed";
    case "COMMENTED":
      return "Commented";
    default:
      return "";
  }
}

export function pendingLinkedWorkItemUpdateCard(update: LinkedSessionUpdate): LinkedWorkItemUpdateCard {
  return {
    provider: update.item.provider,
    kind: update.item.kind,
    repo: update.item.repo,
    number: update.item.number,
    title: update.item.title,
    url: update.item.url,
    state: update.item.state,
    since: update.since,
    updatedAt: update.updatedAt,
    status: "loading",
    counts: EMPTY_COUNTS,
    entries: [],
    truncated: false,
  };
}

function oneLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function concise(value: string, max = 140): string {
  const text = oneLine(value);
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function after(timestamp: string, since: number): boolean {
  const value = Date.parse(timestamp);
  return Number.isFinite(value) && value > since;
}

function flattenComments(comments: readonly WorkItemComment[]): WorkItemComment[] {
  return comments.flatMap((comment) => [comment, ...flattenComments(comment.replies ?? [])]);
}

export function completeLinkedWorkItemUpdateCard(card: LinkedWorkItemUpdateCard, thread: WorkItemThread): LinkedWorkItemUpdateCard {
  const comments = flattenComments(thread.comments ?? []).filter((comment) => after(comment.createdAt, card.since));
  const commits = (thread.commits ?? []).filter((commit) => after(commit.committedDate, card.since));
  const entries: LinkedWorkItemActivityEntry[] = [
    ...comments.map((comment) => ({
      id: comment.id,
      kind: (comment.kind === "review" ? "review" : comment.kind === "review_comment" ? "review_comment" : "comment") as LinkedWorkItemActivityKind,
      author: comment.author,
      text:
        comment.kind === "review"
          ? concise([reviewStateLabel(comment.state), comment.body].filter(Boolean).join(": "))
          : concise(comment.body),
      createdAt: comment.createdAt,
      url: comment.url,
    })),
    ...commits.map((commit) => ({
      id: commit.oid,
      kind: "commit" as const,
      author: commit.author,
      text: concise(commit.messageHeadline),
      createdAt: commit.committedDate,
      url: commit.url,
    })),
  ].sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt));

  return {
    ...card,
    status: "ready",
    counts: {
      comments: comments.filter((comment) => comment.kind !== "review").length,
      reviews: comments.filter((comment) => comment.kind === "review").length,
      commits: commits.length,
    },
    entries,
    truncated: thread.truncated,
  };
}

export function failLinkedWorkItemUpdateCard(card: LinkedWorkItemUpdateCard): LinkedWorkItemUpdateCard {
  return { ...card, status: "error" };
}

/** A linked work item state that usually means the session can be cleaned up. */
export function linkedWorkItemTerminalState(card: Pick<LinkedWorkItemUpdateCard, "kind" | "state">): LinkedWorkItemTerminalState | undefined {
  const state = card.state.trim().toLowerCase();
  if (card.kind === "issue") return state === "closed" ? "issue_closed" : undefined;
  if (state === "merged") return "pr_merged";
  return state === "closed" ? "pr_closed" : undefined;
}

function countLabel(count: number, singular: string): string {
  return `${count} ${singular}${count === 1 ? "" : "s"}`;
}

export function linkedWorkItemUpdateSummary(card: LinkedWorkItemUpdateCard): string {
  const parts = [
    card.counts.commits ? countLabel(card.counts.commits, "new commit") : "",
    card.counts.reviews ? countLabel(card.counts.reviews, "new review") : "",
    card.counts.comments ? countLabel(card.counts.comments, "new comment") : "",
  ].filter(Boolean);
  if (parts.length > 0) return parts.join(" · ");
  if (card.status === "loading") return "Loading change details…";
  if (card.status === "error") return "Updated remotely · details unavailable";
  return "Metadata or status changed";
}

export function linkedWorkItemActivityPrompt(card: LinkedWorkItemUpdateCard): string {
  const kind = card.kind === "pr" ? "pull request" : "issue";
  const latest = card.entries[0];
  const instruction =
    latest?.kind === "commit"
      ? "Review the new commit and continue the work where needed."
      : latest
        ? "Address the new feedback and continue the work where needed."
        : "Review the latest update and continue the work where needed.";
  const details = card.entries.slice(0, 12).map((entry) => {
    const actor = entry.author ? ` by @${entry.author}` : "";
    const type = entry.kind === "review_comment" ? "review comment" : entry.kind;
    return `- ${type}${actor}: ${entry.text || "No message"}`;
  });
  if (details.length === 0) details.push(`- ${linkedWorkItemUpdateSummary(card)}; current state: ${card.state}`);
  return [
    instruction,
    "",
    `The linked ${card.provider === "gitlab" ? "GitLab" : "GitHub"} ${kind} has new activity:`,
    "",
    `#${card.number} ${card.title}`,
    card.url,
    "",
    ...details,
  ].join("\n");
}
