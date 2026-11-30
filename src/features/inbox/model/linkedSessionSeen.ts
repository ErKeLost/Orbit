/**
 * Which remote snapshot of a linked item a session has already acknowledged,
 * ported from monocode's `model/linkedSessionSeen.ts`.
 *
 * Acknowledging (opening the notice, continuing the conversation) remembers the
 * exact `updatedAt` that was shown, so the next activity baseline is that
 * snapshot rather than the session's last turn — a card dismissed today must not
 * come back on the next poll for the same update.
 */

const KEY = "orbit.linkedSessionSeen";
const MAX_ENTRIES = 500;

type SeenMap = Record<string, number>;
type Listener = () => void;

const listeners = new Set<Listener>();
const unsaved = new Map<string, number>();

function notify() {
  for (const listener of listeners) listener();
}

function onStorage(event: StorageEvent) {
  if (event.key === KEY || event.key === null) notify();
}

function loadSeenMap(): SeenMap {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const entries = Object.entries(parsed).filter(
      (entry): entry is [string, number] => Boolean(entry[0]) && typeof entry[1] === "number" && Number.isFinite(entry[1]),
    );
    return Object.fromEntries(entries);
  } catch {
    return {};
  }
}

function saveSeenMap(items: SeenMap) {
  try {
    localStorage.setItem(KEY, JSON.stringify(items));
    unsaved.clear();
  } catch {
    for (const [id, timestamp] of Object.entries(items)) unsaved.set(id, timestamp);
  }
  notify();
}

export function linkedSessionSeenAt(sessionId: string): number {
  return Math.max(loadSeenMap()[sessionId] ?? 0, unsaved.get(sessionId) ?? 0);
}

/** Remember the exact remote snapshot acknowledged for this session. */
export function markLinkedSessionUpdateSeen(sessionId: string, remoteUpdatedAt: number) {
  if (!sessionId || !Number.isFinite(remoteUpdatedAt)) return;
  const current = loadSeenMap();
  for (const [id, timestamp] of unsaved) current[id] = Math.max(current[id] ?? 0, timestamp);
  if ((current[sessionId] ?? 0) >= remoteUpdatedAt) return;
  const next = { ...current, [sessionId]: remoteUpdatedAt };
  const trimmed = Object.fromEntries(
    Object.entries(next)
      .sort((left, right) => right[1] - left[1])
      .slice(0, MAX_ENTRIES),
  );
  saveSeenMap(trimmed);
}

export function subscribeLinkedSessionSeen(listener: Listener): () => void {
  if (!listeners.size && typeof window !== "undefined") window.addEventListener("storage", onStorage);
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (!listeners.size && typeof window !== "undefined") window.removeEventListener("storage", onStorage);
  };
}
