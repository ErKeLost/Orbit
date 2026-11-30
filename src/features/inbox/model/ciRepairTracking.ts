import { normalizePathKey } from "../../../lib/inbox";
import type { CiRepairRequest } from "./ciRepair";

/**
 * The CI repair ledger, ported from monocode's `model/ciRepairTracking.ts`.
 *
 * A repair is "one conversation was asked to fix these checks on this commit".
 * The Checks tab reads this ledger to show, per check, whether a repair is
 * running, waiting for a newer CI result, or has been verified by one — and to
 * open the conversation that did the work.
 *
 * Records are per-entry `localStorage` keys so one damaged record never hides
 * the others, bounded at 200, and shared across windows through `storage`
 * events. A record still `running` when the app starts again is marked
 * `interrupted`: this window can no longer observe that conversation settle.
 */

export type CiRepairOutcome = "completed" | "failed" | "cancelled";

export type TrackedCiRepair = CiRepairRequest["target"] & {
  id: string;
  cwd: string;
  /** The pi connection the repair was submitted on. */
  sessionId: string;
  /** Its session file, recorded once pi has written the first turn. */
  sessionFile?: string;
  startedAt: number;
  sequence?: number;
  phase: "running" | CiRepairOutcome | "interrupted";
};

const KEY = "orbit.ciRepairs.v1";
const ENTRY_PREFIX = `${KEY}.`;
const MAX_RECORDS = 200;
const listeners = new Set<() => void>();
let repairs: readonly TrackedCiRepair[] | undefined;
const interrupted = new Set<string>();
const pendingWrites = new Map<string, TrackedCiRepair | null>();

const PHASES: readonly string[] = ["running", "completed", "failed", "cancelled", "interrupted"];

function sameProjectPath(left: string, right: string): boolean {
  return normalizePathKey(left) === normalizePathKey(right);
}

function newestFirst(a: TrackedCiRepair, b: TrackedCiRepair): number {
  return b.startedAt - a.startedAt || (b.sequence ?? 0) - (a.sequence ?? 0);
}

function isRepair(value: unknown): value is TrackedCiRepair {
  if (!value || typeof value !== "object") return false;
  const item = value as Record<string, unknown>;
  if (![item.id, item.cwd, item.sessionId, item.repo, item.headOid].every((s) => typeof s === "string" && s.length > 0)) return false;
  if (!(typeof item.number === "number" && Number.isSafeInteger(item.number) && item.number > 0)) return false;
  if (!Number.isFinite(item.startedAt)) return false;
  if (
    item.sequence !== undefined &&
    !(typeof item.sequence === "number" && Number.isSafeInteger(item.sequence) && item.sequence >= 0)
  )
    return false;
  if (!(typeof item.phase === "string" && PHASES.includes(item.phase))) return false;
  if (!(Array.isArray(item.checks) && item.checks.length > 0)) return false;
  if (item.sessionFile !== undefined && !(typeof item.sessionFile === "string" && item.sessionFile.length > 0)) return false;
  return item.checks.every((check: unknown) => {
    if (!check || typeof check !== "object") return false;
    const c = check as Record<string, unknown>;
    return typeof c.name === "string" && typeof c.workflow === "string" && (c.url === null || typeof c.url === "string");
  });
}

function loadStored(): TrackedCiRepair[] {
  try {
    const value: unknown[] = [];
    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index);
      if (!key?.startsWith(ENTRY_PREFIX)) continue;
      try {
        value.push(JSON.parse(localStorage.getItem(key) ?? "null"));
      } catch {
        // One damaged record must not hide other repairs.
      }
    }
    return value.filter(isRepair).sort(newestFirst);
  } catch {
    return [];
  }
}

function load(): TrackedCiRepair[] {
  const items = new Map(loadStored().map((item) => [item.id, item]));
  for (const [id, repair] of pendingWrites) {
    if (repair) items.set(id, repair);
    else items.delete(id);
  }
  return [...items.values()].sort(newestFirst);
}

function withInterrupted(items: readonly TrackedCiRepair[]): TrackedCiRepair[] {
  return items
    .slice(0, MAX_RECORDS)
    .map((item) => (item.phase === "running" && interrupted.has(item.id) ? { ...item, phase: "interrupted" } : item));
}

