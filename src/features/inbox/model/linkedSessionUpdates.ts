import type { InboxProvider, WorkItem, WorkItemKind } from "../../../lib/inbox";

/**
 * "This conversation is about that item, and the item moved since we last
 * looked", ported from monocode's `model/linkedSessionUpdates.ts`.
 *
 * monocode keeps `linkedWorkItem` on its session objects. Our sessions are pi
 * JSONL files, so the link lives in `inboxLinks` (item key → session file) and
 * this module only needs the summary that view builds: which file, which item,
 * and when the file last changed locally.
 */

export type LinkedWorkItem = {
  provider: InboxProvider;
  kind: WorkItemKind;
  repo: string;
  number: number;
  url: string;
};

/** One conversation linked to a work item, with its last local activity. */
export type LinkedSession = {
  /** The session file: our stable identity for a conversation. */
  id: string;
  cwd: string;
  /** Last local turn (the session file's modification time). */
  updatedAt: number;
  linkedWorkItem: LinkedWorkItem;
  /** Deleted sessions never light up. */
  archived?: boolean;
};

export type LinkedWorkItemTarget = {
  key: string;
  cwd: string;
  item: LinkedWorkItem;
};

export type LinkedSessionUpdate = {
  sessionId: string;
  item: WorkItem;
  /** The last local turn or acknowledged remote snapshot, whichever is newer. */
  since: number;
  updatedAt: number;
};

export function linkedWorkItemUpdateKey(item: Pick<LinkedWorkItem, "provider" | "repo" | "kind" | "number">): string {
  return `${item.provider}:${item.repo.trim().toLowerCase()}:${item.kind}:${item.number}`;
}

export function linkedSessionSnapshotKey(sessionId: string, item: Pick<LinkedWorkItem, "provider" | "repo" | "kind" | "number">): string {
  return JSON.stringify([sessionId, linkedWorkItemUpdateKey(item)]);
}

export function sameGitlabInstance(left: string, right: string): boolean {
  try {
    return new URL(left).host === new URL(right).host;
  } catch {
    return false;
  }
}

/** Every distinct item the sessions point at, to fetch once rather than per session. */
export function linkedWorkItemTargets(sessions: readonly LinkedSession[]): LinkedWorkItemTarget[] {
  const targets = new Map<string, LinkedWorkItemTarget>();
  for (const session of sessions) {
    if (session.archived) continue;
    const key = linkedWorkItemUpdateKey(session.linkedWorkItem);
    if (!targets.has(key)) targets.set(key, { key, item: session.linkedWorkItem, cwd: session.cwd });
  }
  return [...targets.values()];
}

/** Sessions whose item changed after the last local turn/read snapshot. */
export function linkedSessionUpdates(
  sessions: readonly LinkedSession[],
  workItems: ReadonlyMap<string, WorkItem>,
  seenAt: (sessionId: string, item: WorkItem) => number = () => 0,
): Map<string, LinkedSessionUpdate> {
  const updates = new Map<string, LinkedSessionUpdate>();
  for (const session of sessions) {
    if (session.archived) continue;
    const linked = session.linkedWorkItem;
    const item = workItems.get(linkedWorkItemUpdateKey(linked));
    if (!item || (linked.provider === "gitlab" && linked.url && !sameGitlabInstance(linked.url, item.url))) continue;
    const remoteUpdatedAt = Date.parse(item.updatedAt);
    const since = Math.max(session.updatedAt, seenAt(session.id, item));
    const latest = updates.get(session.id);
    if (Number.isFinite(remoteUpdatedAt) && remoteUpdatedAt > Math.max(since, latest?.updatedAt ?? 0)) {
      updates.set(session.id, { sessionId: session.id, item, since, updatedAt: remoteUpdatedAt });
    }
  }
  return updates;
}

export function linkedSessionUpdateIds(
  sessions: readonly LinkedSession[],
  workItems: ReadonlyMap<string, WorkItem>,
  seenAt?: (sessionId: string) => number,
): Set<string> {
  return new Set(linkedSessionUpdates(sessions, workItems, seenAt).keys());
}
