import { useEffect, useState } from "react";

/**
 * Which conversations belong to which inbox item.
 *
 * Ported from monocode's `sessionWorkItem` / `relatedSessionsForInboxItem`, with
 * one difference forced by our shell: pi owns the session JSONL and we do not
 * write our own fields into it, so the link lives in its own store
 * (`localStorage`, per machine) keyed by the item's inbox key.
 *
 * Three surfaces create links: the Ask pane, "Send to agent", and CI repair.
 * Every one of them is a real session the user can reopen from the item.
 */

const KEY = "orbit.inboxLinks";

export type InboxLinkPurpose = "ask" | "review" | "agent" | "repair" | "development";

export type InboxLink = {
  itemKey: string;
  repo: string;
  kind: string;
  number: number;
  sessionFile: string;
  /** The linked session can live in a task worktree rather than the selected Inbox project. */
  cwd?: string;
  /** Title at link time; the session may be renamed afterwards. */
  title: string;
  purpose: InboxLinkPurpose;
  /** The provider and item URL, when the linking surface knew them. */
  provider?: "github" | "gitlab";
  url?: string;
  createdAt: number;
};

type Listener = () => void;

const listeners = new Set<Listener>();
let cache: InboxLink[] | null = null;

function notify() {
  cache = null;
  for (const listener of listeners) listener();
}

/** Another window (or a test) replaced the store: drop the parsed copy. */
export function resetInboxLinksCache() {
  cache = null;
}

if (typeof window !== "undefined") {
  window.addEventListener("storage", (event) => {
    if (event.key === KEY || event.key === null) {
      cache = null;
      for (const listener of listeners) listener();
    }
  });
}

function validLink(value: unknown): value is InboxLink {
  if (!value || typeof value !== "object") return false;
  const link = value as Partial<InboxLink>;
  return (
    typeof link.itemKey === "string" &&
    link.itemKey.length > 0 &&
    typeof link.sessionFile === "string" &&
    link.sessionFile.length > 0 &&
    typeof link.repo === "string" &&
    typeof link.number === "number" &&
    (link.purpose === "ask" || link.purpose === "review" || link.purpose === "agent" || link.purpose === "repair" || link.purpose === "development")
  );
}

function load(): InboxLink[] {
  if (cache) return cache;
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return (cache = []);
    const parsed: unknown = JSON.parse(raw);
    cache = Array.isArray(parsed) ? parsed.filter(validLink) : [];
  } catch {
    cache = [];
  }
  return cache;
}

function save(links: InboxLink[]) {
  try {
    localStorage.setItem(KEY, JSON.stringify(links));
  } catch {
    // A full quota must not break the conversation that just started.
  }
  notify();
}

/** Attach a session to an item. Re-linking the same session is a no-op. */
export function linkInboxSession(link: Omit<InboxLink, "createdAt"> & { createdAt?: number }) {
  const links = load();
  if (links.some((entry) => entry.itemKey === link.itemKey && entry.sessionFile === link.sessionFile && entry.purpose === link.purpose)) return;
  save([
    ...links,
    {
      ...link,
      createdAt: link.createdAt ?? Date.now(),
    },
  ]);
}

export function unlinkInboxSession(itemKey: string, sessionFile: string) {
  const links = load();
  const next = links.filter((entry) => !(entry.itemKey === itemKey && entry.sessionFile === sessionFile));
  if (next.length !== links.length) save(next);
}

/** Every link, for surfaces that watch all linked conversations. */
export function allInboxLinks(): InboxLink[] {
  return [...load()];
}

export function inboxLinksFor(itemKey: string): InboxLink[] {
  return load()
    .filter((entry) => entry.itemKey === itemKey)
    .sort((left, right) => right.createdAt - left.createdAt);
}

export function inboxLinksForSession(sessionFile: string): InboxLink[] {
  return load().filter((entry) => entry.sessionFile === sessionFile);
}

/** Item key → number of linked sessions, for list cards. */
export function inboxLinkCounts(): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const entry of load()) counts[entry.itemKey] = (counts[entry.itemKey] ?? 0) + 1;
  return counts;
}

/** The newest session for one purpose, e.g. the Ask conversation to reopen. */
export function latestInboxLink(itemKey: string, purpose: InboxLinkPurpose): InboxLink | null {
  return inboxLinksFor(itemKey).find((entry) => entry.purpose === purpose) ?? null;
}

export function subscribeInboxLinks(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useInboxLinks(itemKey: string): InboxLink[] {
  const [tick, setTick] = useState(0);
  useEffect(() => subscribeInboxLinks(() => setTick((value) => value + 1)), []);
  void tick;
  return inboxLinksFor(itemKey);
}

export function useInboxLinkCounts(): Record<string, number> {
  const [tick, setTick] = useState(0);
  useEffect(() => subscribeInboxLinks(() => setTick((value) => value + 1)), []);
  void tick;
  return inboxLinkCounts();
}
