/**
 * Mutations made from this app, ported from monocode's
 * `model/inboxSelfActivity.ts`.
 *
 * Posting a comment or merging from the Inbox bumps the item's `updatedAt`,
 * which the linked-session watcher would otherwise announce back to its author
 * as "new activity" on the very conversation that made the change. A successful
 * mutation records its target; the watcher consumes that record for the next
 * revision it sees and treats it as already acknowledged.
 */

export type InboxSelfActivityTarget = {
  provider: "github" | "gitlab";
  kind?: "issue" | "pr";
  repo?: string;
  number?: number;
  projectPath?: string;
};

type PendingActivity = InboxSelfActivityTarget & { recordedAt: number };
type Listener = () => void;

const pending: PendingActivity[] = [];
const listeners = new Set<Listener>();
const MAX_PENDING_AGE_MS = 10 * 60_000;

function normalized(value: string | undefined): string {
  return value?.trim().toLowerCase() ?? "";
}

function prune(now: number) {
  const oldest = now - MAX_PENDING_AGE_MS;
  for (let index = pending.length - 1; index >= 0; index -= 1) {
    if (pending[index]!.recordedAt < oldest) pending.splice(index, 1);
  }
}

function matches(activity: PendingActivity, item: InboxSelfActivityTarget & { updatedAt?: string }) {
  if (item.updatedAt && Date.parse(item.updatedAt) < activity.recordedAt - 2_000) return false;
  if (activity.provider !== item.provider) return false;
  if (activity.kind && activity.kind !== item.kind) return false;
  if (activity.number != null && activity.number !== item.number) return false;
  if (activity.repo && normalized(activity.repo) !== normalized(item.repo)) return false;
  if (activity.projectPath && activity.projectPath.replace(/\/+$/, "") !== item.projectPath?.replace(/\/+$/, "")) return false;
  return Boolean(activity.repo || activity.number != null || activity.kind);
}

/** Remember a successful mutation so its resulting remote revision is not announced back to its author. */
export function recordInboxSelfActivity(target: InboxSelfActivityTarget, now = Date.now()) {
  prune(now);
  pending.push({ ...target, recordedAt: now });
  for (const listener of listeners) listener();
}

/** Consume all coalesced mutations for this revision. A later revision can notify normally. */
export function consumeInboxSelfActivity(item: InboxSelfActivityTarget & { updatedAt?: string }, now = Date.now()): boolean {
  prune(now);
  let consumed = false;
  for (let index = pending.length - 1; index >= 0; index -= 1) {
    if (!matches(pending[index]!, item)) continue;
    pending.splice(index, 1);
    consumed = true;
  }
  return consumed;
}

export function subscribeInboxSelfActivity(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function clearPendingInboxSelfActivity() {
  pending.splice(0, pending.length);
}
