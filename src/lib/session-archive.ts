import { create } from "zustand";
import { normalizeProjectPath } from "./projects";

// Separate markers let two app windows archive different chats independently.
const PREFIX = "orbit.sessionArchive.v1:";

function readArchivedPaths(): ReadonlySet<string> {
  const paths = new Set<string>();
  if (typeof localStorage === "undefined") return paths;
  for (let index = 0; index < localStorage.length; index++) {
    const key = localStorage.key(index);
    if (key?.startsWith(PREFIX)) paths.add(normalizeProjectPath(key.slice(PREFIX.length)));
  }
  return paths;
}

export const useArchivedSessionPaths = create<ReadonlySet<string>>(readArchivedPaths);

function updatePath(path: string, archived: boolean) {
  const current = useArchivedSessionPaths.getState();
  if (current.has(path) === archived) return;
  const next = new Set(current);
  if (archived) next.add(path);
  else next.delete(path);
  useArchivedSessionPaths.setState(next, true);
}

export function archiveSession(path: string) {
  const key = normalizeProjectPath(path);
  localStorage.setItem(PREFIX + key, "1");
  updatePath(key, true);
}

export function restoreSession(path: string) {
  const wanted = normalizeProjectPath(path);
  // Older versions stored the exact spelling returned by Pi or Rust.
  for (let index = localStorage.length - 1; index >= 0; index--) {
    const key = localStorage.key(index);
    if (key?.startsWith(PREFIX) && normalizeProjectPath(key.slice(PREFIX.length)) === wanted) localStorage.removeItem(key);
  }
  updatePath(wanted, false);
}

if (typeof window !== "undefined") {
  const sync = (event: StorageEvent) => {
    if (event.storageArea !== localStorage) return;
    if (event.key === null || event.key.startsWith(PREFIX)) useArchivedSessionPaths.setState(readArchivedPaths(), true);
  };
  window.addEventListener("storage", sync);
  import.meta.hot?.dispose(() => window.removeEventListener("storage", sync));
}
