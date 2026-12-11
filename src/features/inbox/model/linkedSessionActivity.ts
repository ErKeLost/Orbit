import { useSyncExternalStore } from "react";
import { queryClient } from "../../../lib/rpc-core";
import { sessionPathKey } from "../../../lib/projects";
import { githubWorkItemThread, gitlabWorkItemThread, type WorkItem, type WorkItemKind } from "../../../lib/inbox";
import { useWorkspace } from "../../../lib/store";
import type { Session } from "../../../lib/protocol";
import { allInboxLinks } from "./inboxLinks";
import { consumeInboxSelfActivity } from "./inboxSelfActivity";
import {
  completeLinkedWorkItemUpdateCard,
  failLinkedWorkItemUpdateCard,
  pendingLinkedWorkItemUpdateCard,
  type LinkedWorkItemUpdateCard,
} from "./linkedWorkItemActivity";
import { linkedSessionSeenAt, markLinkedSessionUpdateSeen, subscribeLinkedSessionSeen } from "./linkedSessionSeen";
import {
  linkedSessionSnapshotKey,
  linkedSessionUpdates,
  linkedWorkItemUpdateKey,
  linkedWorkItemTargets,
  sameGitlabInstance,
  type LinkedSession,
  type LinkedSessionUpdate,
  type LinkedWorkItemTarget,
} from "./linkedSessionUpdates";

/**
 * The linked-session activity store: monocode's `useInboxActivity` plus the
 * `linkedWorkItemUpdateCard` it keeps on sessions, gathered in one place that
 * every session pane, the session list and the Inbox can read without drilling
 * props through the shell.
 *
 * Two feeds keep it current: `rebuildLinkedSessions` (links ↔ session lists)
 * and `applyLinkedWorkItems` (the poller and the Inbox's own list cache). The
 * update set is derived from those plus the acknowledged snapshots, so a card
 * that was dismissed stays dismissed until the item moves again.
 */

type LinkedActivityState = {
  sessions: readonly LinkedSession[];
  workItems: ReadonlyMap<string, WorkItem>;
  updates: ReadonlyMap<string, LinkedSessionUpdate>;
  cards: ReadonlyMap<string, LinkedWorkItemUpdateCard>;
};

const listeners = new Set<() => void>();
const fetches = new Map<string, string>();
let state: LinkedActivityState = { sessions: [], workItems: new Map(), updates: new Map(), cards: new Map() };

function derive(next: Omit<LinkedActivityState, "updates">): LinkedActivityState {
  const updates = linkedSessionUpdates(next.sessions, next.workItems, (id, item) => linkedSessionSeenAt(linkedSessionSnapshotKey(id, item)));
  const cards = new Map([...next.cards].filter(([id, card]) => {
    const update = updates.get(id);
    return update?.updatedAt === card.updatedAt && update.since === card.since && linkedWorkItemUpdateKey(update.item) === linkedWorkItemUpdateKey(card);
  }));
  return { ...next, updates, cards };
}

function set(next: LinkedActivityState) {
  state = next;
  for (const listener of listeners) listener();
}

export function getLinkedSessionActivity(): LinkedActivityState {
  return state;
}

