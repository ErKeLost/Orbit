import { owningProject } from "../lib/worktree-projects";
import { useQueries, useQuery, type UseQueryResult } from "@tanstack/react-query";
import { useMemo } from "react";
import { normalizeProjectPath } from "../lib/projects";
import type { Session } from "../lib/protocol";
import type { LiveSession } from "../lib/store";
import { listSessions } from "../lib/rpc";
import { useWorkspace } from "../lib/store";

export function useProjectSessions(cwd: string) {
  const runtimeTarget = useWorkspace(state => state.runtimeTarget);
  return useQuery({
    queryKey: ["pi", "sessions", cwd],
    queryFn: () => listSessions(cwd),
    enabled: (runtimeTarget === "desktop" || runtimeTarget === "mobile") && Boolean(cwd),
  });
}

const sessionRows = (queries: UseQueryResult<Session[]>[]) => queries.map(query => query.data);

export function useProjectSessionGroups(projects: string[]) {
  const runtimeTarget = useWorkspace(state => state.runtimeTarget);
  const queries = useQueries({
    queries: projects.map(cwd => ({
      queryKey: ["pi", "sessions", cwd],
      queryFn: () => listSessions(cwd),
      enabled: (runtimeTarget === "desktop" || runtimeTarget === "mobile") && Boolean(cwd),
    })),
    combine: sessionRows,
  });
  return useMemo(() => projects.map((cwd, index) => ({ cwd, listed: queries[index] })), [projects, queries]);
}

function inSessionScope(scope: string, cwd: string) {
  return normalizeProjectPath(cwd) === scope || normalizeProjectPath(owningProject(cwd)) === scope;
}

function listedLiveSession(cwd: string, session: LiveSession): Session {
  return {
    path: session.path,
    id: session.path,
    cwd: session.cwd || cwd,
    firstMessage: session.title,
    messageCount: 0,
    modified: session.modified ?? "",
  };
}

/** Headers only need one row, including when a live session hasn't reached disk yet. */
export function findProjectSession(cwd: string, path: string | undefined, listed: Session[] | undefined, live: LiveSession[]) {
  if (!path) return undefined;
  const saved = listed?.find(session => session.path === path);
  if (saved) return saved;
  const scope = normalizeProjectPath(cwd);
  const pending = live.find(session => session.path === path && inSessionScope(scope, session.cwd));
  return pending && listedLiveSession(cwd, pending);
}

export function useProjectSession(cwd: string, path: string | undefined) {
  const { data } = useProjectSessions(cwd);
  const live = useWorkspace(state => state.liveSessions);
  return useMemo(() => findProjectSession(cwd, path, data, live), [cwd, path, data, live]);
}

export function mergeProjectSessions(cwd: string, listed: Session[], live: LiveSession[], archived?: ReadonlySet<string>) {
  const sessions = archived?.size ? listed.filter(session => !archived.has(session.path)) : [...listed];
  const listedPaths = new Set(sessions.map(session => session.path));
  const seen = new Set(listedPaths);
  const scope = normalizeProjectPath(cwd);
  for (const session of live) {
    if (!session.path || !inSessionScope(scope, session.cwd) || seen.has(session.path) || archived?.has(session.path)) continue;
    seen.add(session.path);
    sessions.push(listedLiveSession(cwd, session));
  }
  sessions.sort(compareSessionActivity);
  return { listedPaths, sessions };
}

function compareSessionActivity(a: Session, b: Session) {
  const aTime = Date.parse(a.modified);
  const bTime = Date.parse(b.modified);
  const difference = (Number.isFinite(bTime) ? bTime : -Infinity) - (Number.isFinite(aTime) ? aTime : -Infinity);
  return difference || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
}
