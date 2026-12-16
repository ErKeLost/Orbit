import { lstatSync } from "node:fs"
import { dirname, join, relative } from "node:path"
import { canonicalPath, isWithin, resolveLikePi } from "./session-guard.ts"

export type V3RootMap = ReadonlyArray<readonly [string, string]>
export type V3ToolVerdict = { block?: string }

function rootsFor(cwd: string, map: V3RootMap) {
  return map.map(([source, destination]) => ({
    source: resolveLikePi(source, cwd),
    destination: resolveLikePi(destination, cwd),
  })).sort((a, b) => b.source.length - a.source.length)
}

/** Map a known path argument once, never text, source code, globs or shell scripts. */
function mapPath(value: string, cwd: string, roots: ReturnType<typeof rootsFor>): string {
  const target = resolveLikePi(value, cwd)
  if (roots.some(({ destination }) => isWithin(destination, target)
    || isWithin(canonicalPath(destination), target))) return value
  for (const { source, destination } of roots) {
    for (const alias of [source, canonicalPath(source)]) {
      if (isWithin(alias, target)) return join(destination, relative(alias, target))
    }
  }
  return value
}

/** Route workspace roots using the same single, boundary-aware path mapping. */
export function mapV3Path(input: string, cwd: string, map: V3RootMap): string {
  if (!map.length) return input
  return mapPath(input, cwd, rootsFor(cwd, map))
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

/** Literal-token detection only: arbitrary shell execution is not a sandbox. */
function shellPathPattern(root: string): RegExp {
  const pattern = root.split(/[\\/]/).map(escapeRegex).join("[/\\\\]")
  return new RegExp(`(^|[\\s'"\\x60=;|&()<>])(${pattern})(?=$|[/\\\\\\s'"\\x60;|&()<>])`, process.platform === "win32" ? "gi" : "g")
}

function referencesOriginal(script: string, roots: ReturnType<typeof rootsFor>): boolean {
  // A worktree can itself be below an original root. Do not diagnose its path
  // as an original-root reference. Replace only in this temporary scan string.
  let scan = script
  for (const { destination } of [...roots].sort((a, b) => b.destination.length - a.destination.length)) {
    for (const alias of [destination, canonicalPath(destination)]) {
      scan = scan.replace(shellPathPattern(alias), "$1__ORBIT_SESSION_WORKTREE__")
    }
  }
  return roots.some(({ source }) => [source, canonicalPath(source)].some((alias) => shellPathPattern(alias).test(scan)))
}

/**
 * Tool-layer safeguards, not OS isolation. Read-only tools may inspect external
 * files. Structured writes are confined to session worktrees; shell scripts and
 * custom tools can still compute paths dynamically and require a real sandbox
 * for adversarial isolation. No unknown argument/content fields are rewritten.
 */
export function evaluateV3Tool(toolName: string, input: unknown, cwd: string, rootMap: V3RootMap): V3ToolVerdict {
  if (!rootMap.length) return {}
  const args = input && typeof input === "object" && !Array.isArray(input)
    ? input as Record<string, unknown> : {}
  try {
    const roots = rootsFor(cwd, rootMap)
    if (["spawn_agent", "define_subagent", "run_workflow"].includes(toolName)) {
      const branchRequested = (value: unknown): boolean => {
        if (!value || typeof value !== "object") return false
        if (Array.isArray(value)) return value.some(branchRequested)
        const record = value as Record<string, unknown>
        return record.workspace === "branch" || ["phases", "tasks"].some(key => branchRequested(record[key]))
      }
      if (branchRequested(args)) return { block: "V3: branch subagents need independent environment/root mappings and are not supported yet. Use workspace inherit in the prepared session worktrees." }
    }
    if (toolName === "bash" || toolName === "powershell") {
      const script = typeof args.command === "string" ? args.command : typeof args.script === "string" ? args.script : ""
      if (referencesOriginal(script, roots)) {
        return { block: "V3 worktree isolation: shell command references an Original Workspace. Use the session worktree paths instead. Shell source is never rewritten; this check is heuristic, not a sandbox." }
      }
      return {}
    }
    const writing = toolName === "edit" || toolName === "write"
    // A child in a different branch/worktree must receive its own mapping. Never
    // redirect that child's relative writes back into the parent's worktree.
    if (writing && !roots.some(({ destination }) => isWithin(canonicalPath(destination), canonicalPath(cwd)))) {
      return { block: "V3 worktree isolation: this working directory is outside the mapped session worktrees; a separate worktree mapping is required." }
    }
    const key = ["read", "write", "edit", "grep", "find", "ls"].includes(toolName) ? "path"
      : toolName === "spawn_agent" ? "cwd" : undefined
    if (!key) return {}
    const value = args[key]
    if (typeof value !== "string" || !value.trim()) {
      return writing ? { block: "V3 worktree isolation: a non-empty file path is required." } : {}
    }
    const mapped = mapPath(value, cwd, roots)
    if (toolName === "spawn_agent" && !roots.some(({ destination }) => isWithin(canonicalPath(destination), canonicalPath(resolveLikePi(mapped, cwd))))) {
      return { block: "V3: inherited subagents must use this session's prepared worktrees." }
    }
    if (!writing) {
      args[key] = mapped
      return {}
    }
    const target = resolveLikePi(mapped, cwd)
    const canonical = canonicalPath(target)
    const fence = roots.map(({ destination }) => ({ lexical: destination, canonical: canonicalPath(destination) }))
      .find((root) => isWithin(root.lexical, target) && isWithin(root.canonical, canonical))
    if (!fence || target === fence.lexical || canonical === fence.canonical) {
      return { block: "V3 worktree isolation: writes must target files inside this session's worktrees." }
    }
    const rel = relative(fence.lexical, target)
    if (/(^|[/\\])\.git([/\\]|$)/i.test(rel)) {
      return { block: "V3 worktree isolation: modifying Git metadata is forbidden." }
    }
    // Check every existing component, including dangling symlinks. Hardlinked
    // files would otherwise write through to a different workspace's inode.
    for (let probe = target; probe !== fence.lexical; probe = dirname(probe)) {
      const stat = lstatSync(probe, { throwIfNoEntry: false })
      if (stat?.isSymbolicLink() || (stat?.isFile() && stat.nlink > 1)) {
        return { block: "V3 worktree isolation: writes through symbolic links or hardlinked files are forbidden." }
      }
    }
    // Windows alternate streams can address metadata through an innocent suffix.
    if (process.platform === "win32" && rel.includes(":")) {
      return { block: "V3 worktree isolation: NTFS alternate stream writes are forbidden." }
    }
    args[key] = mapped
    return {}
  } catch {
    return { block: "V3 worktree isolation: invalid or inaccessible tool path." }
  }
}

export function v3WorktreePrompt(cwd: string, rootMap: V3RootMap): string {
  if (!rootMap.length) return ""
  const roots = rootMap.map(([source, destination]) => `- Original project workspace: ${JSON.stringify(source)}\n  Session worktree to use instead: ${JSON.stringify(destination)}`).join("\n")
  return `This session is running in an Orbit Shadow Git V3 session worktree. This is normal, transparent, and part of how Orbit protects and tracks your edits — do not treat it as a wrong directory or ask the user to switch folders.
Your current working directory (the session worktree): ${JSON.stringify(cwd)}
Original project workspace(s) and their session worktree mapping:
${roots}

How to work:
- Treat the session worktree as the project root. Read files, edit files, run commands, and run tests there, using relative paths or the session worktree path.
- Structured file paths passed to tools are remapped automatically from the original workspace to the session worktree. Shell commands, scripts, globs, and string contents are not rewritten: inside bash commands, rely on the current working directory (relative paths) or the session worktree path above.
- Never edit the original workspace directly, another session's worktree, or Shadow Git metadata. Orbit automatically checkpoints your worktree changes, merges them into Main, and syncs them back to the original workspace when the turn finishes. You do not need to copy files back or commit manually.
- In messages to the user, refer to files by project-relative paths or the original workspace path. Do not mention internal "Application Support/ai.pi.gui/shadow-git/v3/worktrees/..." paths unless the user explicitly asks about Shadow Git.
- If a shell command reports pwd as the session worktree path, that is expected: it is this project's persistent session copy, not a missing or incorrect project.`
}
