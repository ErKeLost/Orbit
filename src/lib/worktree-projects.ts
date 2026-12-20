import { create } from "zustand";

export type WorktreeProject = { cwd: string; project: string };

// A checkout owns the process and files. Its recorded project owns the entry
// in the project rail, tab strip and session listing.
export const useWorktreeProjects = create<ReadonlyMap<string, string>>(() => new Map());

function normalizeStoredPath(raw: string): string {
  const plain = raw.replace(/^\\\\\?\\UNC\\/i, "\\\\").replace(/^\\\\\?\\/, "");
  const isWin = /^(?:[a-z]:[\\/]|\\\\)/i.test(plain);
  const slashed = isWin ? plain.replaceAll("\\", "/") : plain;
  const collapsed = slashed.startsWith("//")
    ? `//${slashed.slice(2).replace(/\/+/g, "/")}`
    : slashed.replace(/\/+/g, "/");
  const trimmed = collapsed.replace(/\/+$/, "") || "/";
  return isWin && /^[a-z]:/.test(trimmed)
    ? `${trimmed[0].toUpperCase()}${trimmed.slice(1)}`
    : trimmed;
}

function pathKey(cwd: string): string {
  const normalized = normalizeStoredPath(cwd);
  return /^(?:[a-z]:\/|\/\/)/i.test(normalized) ? normalized.toLowerCase() : normalized;
}

/** Retired Shadow Git V2/V3 checkout paths (`.../shadow-git/[v2|v3/]worktrees/...`). */
export function isLegacyShadowWorktreePath(path: string): boolean {
  if (!path) return false;
  const segments = path.split(/[\\/]+/).filter(Boolean).map(segment => segment.toLowerCase());
  for (let index = 0; index < segments.length; index++) {
    if (segments[index] !== "shadow-git") continue;
    const next = segments[index + 1];
    if (next === "worktrees") return true;
    if ((next === "v2" || next === "v3") && segments[index + 2] === "worktrees") return true;
  }
  return false;
}

export function rememberWorktreeProjects(records: readonly WorktreeProject[]) {
  const current = useWorktreeProjects.getState();
  const updates: Array<[string, string]> = [];
  for (const record of records) {
    if (!record.cwd || !record.project || isLegacyShadowWorktreePath(record.project)) continue;
    const key = pathKey(record.cwd);
    const canonicalProject = normalizeStoredPath(record.project);
    if (current.get(key) !== canonicalProject) {
      updates.push([key, canonicalProject]);
    }
  }
  if (updates.length) {
    const next = new Map(current);
    for (const [key, project] of updates) next.set(key, project);
    useWorktreeProjects.setState(next, true);
  }
}

export function owningProject(cwd: string, owners = useWorktreeProjects.getState()) {
  if (!cwd) return cwd;
  return owners.get(pathKey(cwd)) ?? cwd;
}

export function isManagedWorktree(cwd: string, owners = useWorktreeProjects.getState()) {
  if (!cwd) return false;
  return owners.has(pathKey(cwd));
}
