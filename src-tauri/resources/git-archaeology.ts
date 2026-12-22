import { execFileSync } from "node:child_process"
import { relative, resolve, sep } from "node:path"
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"
import { canonicalPath, isSecretPath, isWithin, resolveLikePi } from "./session-guard.ts"

/**
 * 沙盒只读 Git 考古工具（`git_archaeology`）。
 *
 * 用于解决真实数字员工面对跨组模糊 Bug 时的核心痛点：
 * - 「昨天还好好的，今天怎么崩了？是哪个分支合并之后引起的？」
 * - 「这个坏提交已经污染了哪几条分支（alpha / release / dev / master），该从哪开几个 Worktree？」
 * - 「本机目录停在旧分支，怎么直接读取 `origin/release/4.35` 上的源码与 `uniapp.md`？」
 *
 * 安全边界：
 * - 全程 `execFileSync("git", ["--no-optional-locks", "-C", repo, ...args])`，永不经过 shell；
 * - 拒绝以 `-` 开头或含 `..` / `@{` / 空白 / 控制字符的引用参数，防止参数注入；
 * - 路径参数严格校验在仓库内且命中 `isSecretPath`（.env、私钥、.git/config 等）一律拒绝；
 * - 仅允许只读查询与有限超时的 `git fetch --prune --no-tags origin`，绝不改动工作区或切换分支。
 */
export const GIT_ARCHAEOLOGY_TOOL = "git_archaeology"

export type GitArchaeologyOp =
  | "branches"
  | "recent_merges"
  | "search_commits"
  | "branches_containing"
  | "diff_refs"
  | "blame"
  | "read_at_ref"

export interface GitArchaeologyParams {
  op: GitArchaeologyOp
  /** 仓库目录路径（留空默认当前会话 cwd）。 */
  repo?: string
  /** 是否在查询分支前先执行一次超时受限的 `git fetch --prune --no-tags origin`（仅 `branches` 有效）。 */
  fetch?: boolean
  /** 分支、tag 或提交 SHA（默认 `HEAD`）。 */
  ref?: string
  /** `diff_refs` 的起始对比引用。 */
  baseRef?: string
  /** `diff_refs` 的目标对比引用。 */
  headRef?: string
  /** `branches_containing` 要排查污染范围的提交 SHA。 */
  commit?: string
  /** `search_commits` 的关键字（pickaxe `-S`）或正则。 */
  query?: string
  /** 相对仓库根目录的文件或目录路径。 */
  path?: string
  /** `recent_merges` / `search_commits` 的时间下限（如 `"7 days ago"`, `"2026-12-01"`）。 */
  since?: string
  /** 最大返回条数（1..=50）。 */
  limit?: number
  /** `blame` / `read_at_ref` 起始行（1-based）。 */
  startLine?: number
  /** `blame` / `read_at_ref` 结束行（1-based）。 */
  endLine?: number
}

const MAX_OUTPUT_CHARS = 16_000
const GIT_TIMEOUT_MS = 6_000
const FETCH_TIMEOUT_MS = 8_000

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

export function isSafeGitRef(value: string): boolean {
  if (!value || value.length > 200) return false
  if (value.startsWith("-") || value.startsWith("/") || value.endsWith("/") || value.endsWith(".")) return false
  if (value === "@" || value.includes("..") || value.includes("@{") || value.includes("\\")) return false
  if (hasControlChar(value) || /[\s~^:?*]/.test(value)) return false
  return value.split("/").every((part) => part.length > 0 && !part.startsWith(".") && !part.endsWith(".lock"))
}

export function isSafeSince(value: string): boolean {
  if (!value || value.length > 64 || value.startsWith("-")) return false
  return /^[0-9a-zA-Z\s:._+\-/]+$/.test(value)
}

export function sanitizeRepoPath(repoRoot: string, inputPath: string): string {
  const normalized = inputPath.replace(/\\/g, "/").replace(/^@\s*/, "").replace(/^\.\//, "").trim()
  if (!normalized || normalized.startsWith("-") || normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized)) {
    throw new Error(`路径必须为仓库内的相对路径：${inputPath}`)
  }
  const abs = canonicalPath(resolve(repoRoot, normalized))
  if (!isWithin(repoRoot, abs)) {
    throw new Error(`路径超出仓库范围：${inputPath}`)
  }
  const rel = relative(repoRoot, abs).split(sep).join("/")
  if (!rel || rel.startsWith("..")) {
    throw new Error(`路径无效：${inputPath}`)
  }
  if (isSecretPath(rel)) {
    throw new Error(`安全边界：禁止读取敏感或凭据路径（${rel}）`)
  }
  return rel
}

