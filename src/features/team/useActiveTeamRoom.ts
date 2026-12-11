import { useEffect } from "react";
import { useRemoteWorkspace } from "../../lib/remote-workspace";
import { connectionSnapshot } from "../../lib/rpc";
import { useWorkspace } from "../../lib/store";
import { useActiveWorkspace, type WorkspaceTab } from "../shell/shellStore";
import type { TeamRoom } from "./model/types";
import { ensureTeamBootstrapped, runCaptainPatrolSweep } from "./teamRuntime";
import { sessionRoomKey, useTeamStore } from "./teamStore";

/** Resolve the TeamRoom bound to a given WorkspaceTab (either directly or via upgraded origin `.jsonl`). */
export function useWorkspaceTeamRoom(workspace?: WorkspaceTab | null): TeamRoom | undefined {
  const roomByWorkspace = useTeamStore((s) => s.roomByWorkspace);
  const roomByOriginSession = useTeamStore((s) => s.roomByOriginSession);
  const rooms = useTeamStore((s) => s.rooms);
  const focusedSessionFile = useWorkspace((s) => s.state?.sessionFile);
  const focusedConnId = useWorkspace((s) => s.connectionId);

  if (!workspace) return undefined;

  const directId = roomByWorkspace[workspace.id];
  if (directId) {
    const found = rooms.find((r) => r.id === directId);
    if (found) return found;
  }

  const snapFile = workspace.connectionId
    ? connectionSnapshot(workspace.connectionId)?.state?.sessionFile
    : undefined;
  const sessionPath =
    snapFile ||
    workspace.sessionPath ||
    (workspace.connectionId === focusedConnId ? focusedSessionFile : undefined);

  const key = sessionRoomKey(sessionPath);
  const upgradedId = key ? roomByOriginSession[key] : undefined;
  return upgradedId ? rooms.find((r) => r.id === upgradedId) : undefined;
}

export function useActiveTeamRoom(): TeamRoom | undefined {
  const activeWorkspace = useActiveWorkspace((ws) => ws);
  return useWorkspaceTeamRoom(activeWorkspace);
}

/** Root lifecycle hook: bootstraps Team Mode state and runs Captain's periodic patrol. */
export function useTeamLifecycle(): void {
  const runtimeTarget = useWorkspace((s) => s.runtimeTarget);
  const canRemoteBootstrap = useRemoteWorkspace(
    (s) => s.commands?.includes("team_bootstrap") ?? false,
  );
  const cwd = useWorkspace((s) => s.cwd);
  const ready =
    runtimeTarget === "desktop" ||
    (runtimeTarget === "mobile" && canRemoteBootstrap);

  useEffect(() => {
    if (!ready) return;
    let cancelled = false;
    void ensureTeamBootstrapped().then((ok) => {
      if (cancelled || !ok || runtimeTarget !== "desktop") return;
      void runCaptainPatrolSweep(cwd || undefined).catch(() => undefined);
    });
    if (runtimeTarget !== "desktop") {
      return () => {
        cancelled = true;
      };
    }
    const timer = window.setInterval(() => {
      if (!useTeamStore.getState().loaded) return;
      const currentCwd = useWorkspace.getState().cwd;
      void runCaptainPatrolSweep(currentCwd || undefined).catch(() => undefined);
    }, 180_000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [ready, runtimeTarget, cwd]);
}