function subscribeLinkedSessionActivity(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useLinkedSessionActivity(): LinkedActivityState {
  return useSyncExternalStore(subscribeLinkedSessionActivity, getLinkedSessionActivity, getLinkedSessionActivity);
}

/* ------------------------------------------------------------- sessions */

/**
 * Every linked session we can vouch for: linked in `inboxLinks`, present in a
 * project's session list (or live), with a parseable last-modified time. A
 * session no listing knows about is skipped — it was deleted, or pi has not
 * filed it yet.
 */
export function rebuildLinkedSessions(sessions?: readonly (readonly Session[])[]): LinkedSession[] {
  const listed = new Map<string, { cwd: string; modified?: string }>();
  const lists = sessions ?? queryClient.getQueriesData<Session[]>({ queryKey: ["pi", "sessions"] }).map(([, rows]) => rows ?? []);
  for (const rows of lists) {
    for (const session of rows) listed.set(sessionPathKey(session.path), { cwd: session.cwd, modified: session.modified });
  }
  for (const live of useWorkspace.getState().liveSessions) {
    const key = sessionPathKey(live.path);
    if (!listed.has(key)) listed.set(key, { cwd: live.cwd, modified: live.modified });
  }
  const seen = new Set<string>();
  const next: LinkedSession[] = [];
  for (const link of [...allInboxLinks()].sort((a, b) => b.createdAt - a.createdAt)) {
    if (link.purpose === "ask" || (link.kind !== "pr" && link.kind !== "issue")) continue;
    const provider = link.provider ?? (link.itemKey.startsWith("gitlab:") ? "gitlab" : "github");
    const sessionId = sessionPathKey(link.sessionFile);
    const meta = listed.get(sessionId);
    const updatedAt = Date.parse(meta?.modified ?? "");
    if (!meta || !Number.isFinite(updatedAt)) continue;
    const linkKey = JSON.stringify([sessionId, provider, link.repo.toLowerCase(), link.kind, link.number]);
    if (seen.has(linkKey)) continue;
    seen.add(linkKey);
    next.push({
      id: sessionId,
      cwd: meta.cwd,
      updatedAt,
      linkedWorkItem: { provider, kind: link.kind as WorkItemKind, repo: link.repo, number: link.number, url: link.url ?? "" },
    });
  }
  set(derive({ ...state, sessions: next }));
  return next;
}

/* ----------------------------------------------------------- work items */

export function linkedTargets(): LinkedWorkItemTarget[] {
  return linkedWorkItemTargets(state.sessions);
}

/** Merge newer snapshots and acknowledge revisions created by the user's own Inbox actions. */
export function applyLinkedWorkItems(items: readonly WorkItem[]): void {
  const workItems = new Map(state.workItems);
  let changed = false;
  for (const item of items) {
    const updatedAt = Date.parse(item.updatedAt);
    if (!Number.isFinite(updatedAt)) continue;
    const key = linkedWorkItemUpdateKey(item);
    const sessions = state.sessions.filter(({ linkedWorkItem }) =>
      linkedWorkItemUpdateKey(linkedWorkItem) === key &&
      (linkedWorkItem.provider !== "gitlab" || !linkedWorkItem.url || sameGitlabInstance(linkedWorkItem.url, item.url)),
    );
    if (!sessions.length) continue;
    const previous = workItems.get(key);
    if (previous && Date.parse(previous.updatedAt) >= updatedAt) continue;
    const paths = new Set(sessions.map((session) => session.cwd));
    let ownChange = false;
    for (const projectPath of paths) {
      if (consumeInboxSelfActivity({ ...item, projectPath })) ownChange = true;
    }
    if (ownChange) {
      for (const session of sessions) markLinkedSessionUpdateSeen(linkedSessionSnapshotKey(session.id, item), updatedAt);
    }
    workItems.set(key, item);
    changed = true;
  }
  if (changed) set(derive({ ...state, workItems }));
}

/** The Inbox's own list results: monocode reuses them rather than fetching each linked item again. */
export function applyInboxListCache(): void {
  const items = queryClient
    .getQueriesData<unknown>({ queryKey: ["inbox", "list"] })
    .flatMap(([, data]) => {
      // Infinite queries keep pages; plain queries keep rows.
      const pages = (data as { pages?: unknown[] } | undefined)?.pages;
      const rows = pages ? pages.flat() : Array.isArray(data) ? data : [];
      return rows.filter((row): row is WorkItem => Boolean(row) && typeof row === "object" && "updatedAt" in (row as object));
    });
  applyLinkedWorkItems(items);
}

/* --------------------------------------------------------------- cards */

/**
 * Load the "what changed" card for a session the user just opened. A stale or
 * errored card for the same update is replaced while the fresh details load,
 * and a result for an update that was acknowledged meanwhile is dropped.
 */
export function revealLinkedSessionUpdate(rawSessionId: string, update?: LinkedSessionUpdate) {
  const sessionId = sessionPathKey(rawSessionId);
  const resolvedUpdate = update ?? state.updates.get(sessionId);
  if (!resolvedUpdate) return;
  const existing = state.cards.get(sessionId);
  const itemKey = linkedWorkItemUpdateKey(resolvedUpdate.item);
  const revision = JSON.stringify([itemKey, resolvedUpdate.updatedAt, resolvedUpdate.since]);
  if (existing && linkedWorkItemUpdateKey(existing) === itemKey && existing.updatedAt === resolvedUpdate.updatedAt && existing.since === resolvedUpdate.since && existing.status !== "error") return;
  if (fetches.get(sessionId) === revision) return;
  const pending = pendingLinkedWorkItemUpdateCard(resolvedUpdate);
  fetches.set(sessionId, revision);
  const cards = new Map(state.cards);
  if (!(existing?.updatedAt === resolvedUpdate.updatedAt && existing.status === "ready")) cards.delete(sessionId);
  set({ ...state, cards });
  const cwd = state.sessions.find((session) => session.id === sessionId)?.cwd ?? useWorkspace.getState().cwd;
  const thread =
    resolvedUpdate.item.provider === "github"
      ? githubWorkItemThread(cwd, resolvedUpdate.item.repo, resolvedUpdate.item.kind, resolvedUpdate.item.number, { force: true })
      : gitlabWorkItemThread(resolvedUpdate.item.repo, resolvedUpdate.item.kind, resolvedUpdate.item.number, { force: true, includeCommits: true });
  const publish = (card: LinkedWorkItemUpdateCard) => {
    if (fetches.get(sessionId) !== revision) return;
    fetches.delete(sessionId);
    const current = state.updates.get(sessionId);
    if (!current || current.updatedAt !== pending.updatedAt || current.since !== pending.since || linkedWorkItemUpdateKey(current.item) !== itemKey) return;
    set({ ...state, cards: new Map(state.cards).set(sessionId, card) });
  };
  void thread
    .then((result) => publish(completeLinkedWorkItemUpdateCard(pending, result)))
    .catch(() => publish(failLinkedWorkItemUpdateCard(pending)));
}

/** Acknowledge the shown snapshot: the next baseline, and the card goes away. */
export function acknowledgeLinkedSessionUpdate(rawSessionId: string, updatedAt?: number) {
  const sessionId = sessionPathKey(rawSessionId);
  const resolvedUpdatedAt = updatedAt ?? state.cards.get(sessionId)?.updatedAt ?? state.updates.get(sessionId)?.updatedAt;
  const item = state.cards.get(sessionId) ?? state.updates.get(sessionId)?.item;
  if (item && resolvedUpdatedAt != null) markLinkedSessionUpdateSeen(linkedSessionSnapshotKey(sessionId, item), resolvedUpdatedAt);
  dismissLinkedSessionUpdate(sessionId);
}

function dismissLinkedSessionUpdate(rawSessionId: string) {
  const sessionId = sessionPathKey(rawSessionId);
  if (!state.cards.has(sessionId)) return;
  const cards = new Map(state.cards);
  cards.delete(sessionId);
  set({ ...state, cards });
}

/**
 * A continued conversation has seen its notice: monocode's
 * `dismissNoticesForContinuedSession`. Called on `orbit-turn-settled`.
 */
export function noteSessionContinued(rawSessionId: string) {
  const sessionId = sessionPathKey(rawSessionId);
  const snapshot = state.cards.get(sessionId);
  if (snapshot) acknowledgeLinkedSessionUpdate(sessionId, snapshot.updatedAt);
}

/* ------------------------------------------------------------- wiring */

let wired = false;
/** Keep the derived update set in step with acknowledgements made anywhere. */
export function wireLinkedSessionActivity() {
  if (wired) return () => undefined;
  wired = true;
  const stopSeen = subscribeLinkedSessionSeen(() => set(derive(state)));
  return () => {
    stopSeen();
    wired = false;
  };
}
