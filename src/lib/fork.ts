import { invoke } from "./native";
import { invalidateCheckoutSessions } from "./rpc-core";
import { owningProject, rememberWorktreeProjects } from "./worktree-projects";

type ForkMode = "same_cwd" | "worktree" | "btw";

type ForkResult = {
  sessionPath: string;
  sessionId: string;
  cwd: string;
  project?: string;
  parentSession: string;
  mode: ForkMode;
  worktreeBranch?: string;
  worktreePath?: string;
  forkedFromEntryId?: string;
};

type ForkLineage = {
  parentSession: string;
  parentExists: boolean;
  parentTitle?: string;
  parentCwd?: string;
  mode?: string;
  worktreeBranch?: string;
  worktreePath?: string;
  forkedFromEntryId?: string;
};

function registerForkWorktree(result: ForkResult, fallbackCwd: string) {
  if (result.mode !== "worktree") return;
  const project = result.project || owningProject(fallbackCwd);
  if (result.cwd && project) {
    rememberWorktreeProjects([{ cwd: result.cwd, project }]);
  }
  void invalidateCheckoutSessions(result.cwd);
}

export async function forkSession(options: {
  sourcePath: string;
  cwd: string;
  mode: ForkMode;
  uptoEntryId?: string;
  uptoTimestamp?: number;
  uptoRole?: string;
  copyUncommitted?: boolean;
  title?: string;
}): Promise<ForkResult> {
  const result = await invoke<ForkResult>("fork_session", {
    sourcePath: options.sourcePath,
    cwd: options.cwd,
    mode: options.mode,
    uptoEntryId: options.uptoEntryId ?? null,
    uptoTimestamp: options.uptoTimestamp ?? null,
    uptoRole: options.uptoRole ?? null,
    copyUncommitted: options.copyUncommitted ?? true,
    title: options.title ?? null,
  });
  registerForkWorktree(result, options.cwd);
  return result;
}

export function getSessionForkLineage(sessionPath: string): Promise<ForkLineage | null> {
  return invoke<ForkLineage | null>("session_fork_lineage", { sessionPath });
}

export async function promoteBtwSession(options: {
  btwSessionPath: string;
  targetCwd: string;
  mode: "same_cwd" | "worktree";
  title?: string;
}): Promise<ForkResult> {
  const result = await invoke<ForkResult>("promote_btw_session", {
    btwSessionPath: options.btwSessionPath,
    targetCwd: options.targetCwd,
    mode: options.mode,
    title: options.title ?? null,
  });
  registerForkWorktree(result, options.targetCwd);
  return result;
}
