import { create } from "zustand";

// Separate markers let two app windows archive different chats independently.
const PREFIX = "orbit.sessionArchive.v1:";

function readArchivedPaths(): ReadonlySet<string> {
  const paths = new Set<string>();
  if (typeof localStorage === "undefined") return paths;
  for (let index = 0; index < localStorage.length; index++) {
    const key = localStorage.key(index);
    if (key?.startsWith(PREFIX)) paths.add(key.slice(PREFIX.length));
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
  localStorage.setItem(PREFIX + path, "1");
  updatePath(path, true);
}

export function restoreSession(path: string) {
  localStorage.removeItem(PREFIX + path);
  updatePath(path, false);
}

if (typeof window !== "undefined") {
  const sync = (event: StorageEvent) => {
    if (event.storageArea !== localStorage) return;
    if (event.key === null) useArchivedSessionPaths.setState(readArchivedPaths(), true);
    else if (event.key.startsWith(PREFIX)) updatePath(event.key.slice(PREFIX.length), localStorage.getItem(event.key) !== null);
  };
  window.addEventListener("storage", sync);
  import.meta.hot?.dispose(() => window.removeEventListener("storage", sync));
}
