import { create } from "zustand";

export type WorktreeProject = { cwd: string; project: string };

// A checkout owns the process and files. Its recorded project owns the entry
// in the project rail, tab strip and session listing.
export const useWorktreeProjects = create<ReadonlyMap<string, string>>(() => new Map());

function pathKey(cwd: string) {
  // Rust may report an extended-length Windows path for a live worker.
  const plain = cwd.replace(/^\\\\\?\\UNC\\/i, "\\\\").replace(/^\\\\\?\\/, "");
  const path = /^(?:[a-z]:[\\/]|\\\\)/i.test(plain) ? plain.replaceAll("\\", "/").toLowerCase() : cwd;
  return path.replace(/\/+$/, "") || "/";
}

export function rememberWorktreeProjects(records: readonly WorktreeProject[]) {
  const current = useWorktreeProjects.getState();
  const changed = records.filter(record => record.cwd && record.project && current.get(pathKey(record.cwd)) !== record.project);
  if (changed.length) {
    const next = new Map(current);
    for (const record of changed) next.set(pathKey(record.cwd), record.project);
    useWorktreeProjects.setState(next, true);
  }
}

export function owningProject(cwd: string, owners = useWorktreeProjects.getState()) {
  return owners.get(pathKey(cwd)) ?? cwd;
}
