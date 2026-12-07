import { useMemo, type ReactNode } from "react";
import { SessionScopeContext, workspaceStore, type Workspace, type WorkspaceStore } from "../../lib/store";
import { connectionCwd, connectionSnapshot, fresh, patchConnectionSnapshot, subscribeSnapshot } from "../../lib/rpc";

const emptyProjection = fresh();
const projectionKeys = new Set(Object.keys(emptyProjection));
const sharedKeys = (Object.keys(workspaceStore.getInitialState()) as (keyof Workspace)[])
  .filter(key => !projectionKeys.has(key) && key !== "cwd" && key !== "connectionId");

/** A mounted pane observes global preferences and its own connection's messages. */
function sessionStore(connectionId: string): WorkspaceStore {
  let previousGlobal: Workspace | undefined;
  let previousProjection: typeof emptyProjection | undefined;
  let merged: Workspace | undefined;

  function read(): Workspace {
    const global = workspaceStore.getState();
    if (connectionId && global.connectionId === connectionId) return global;

    const projection = connectionSnapshot(connectionId) ?? emptyProjection;
    const cwd = connectionCwd(connectionId) ?? global.cwd;
    const last = previousGlobal;
    const sharedChanged = last && last !== global && sharedKeys.some(key => global[key] !== last[key]);
    if (!merged || projection !== previousProjection || cwd !== merged.cwd || sharedChanged) {
      merged = { ...global, ...projection, connectionId, cwd };
      previousProjection = projection;
    }
    previousGlobal = global;
    return merged;
  }

  type Listener = Parameters<WorkspaceStore["subscribe"]>[0];
  const listeners = new Set<Listener>();
  let published: Workspace;
  let stop: (() => void) | undefined;
  const notify = () => {
    const next = read();
    if (published === next) return;
    const previous = published;
    published = next;
    for (const listener of listeners) listener(next, previous);
  };

  return {
    getState: read,
    getInitialState: read,
    setState: (partial) => {
      const next = typeof partial === "function" ? partial(read()) : partial;
      const projection: Record<string, unknown> = {};
      const rest: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(next)) {
        if (projectionKeys.has(key)) projection[key] = value;
        else rest[key] = value;
      }
      if (Object.keys(projection).length > 0) patchConnectionSnapshot(connectionId, projection);
      if (Object.keys(rest).length > 0) workspaceStore.setState(rest);
    },
    subscribe: (listener) => {
      if (!listeners.size) {
        published = read();
        const offGlobal = workspaceStore.subscribe(notify);
        const offSnapshot = subscribeSnapshot(connectionId, notify);
        stop = () => { offGlobal(); offSnapshot(); };
      }
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        if (!listeners.size) {
          stop?.();
          stop = undefined;
        }
      };
    },
  };
}

export function SessionScope({ connectionId, children }: { connectionId: string; children: ReactNode }) {
  const store = useMemo(() => sessionStore(connectionId), [connectionId]);
  return <SessionScopeContext.Provider value={store}>{children}</SessionScopeContext.Provider>;
}
