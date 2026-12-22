import { useCallback, useMemo } from "react";
import { mergeProjectSessions, sessionPathKey, useProjectSessionGroups } from "../../../hooks/use-project-sessions";
import { useArchivedSessionPaths } from "../../../lib/session-archive";
import { useWorkspace } from "../../../lib/store";
import type { Session } from "../../../lib/protocol";
import { report } from "../../../lib/rpc";
import { sessionTitle } from "../../../lib/session-visual";
import { isLegacyShadowWorktreePath, owningProject, useWorktreeProjects } from "../../../lib/worktree-projects";
import { useWorkspaceTabs } from "../use-workspace-tabs";

export type RailSession = { session: Session; project: string };

/** The project rail and title bar show the same saved and live conversations. */
export function useRailSessions() {
  const cwd = useWorkspace(state => state.cwd);
  const homeDir = useWorkspace(state => state.homeDir);
  const liveSessions = useWorkspace(state => state.liveSessions);
  const owners = useWorktreeProjects();
  const projectCwd = owningProject(cwd, owners);
  // Keep loose conversations before the selected project's, without listing home twice.
  const sessionRoots = useMemo(() => {
    if (!homeDir) return projectCwd ? [projectCwd] : [];
    return projectCwd && sessionPathKey(homeDir) !== sessionPathKey(projectCwd) ? [homeDir, projectCwd] : [homeDir];
  }, [homeDir, projectCwd]);
  const groups = useProjectSessionGroups(sessionRoots);
  const archivedPaths = useArchivedSessionPaths();
  const { railSessions, listedPaths } = useMemo(() => {
    const entries = new Map<string, RailSession>();
    const listedPaths = new Set<string>();
    for (const { cwd, listed } of groups) {
      const merged = mergeProjectSessions(cwd, listed ?? [], liveSessions, archivedPaths, owners);
      for (const path of merged.listedPaths) listedPaths.add(sessionPathKey(path));
      for (const session of merged.sessions) {
        const key = sessionPathKey(session.path);
        if (!entries.has(key)) entries.set(key, { session, project: cwd });
      }
    }
    return { railSessions: [...entries.values()], listedPaths };
  }, [groups, liveSessions, archivedPaths, owners]);

  const tabs = useWorkspaceTabs();
  const openSession = useCallback((session: Session, scope = session.cwd) => {
    const sessionCwd = session.cwd && !isLegacyShadowWorktreePath(session.cwd) ? session.cwd : "";
    const safeScope = scope && !isLegacyShadowWorktreePath(scope) ? scope : "";
    const targetCwd = sessionCwd || safeScope || projectCwd || homeDir;
    const loose = homeDir && sessionPathKey(safeScope || scope) === sessionPathKey(homeDir) && owningProject(targetCwd) === targetCwd;
    const title = sessionTitle(session);
    void tabs.openSession({ path: session.path, cwd: loose ? homeDir : targetCwd, worktree: session.worktree, title }).catch(report);
  }, [homeDir, projectCwd, tabs]);

  return { cwd, homeDir, owners, projectCwd, sessionRoots, railSessions, listedPaths, liveSessions, openSession };
}
