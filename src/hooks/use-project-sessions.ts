import { owningProject, rememberWorktreeProjects, useWorktreeProjects } from "../lib/worktree-projects";
import { useQueries, useQuery, type UseQueryResult } from "@tanstack/react-query";
import { useMemo } from "react";
import { normalizeProjectPath, sessionPathKey } from "../lib/projects";
import type { Session } from "../lib/protocol";
import type { LiveSession } from "../lib/store";
import { listSessions } from "../lib/rpc";
import { useWorkspace } from "../lib/store";

async function listSessionsAndRemember(cwd: string): Promise<Session[]> {
  const rows = await listSessions(cwd);
  const worktrees = rows.flatMap(row =>
    row.worktree ? [{ cwd: row.worktree.cwd, project: row.worktree.project }] : [],
  );
  if (worktrees.length) rememberWorktreeProjects(worktrees);
  return rows;
}

export function useProjectSessions(cwd: string) {
  const runtimeTarget = useWorkspace(state => state.runtimeTarget);
  return useQuery({
    queryKey: ["pi", "sessions", cwd],
    queryFn: () => listSessionsAndRemember(cwd),
    enabled: (runtimeTarget === "desktop" || runtimeTarget === "mobile") && Boolean(cwd),
  });
}

const sessionRows = (queries: UseQueryResult<Session[]>[]) => queries.map(query => query.data);

export function useProjectSessionGroups(projects: string[]) {
  const runtimeTarget = useWorkspace(state => state.runtimeTarget);
  const queries = useQueries({
    queries: projects.map(cwd => ({
      queryKey: ["pi", "sessions", cwd],
      queryFn: () => listSessionsAndRemember(cwd),
      enabled: (runtimeTarget === "desktop" || runtimeTarget === "mobile") && Boolean(cwd),
    })),
    combine: sessionRows,
  });
  return useMemo(() => projects.map((cwd, index) => ({ cwd, listed: queries[index] })), [projects, queries]);
}

function inSessionScope(scope: string, cwd: string, owners?: ReadonlyMap<string, string>) {
  return normalizeProjectPath(cwd) === scope || normalizeProjectPath(owningProject(cwd, owners)) === scope;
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

export { sessionPathKey };

/** Headers only need one row, including when a live session hasn't reached disk yet. */
export function findProjectSession(cwd: string, path: string | undefined, listed: Session[] | undefined, live: LiveSession[], owners?: ReadonlyMap<string, string>) {
  if (!path) return undefined;
  const key = sessionPathKey(path);
  const saved = listed?.find(session => sessionPathKey(session.path) === key);
  if (saved) return saved;
  const scope = normalizeProjectPath(cwd);
  const pending = live.find(session => sessionPathKey(session.path) === key && inSessionScope(scope, session.cwd, owners));
  return pending && listedLiveSession(cwd, pending);
}

export function useProjectSession(cwd: string, path: string | undefined) {
  const { data } = useProjectSessions(cwd);
  const live = useWorkspace(state => state.liveSessions);
  const owners = useWorktreeProjects();
  return useMemo(() => findProjectSession(cwd, path, data, live, owners), [cwd, path, data, live, owners]);
}

export function mergeProjectSessions(cwd: string, listed: Session[], live: LiveSession[], archived?: ReadonlySet<string>, owners?: ReadonlyMap<string, string>) {
  const listedPaths = new Set<string>();
  const sessions: Session[] = [];
  // 去重按比较键：同一条会话在列表和 live 里的 path 可能只是分隔符不同。
  const seen = new Set<string>();
  for (const session of listed) {
    const key = sessionPathKey(session.path);
    if (archived?.has(key) || seen.has(key)) continue;
    seen.add(key);
    listedPaths.add(session.path);
    sessions.push(session);
  }
  const scope = normalizeProjectPath(cwd);
  for (const session of live) {
    const key = sessionPathKey(session.path);
    if (!session.path || !inSessionScope(scope, session.cwd, owners) || seen.has(key) || archived?.has(key)) continue;
    seen.add(key);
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