function clamp(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback
  return Math.max(min, Math.min(max, Math.floor(value)))
}

function clipOutput(text: string): string {
  const trimmed = text.trimEnd()
  if (trimmed.length <= MAX_OUTPUT_CHARS) return trimmed || "（无输出）"
  return `${trimmed.slice(0, MAX_OUTPUT_CHARS)}\n\n[结果过长，已截断至 ${MAX_OUTPUT_CHARS} 字符]`
}

function runGit(repoRoot: string, args: string[], timeout = GIT_TIMEOUT_MS): string {
  try {
    return execFileSync("git", ["--no-optional-locks", "-C", repoRoot, ...args], {
      encoding: "utf8",
      timeout,
      maxBuffer: 4 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    })
  } catch (error) {
    const err = error as { stderr?: string | Buffer; message?: string; killed?: boolean }
    if (err.killed) throw new Error(`git ${args[0]} 执行超时（${timeout}ms）`)
    const stderr = typeof err.stderr === "string" ? err.stderr : err.stderr?.toString("utf8") ?? ""
    throw new Error(stderr.trim() || err.message || `git ${args[0]} 执行失败`)
  }
}

const SECRET_DIFF_PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{20,}|(?:AKIA|ASIA)[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,})/g,
  /((?:password|passwd|secret|token|api[_-]?key|access[_-]?key|client[_-]?secret|private[_-]?key|authorization)\s*[:=]\s*["']?)([^\s"',;)}\]`]{6,})/gi,
]

function redactDiffOutput(text: string): string {
  let out = text
  out = out.replace(SECRET_DIFF_PATTERNS[0], "[已隐藏私钥]")
  out = out.replace(SECRET_DIFF_PATTERNS[1], "[已隐藏密钥]")
  out = out.replace(SECRET_DIFF_PATTERNS[2], "$1[已隐藏]")
  return out
}

function stripSecretDiffSections(patch: string): string {
  const sections = patch.split(/(?=^diff --git )/m)
  return sections
    .map((section) => {
      const header = /^diff --git a\/([^\s]+) b\/([^\s]+)/m.exec(section)
      if (header && (isSecretPath(header[1]) || isSecretPath(header[2]))) {
        return `diff --git a/${header[1]} b/${header[2]}\n[安全边界：敏感文件 diff 已省略]\n`
      }
      return section
    })
    .join("")
}

export function executeGitArchaeology(
  params: GitArchaeologyParams,
  sessionCwd: string,
  options?: { allowFetch?: boolean },
): string {
  const rawRepo = typeof params.repo === "string" && params.repo.trim() ? resolveLikePi(params.repo.trim(), sessionCwd) : sessionCwd
  const repoRoot = canonicalPath(rawRepo)
  // Verify the target is an actual Git repository.
  const topLevel = canonicalPath(runGit(repoRoot, ["rev-parse", "--show-toplevel"]).trim())
  if (!topLevel) throw new Error(`目录不是有效的 Git 仓库：${repoRoot}`)
  const subdirPrefix = relative(topLevel, repoRoot).split(sep).join("/")
  const scopedSubdir = subdirPrefix && !subdirPrefix.startsWith("..") ? subdirPrefix : ""

  const checkedRef = (raw: string | undefined, fallback = "HEAD"): string => {
    const value = (raw ?? fallback).trim() || fallback
    if (!isSafeGitRef(value)) throw new Error(`无效的 Git 引用：${value}`)
    return value
  }
  const checkedPath = (raw: string | undefined): string | undefined => {
    if (typeof raw !== "string" || !raw.trim()) return undefined
    return sanitizeRepoPath(repoRoot, raw)
  }
  /** 将相对于当前绑定目录 `repoRoot` 的路径拼回 Git 仓库顶层路径，防止 `git show ref:rel` 在子目录绑定时越权读兄弟目录。 */
  const toTopLevelPath = (rel: string): string => (scopedSubdir ? `${scopedSubdir}/${rel}` : rel)

  switch (params.op) {
    case "branches": {
      let fetchNote = ""
      if (params.fetch) {
        if (options?.allowFetch === false) {
          fetchNote = "（只读保护下已跳过远端 fetch；以下为本地已有引用）\n"
        } else {
          try {
            runGit(repoRoot, ["-c", "credential.interactive=false", "fetch", "--prune", "--no-tags", "origin"], FETCH_TIMEOUT_MS)
            fetchNote = "（已同步 origin 最新引用）\n"
          } catch (error) {
            fetchNote = `（远端 fetch 跳过：${error instanceof Error ? error.message.split("\n")[0] : String(error)}；以下为本地已有引用）\n`
          }
        }
      }
      const limit = clamp(params.limit, 25, 1, 50)
      const head = runGit(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"]).trim()
      const out = runGit(repoRoot, [
        "for-each-ref",
        `--count=${limit}`,
        "--sort=-committerdate",
        "--format=%(refname:short)\t%(objectname:short)\t%(committerdate:short)\t%(authorname)\t%(subject)",
        "refs/remotes/origin",
        "refs/heads",
      ])
      return clipOutput(`${fetchNote}当前本地检出：${head}\n分支\t提交\t日期\t作者\t最新提交说明\n${out}`)
    }

    case "recent_merges": {
      const ref = checkedRef(params.ref, "HEAD")
      const limit = clamp(params.limit, 15, 1, 50)
      const rel = checkedPath(params.path)
      const args = [
        "log",
        "--merges",
        "--first-parent",
        `-n`,
        String(limit),
        "--date=short",
        "--format=%h\t%ad\t%an\t%s\t(parents: %p)",
      ]
      if (params.since) {
        if (!isSafeSince(params.since)) throw new Error(`无效的 since 时间参数：${params.since}`)
        args.push(`--since=${params.since}`)
      }
      args.push(ref)
      if (rel) args.push("--", rel)
      const out = runGit(repoRoot, args)
      if (!out.trim()) {
        // Fallback: non-merge commits (squash / rebase workflows have no merge commits).
        const linear = [
          "log",
          "--first-parent",
          `-n`,
          String(limit),
          "--date=short",
          "--format=%h\t%ad\t%an\t%s",
          ...(params.since ? [`--since=${params.since}`] : []),
          ref,
          ...(rel ? ["--", rel] : []),
        ]
        return clipOutput(`（${ref} 无 merge 提交，以下为最近线性提交，可能采用 squash/rebase 合并）\n${runGit(repoRoot, linear)}`)
      }
      return clipOutput(`分支 ${ref} 最近的合并记录：\n${out}`)
    }

    case "search_commits": {
      const query = (params.query ?? "").trim()
      if (!query || query.length > 200) throw new Error("search_commits 需要 1~200 字符的 query")
      const ref = checkedRef(params.ref, "HEAD")
      const limit = clamp(params.limit, 15, 1, 40)
      const rel = checkedPath(params.path)
      const args = [
        "log",
        `-n`,
        String(limit),
        "--date=short",
        "--format=%h\t%ad\t%an\t%s",
        `-S`,
        query,
      ]
      if (params.since) {
        if (!isSafeSince(params.since)) throw new Error(`无效的 since 时间参数：${params.since}`)
        args.push(`--since=${params.since}`)
      }
      args.push(ref)
      if (rel) args.push("--", rel)
      return clipOutput(runGit(repoRoot, args))
    }

    case "branches_containing": {
      const commit = checkedRef(params.commit, "")
      const out = runGit(repoRoot, ["branch", "-a", "--contains", commit])
      const show = runGit(repoRoot, ["show", "-s", "--date=short", "--format=%h %ad %an — %s", commit]).trim()
      return clipOutput(`提交：${show}\n包含该提交的分支（受影响范围）：\n${out}`)
    }

    case "diff_refs": {
      const baseRef = checkedRef(params.baseRef, "")
      const headRef = checkedRef(params.headRef, "HEAD")
      const rel = checkedPath(params.path)
      const range = `${baseRef}...${headRef}`
      const scopeArg = rel ? ["--", rel] : scopedSubdir ? ["--", "."] : []
      const stat = runGit(repoRoot, ["diff", "--no-ext-diff", "--no-textconv", "--stat", range, ...scopeArg])
      const rawPatch = runGit(repoRoot, ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "-U2", range, ...scopeArg])
      const patch = redactDiffOutput(stripSecretDiffSections(rawPatch))
      return clipOutput(`对比 ${range}：\n${stat}\n${patch}`)
    }

    case "blame": {
      const ref = checkedRef(params.ref, "HEAD")
      const rel = checkedPath(params.path)
      if (!rel) throw new Error("blame 必须指定相对路径 path")
      const start = clamp(params.startLine, 1, 1, 100_000)
      const end = clamp(params.endLine, start + 60, start, start + 120)
      const out = runGit(repoRoot, ["blame", "-s", "-w", `-L`, `${start},${end}`, ref, "--", rel])
      return clipOutput(out)
    }

    case "read_at_ref": {
      const ref = checkedRef(params.ref, "HEAD")
      const rel = checkedPath(params.path)
      if (!rel) throw new Error("read_at_ref 必须指定相对路径 path")
      const content = runGit(repoRoot, ["show", `${ref}:${toTopLevelPath(rel)}`])
      const lines = content.split(/\r?\n/)
      const start = clamp(params.startLine, 1, 1, Math.max(1, lines.length))
      const end = clamp(params.endLine, Math.min(lines.length, start + 199), start, Math.min(lines.length, start + 399))
      const slice = lines.slice(start - 1, end).map((line, idx) => `${start + idx}: ${line}`).join("\n")
      return clipOutput(`[${ref}:${rel} 行 ${start}-${end} / 共 ${lines.length} 行]\n${slice}`)
    }

    default:
      throw new Error(`未知的 git_archaeology 操作：${String((params as { op?: unknown }).op)}`)
  }
}

export function registerGitArchaeology(
  pi: ExtensionAPI,
  options?: { isReadOnly?: () => boolean },
): void {
  pi.registerTool({
    name: GIT_ARCHAEOLOGY_TOOL,
    label: "Git Archaeology",
    description:
      "只读跨分支 Git 考古与回归溯源工具。无需切换本地分支或创建 Worktree，即可列出远端活跃分支、排查最近合并进来的分支、搜索引入 Bug 的提交、确认坏提交已污染哪些分支、对比任意两分支差异，或直接读取远端任意分支上的代码和 uniapp.md。",
    promptSnippet: "只读跨分支查最近合并、提交溯源、污染分支范围、分支 Diff 与跨分支读文件",
    promptGuidelines: [
      "遇到「昨天还好好的今天崩了」「是哪个分支合并引起的」「线上/内测包出问题」等模糊 Bug 排查时，优先用 git_archaeology(op='branches', fetch=true) 与 recent_merges / diff_refs / branches_containing 查明根因和污染分支，不要只盯本地当前检出目录盲猜。",
      "查出引入 Bug 的 commit 后，用 branches_containing 核对它污染了哪些活跃分支（如仅 alpha、或同时影响 release 和 dev），据此决定精准的 sourceBranch / targetBranch。",
    ],
    parameters: {
      type: "object",
      properties: {
        op: {
          type: "string",
          enum: ["branches", "recent_merges", "search_commits", "branches_containing", "diff_refs", "blame", "read_at_ref"],
          description: "branches 列分支；recent_merges 查最近合入；search_commits 按关键字找改动提交；branches_containing 查提交已污染哪些分支；diff_refs 对比两分支；blame 按行溯源；read_at_ref 跨分支只读文件。",
        },
        repo: { type: "string", description: "可选：多根目录项目中的目标仓库路径；留空默认当前项目目录。" },
        fetch: { type: "boolean", description: "仅 op=branches 时有效：是否先静默 fetch origin 最新引用。" },
        ref: { type: "string", description: "目标分支或引用（如 origin/dev、origin/alpha、origin/release/4.35、HEAD）。" },
        baseRef: { type: "string", description: "diff_refs 的基线引用。" },
        headRef: { type: "string", description: "diff_refs 的对比目标引用。" },
        commit: { type: "string", description: "branches_containing 要核查的提交 SHA。" },
        query: { type: "string", description: "search_commits 要搜索的代码片段或标识符。" },
        path: { type: "string", description: "仓库内相对路径（文件或子目录）。" },
        since: { type: "string", description: "时间下限，如 '7 days ago' 或 '2026-12-01'。" },
        limit: { type: "number", minimum: 1, maximum: 50, description: "最多返回条数。" },
        startLine: { type: "number", minimum: 1, description: "blame / read_at_ref 起始行号（1-based）。" },
        endLine: { type: "number", minimum: 1, description: "blame / read_at_ref 结束行号（1-based）。" },
      },
      required: ["op"],
      additionalProperties: false,
    },
    defaultActive: true,
    annotations: { readOnlyHint: true },
    async execute(_toolCallId: string, params: unknown, _signal: AbortSignal | undefined, _onUpdate: unknown, ctx: { cwd?: string }) {
      const output = executeGitArchaeology(params as GitArchaeologyParams, ctx?.cwd || process.cwd(), {
        allowFetch: options?.isReadOnly ? !options.isReadOnly() : true,
      })
      return {
        content: [{ type: "text", text: output }],
        details: { op: (params as GitArchaeologyParams).op },
      }
    },
  })
}
