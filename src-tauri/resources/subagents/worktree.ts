import { execFileSync } from "node:child_process"
import { copyFileSync, existsSync, mkdirSync, rmSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join, relative, resolve } from "node:path"

export interface SubagentWorktree {
  repoRoot: string
  path: string
  cwd: string
  branch: string
  baseCommit: string
}

function runGit(cwd: string, args: string[], env?: NodeJS.ProcessEnv): string {
  return execFileSync("git", args, {
    cwd,
    env: env ? { ...process.env, ...env } : process.env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    timeout: 30_000,
  }).trim()
}

function tryGit(cwd: string, args: string[]): string | null {
  try {
    return runGit(cwd, args)
  } catch {
    return null
  }
}

function agentDir(): string {
  const env = process.env.PI_CODING_AGENT_DIR?.trim()
  if (env) return env.startsWith("~/") ? join(homedir(), env.slice(2)) : resolve(env)
  return join(homedir(), ".pi", "agent")
}

function slug(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24) || "worker"
}

/**
 * Create an isolated Git worktree for a subagent (`workspace: "branch"`).
 * Mirrors Orbit's `session_worktrees.rs` semantics:
 * - Resolves the owning git repository root and relative subdir.
 * - Creates a dedicated `orbit/agent-<slug>-<id8>` branch at current `HEAD`.
 * - Optionally copies uncommitted (staged, unstaged, untracked) changes cleanly
 *   without touching the parent working directory.
 */
export function createSubagentWorktree(
  cwd: string,
  taskName: string,
  agentId: string,
  options: { copyUncommitted?: boolean; baseDir?: string } = {},
): SubagentWorktree {
  const absCwd = resolve(cwd)
  const repoRoot = tryGit(absCwd, ["rev-parse", "--show-toplevel"])
  if (!repoRoot) {
    throw new Error(`无法为子 agent 创建隔离 worktree：目录 "${absCwd}" 不是 Git 仓库`)
  }
  const baseCommit = tryGit(repoRoot, ["rev-parse", "--verify", "HEAD"])
  if (!baseCommit) {
    throw new Error("无法创建隔离 worktree：当前 Git 仓库还没有任何提交")
  }

  const shortId = agentId.replace(/[^a-zA-Z0-9]/g, "").slice(0, 8) || Date.now().toString(36)
  const branch = `orbit/agent-${slug(taskName)}-${shortId}`
  const storageRoot = options.baseDir ?? join(agentDir(), "worktrees", "subagents")
  mkdirSync(storageRoot, { recursive: true })
  const worktreePath = join(storageRoot, `${slug(taskName)}-${shortId}`)

  runGit(repoRoot, ["worktree", "add", "-b", branch, worktreePath, baseCommit])

  if (options.copyUncommitted !== false) {
    try {
      copyUncommittedChanges(repoRoot, worktreePath)
    } catch {
      // Keep the clean HEAD worktree rather than failing delegation if copying dirty state fails.
    }
  }

  const relSubdir = relative(repoRoot, absCwd)
  const worktreeCwd = relSubdir && !relSubdir.startsWith("..") ? join(worktreePath, relSubdir) : worktreePath
  return {
    repoRoot,
    path: worktreePath,
    cwd: existsSync(worktreeCwd) ? worktreeCwd : worktreePath,
    branch,
    baseCommit,
  }
}

/**
 * Copy tracked diff and untracked non-ignored files from `sourceRepo` into `targetWorktree`
 * without altering `sourceRepo`'s index or working tree.
 */
function copyUncommittedChanges(sourceRepo: string, targetWorktree: string): void {
  let status: string
  try {
    // Do NOT trim: porcelain entries start with significant leading spaces (e.g. " M path").
    status = execFileSync("git", ["status", "--porcelain", "-z"], {
      cwd: sourceRepo,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      timeout: 30_000,
    })
  } catch {
    return
  }
  if (!status) return

  const entries = status.split("\0").filter(Boolean)
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]
    if (entry.length < 4) continue
    const code = entry.slice(0, 2)
    const relPath = entry.slice(3)
    // Skip rename source path emitted as the next NUL-delimited field.
    if (code.includes("R") || code.includes("C")) i += 1
    if (!relPath || relPath.startsWith("..") || relPath.includes("\0")) continue
    const src = join(sourceRepo, relPath)
    const dst = join(targetWorktree, relPath)
    if (code.includes("D")) {
      if (existsSync(dst)) rmSync(dst, { force: true, recursive: true })
      continue
    }
    if (!existsSync(src)) continue
    let stat
    try {
      stat = statSync(src)
    } catch {
      continue
    }
    if (stat.isFile()) {
      mkdirSync(dirname(dst), { recursive: true })
      copyFileSync(src, dst)
    }
  }
}

/** Summarize files modified or committed inside a subagent worktree for the parent report. */
export function summarizeWorktreeChanges(worktree: SubagentWorktree): string {
  const lines: string[] = []
  const commits = tryGit(worktree.path, ["log", "--oneline", `${worktree.baseCommit}..HEAD`])
  if (commits) {
    lines.push(`Commits on ${worktree.branch}:\n${commits}`)
  }
  const status = tryGit(worktree.path, ["status", "--short"])
  if (status) {
    lines.push(`Working tree changes (${worktree.path}):\n${status}`)
  }
  return lines.join("\n")
}

/** Clean up a subagent worktree checkout; keeps the branch if it has commits unless forced. */
export function removeSubagentWorktree(
  worktree: SubagentWorktree,
  options: { deleteBranchIfEmpty?: boolean; forceDeleteBranch?: boolean } = {},
): void {
  try {
    runGit(worktree.repoRoot, ["worktree", "remove", "--force", worktree.path])
  } catch {
    try {
      if (existsSync(worktree.path)) rmSync(worktree.path, { recursive: true, force: true })
      tryGit(worktree.repoRoot, ["worktree", "prune"])
    } catch {
      // Best-effort cleanup.
    }
  }
  if (options.forceDeleteBranch) {
    tryGit(worktree.repoRoot, ["branch", "-D", worktree.branch])
  } else if (options.deleteBranchIfEmpty !== false) {
    const ahead = tryGit(worktree.repoRoot, ["rev-list", "--count", `${worktree.baseCommit}..${worktree.branch}`])
    if (ahead === "0") {
      tryGit(worktree.repoRoot, ["branch", "-D", worktree.branch])
    }
  }
}