function save(repair: TrackedCiRepair, remove = false) {
  const previous = getCiRepairs();
  try {
    const key = `${ENTRY_PREFIX}${repair.id}`;
    if (remove) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(repair));
    pendingWrites.delete(repair.id);
  } catch {
    // Keep tracking in memory if storage is full or unavailable.
    pendingWrites.set(repair.id, remove ? null : repair);
  }
  const combined = new Map([repair, ...previous, ...load()].map((item) => [item.id, item]));
  if (remove) combined.delete(repair.id);
  else combined.set(repair.id, repair);
  const ordered = [...combined.values()].sort(newestFirst);
  for (const item of ordered.slice(MAX_RECORDS)) {
    pendingWrites.delete(item.id);
    try {
      localStorage.removeItem(`${ENTRY_PREFIX}${item.id}`);
    } catch {
      // The visible history stays bounded when storage is unavailable.
    }
  }
  repairs = withInterrupted(ordered);
  for (const listener of listeners) listener();
}

export function getCiRepairs(): readonly TrackedCiRepair[] {
  if (!repairs) {
    for (const item of load()) {
      if (item.phase === "running") interrupted.add(item.id);
    }
    repairs = withInterrupted(load());
  }
  return repairs;
}

export function subscribeCiRepairs(listener: () => void): () => void {
  if (listeners.size === 0 && typeof window !== "undefined") window.addEventListener("storage", onStorage);
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && typeof window !== "undefined") window.removeEventListener("storage", onStorage);
  };
}

function onStorage(event: StorageEvent) {
  if (event.key !== null && event.key !== KEY && !event.key.startsWith(ENTRY_PREFIX)) return;
  if (event.key?.startsWith(ENTRY_PREFIX)) interrupted.delete(event.key.slice(ENTRY_PREFIX.length));
  repairs = withInterrupted(load());
  for (const listener of listeners) listener();
}

/**
 * Record a repair and keep it until its own agent turn settles.
 *
 * `submit` starts the conversation and returns whether it accepted the work;
 * it hands back a `settle` the caller invokes with the turn's outcome. A
 * rejected or thrown submission removes the record again.
 */
export function trackCiRepair(
  cwd: string,
  request: CiRepairRequest,
  sessionId: string,
  submit: (settle: (outcome: CiRepairOutcome) => void) => boolean | Promise<boolean>,
): string {
  const repair: TrackedCiRepair = {
    ...request.target,
    id: crypto.randomUUID(),
    cwd,
    sessionId,
    startedAt: Date.now(),
    sequence: Math.max(0, ...getCiRepairs().map((item) => item.sequence ?? 0), ...load().map((item) => item.sequence ?? 0)) + 1,
    phase: "running",
  };
  save(repair);
  const settle = (phase: CiRepairOutcome) => {
    const current = getCiRepairs().find((item) => item.id === repair.id) ?? repair;
    save({ ...current, phase });
  };
  const discard = () => save(repair, true);
  try {
    const result = submit(settle);
    if (result && typeof result === "object" && typeof result.then === "function") {
      result.then(
        (accepted) => {
          if (!accepted) discard();
        },
        () => discard(),
      );
    } else if (!result) {
      throw new Error("Could not start this fix. Choose another chat and try again.");
    }
  } catch (error) {
    discard();
    throw error;
  }
  return repair.id;
}

/** Remember the session file of a repair once pi has written its first turn. */
export function setCiRepairSessionFile(id: string, sessionFile: string) {
  const current = getCiRepairs().find((item) => item.id === id);
  if (!current || !sessionFile || current.sessionFile === sessionFile) return;
  save({ ...current, sessionFile });
}

export function rebaseCiRepairs(from: string, to: string): void {
  for (const repair of load()) {
    if (sameProjectPath(repair.cwd, from)) save({ ...repair, cwd: to });
  }
}

/** Forget a record, e.g. once its conversation was deleted. */
export function removeCiRepair(id: string): void {
  const current = getCiRepairs().find((item) => item.id === id);
  if (current) save(current, true);
}
