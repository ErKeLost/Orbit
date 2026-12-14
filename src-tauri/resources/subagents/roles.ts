import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, isAbsolute, join, resolve } from "node:path"

export interface SubagentRole {
  name: string
  description: string
  systemPrompt: string
  tools?: string[]
  readonly?: boolean
  model?: string
  thinking?: string
  workspace?: "inherit" | "branch"
  context?: "inherit" | "isolated"
  skills?: string[]
  logo?: string
  source: "builtin" | "workspace" | "global" | "runtime"
  filePath?: string
}

export const READONLY_SUBAGENT_TOOLS = ["read", "grep", "find", "ls", "git_archaeology"] as const

export const BUILTIN_ROLES: readonly SubagentRole[] = [
  {
    name: "research",
    description: "Read-only specialist for codebase exploration, symbol tracing, architecture audits, and documentation lookup.",
    systemPrompt: [
      "You are a read-only research specialist.",
      "- Inspect files, search symbols, and trace call graphs without modifying any repository files.",
      "- Return concrete findings with exact file paths, line numbers, and concise evidence.",
      "- Do not speculate about files you have not read.",
    ].join("\n"),
    tools: [...READONLY_SUBAGENT_TOOLS],
    readonly: true,
    context: "isolated",
    logo: "search-24",
    source: "builtin",
  },
  {
    name: "verifier",
    description: "Verification specialist that inspects diffs, runs tests/typechecks/linters, and verifies acceptance criteria without editing production code.",
    systemPrompt: [
      "You are an independent verification specialist.",
      "- Inspect diffs, run the relevant test/build/typecheck commands, and verify claims against real output.",
      "- Never silently modify source files to mask failures; report concrete pass/fail verdicts with command output and file:line pointers.",
    ].join("\n"),
    tools: ["read", "grep", "find", "ls", "bash", "git_archaeology"],
    readonly: false,
    context: "isolated",
    logo: "shield-checkmark-24",
    source: "builtin",
  },
  {
    name: "self",
    description: "Full-capability clone of the parent agent with the same toolset and workspace access.",
    systemPrompt: "",
    context: "inherit",
    logo: "code-block-24",
    source: "builtin",
  },
]

const ROLE_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/

export function normalizeRoleName(raw: string): string {
  return raw.trim().toLowerCase()
}

export function validateRoleName(raw: string): string | null {
  const name = normalizeRoleName(raw)
  if (!name) return "角色名不能为空"
  if (!ROLE_NAME_RE.test(name)) return `无效的角色名 "${raw}"：只允许小写字母、数字、连字符和下划线`
  return null
}

function unquote(value: string): string {
  const trimmed = value.trim()
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1)
  }
  return trimmed
}

function parseInlineArray(raw: string): string[] {
  const inner = raw.trim().slice(1, -1).trim()
  if (!inner) return []
  return inner
    .split(",")
    .map((item) => unquote(item))
    .filter(Boolean)
}

/**
 * Lightweight YAML frontmatter parser for `.agents/agents/*.md` and `.pi/agents/*.md`.
 * Supports scalar strings, booleans, inline `[a, b]` arrays, and multi-line `- item` lists.
 */
export function parseRoleMarkdown(
  raw: string,
  fallbackName: string,
  source: "workspace" | "global",
  filePath?: string,
): SubagentRole | null {
  const normalized = raw.replace(/\r\n/g, "\n")
  let frontmatter = ""
  let body = normalized
  if (normalized.startsWith("---\n")) {
    const end = normalized.indexOf("\n---", 4)
    if (end !== -1) {
      frontmatter = normalized.slice(4, end)
      body = normalized.slice(end + 4).replace(/^\n+/, "")
    }
  }

  const meta: Record<string, string | boolean | string[]> = {}
  let currentListKey: string | null = null
  for (const rawLine of frontmatter.split("\n")) {
    const line = rawLine.trimEnd()
    if (!line.trim() || line.trim().startsWith("#")) continue
    const listMatch = line.match(/^\s*-\s+(.+)$/)
    if (listMatch && currentListKey) {
      const existing = Array.isArray(meta[currentListKey]) ? (meta[currentListKey] as string[]) : []
      existing.push(unquote(listMatch[1]))
      meta[currentListKey] = existing
      continue
    }
    const kv = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/)
    if (!kv) {
      currentListKey = null
      continue
    }
    const key = kv[1]
    const val = kv[2].trim()
    if (!val) {
      currentListKey = key
      meta[key] = []
      continue
    }
    currentListKey = null
    if (val === "true") meta[key] = true
    else if (val === "false") meta[key] = false
    else if (val.startsWith("[") && val.endsWith("]")) meta[key] = parseInlineArray(val)
    else meta[key] = unquote(val)
  }

  // Respect explicit `subagent: false` (e.g. main-agent-only profiles).
  if (meta.subagent === false) return null

  const name = normalizeRoleName(typeof meta.name === "string" && meta.name ? meta.name : fallbackName)
  if (validateRoleName(name)) return null

  const description = typeof meta.description === "string" ? meta.description.trim() : ""
  const readonly = meta.readonly === true
  const rawTools = Array.isArray(meta.tools) ? meta.tools.map((t) => t.trim()).filter(Boolean) : undefined
  const tools = rawTools && rawTools.length > 0 ? rawTools : readonly ? [...READONLY_SUBAGENT_TOOLS] : undefined
  const model = typeof meta.model === "string" && meta.model.trim() && meta.model.trim() !== "inherit" ? meta.model.trim() : undefined
  const thinking = typeof meta.thinking === "string" && meta.thinking.trim() ? meta.thinking.trim() : undefined
  const workspace = meta.workspace === "branch" || meta.workspace === "inherit" ? meta.workspace : undefined
  const context = meta.context === "isolated" || meta.context === "inherit" ? meta.context : undefined
  const logo = typeof meta.logo === "string" && meta.logo.trim() ? meta.logo.trim() : undefined
  const baseDir = filePath ? dirname(filePath) : undefined
  const skills = Array.isArray(meta.skills)
    ? meta.skills
        .map((entry) => {
          const item = entry.trim()
          if (!item) return ""
          if (item.startsWith("~/")) return join(homedir(), item.slice(2))
          if (isAbsolute(item)) return item
          return baseDir ? resolve(baseDir, item) : item
        })
        .filter(Boolean)
    : undefined

  return {
    name,
    description: description || `Custom subagent role "${name}"`,
    systemPrompt: body.trim(),
    ...(tools ? { tools } : {}),
    ...(readonly ? { readonly } : {}),
    ...(model ? { model } : {}),
    ...(thinking ? { thinking } : {}),
    ...(workspace ? { workspace } : {}),
    ...(context ? { context } : {}),
    ...(skills && skills.length > 0 ? { skills } : {}),
    ...(logo ? { logo } : {}),
    source,
    ...(filePath ? { filePath } : {}),
  }
}

function scanAgentsDir(dir: string, source: "workspace" | "global"): SubagentRole[] {
  if (!existsSync(dir)) return []
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch {
    return []
  }
  const found: SubagentRole[] = []
  for (const name of entries.sort()) {
    const full = join(dir, name)
    let stat
    try {
      stat = statSync(full)
    } catch {
      continue
    }
    if (stat.isFile() && name.endsWith(".md")) {
      try {
        const parsed = parseRoleMarkdown(readFileSync(full, "utf8"), basename(name, ".md"), source, full)
        if (parsed) found.push(parsed)
      } catch {
        // Ignore unreadable role files.
      }
    } else if (stat.isDirectory()) {
      const agentMd = join(full, "agent.md")
      if (existsSync(agentMd)) {
        try {
          const parsed = parseRoleMarkdown(readFileSync(agentMd, "utf8"), name, source, agentMd)
          if (parsed) found.push(parsed)
        } catch {
          // Ignore unreadable role files.
        }
      }
    }
  }
  return found
}

function ancestorDirsToRepoRoot(startDir: string): string[] {
  const dirs: string[] = []
  let current = resolve(startDir)
  for (;;) {
    dirs.push(current)
    if (existsSync(join(current, ".git"))) break
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return dirs
}

function agentDir(): string {
  const env = process.env.PI_CODING_AGENT_DIR?.trim()
  if (env) {
    if (env === "~") return homedir()
    if (env.startsWith("~/") || env.startsWith("~\\")) return join(homedir(), env.slice(2))
    return resolve(env)
  }
  return join(homedir(), ".pi", "agent")
}

/**
 * Discover all subagent roles with AGY-style precedence (highest wins):
 * runtime-defined > workspace (closest dir up to repo root) > global > builtin.
 */
export function discoverRoles(
  cwd?: string,
  extraRoots: readonly string[] = [],
  runtimeRoles: ReadonlyMap<string, SubagentRole> = new Map(),
): SubagentRole[] {
  const byName = new Map<string, SubagentRole>()
  for (const builtin of BUILTIN_ROLES) {
    byName.set(builtin.name, builtin)
  }

  const globalDirs = [
    join(homedir(), ".agents", "agents"),
    join(agentDir(), "agents"),
  ]
  for (const dir of globalDirs) {
    for (const role of scanAgentsDir(dir, "global")) {
      byName.set(role.name, role)
    }
  }

  // Apply extra roots first, then primary cwd ancestors from root down to cwd so closest wins.
  for (const root of extraRoots) {
    for (const rel of [".pi/agents", ".agents/agents"]) {
      for (const role of scanAgentsDir(join(root, rel), "workspace")) {
        byName.set(role.name, role)
      }
    }
  }
  if (cwd) {
    const ancestors = ancestorDirsToRepoRoot(cwd).reverse()
    for (const dir of ancestors) {
      for (const rel of [".pi/agents", ".agents/agents"]) {
        for (const role of scanAgentsDir(join(dir, rel), "workspace")) {
          byName.set(role.name, role)
        }
      }
    }
  }

  for (const [name, role] of runtimeRoles.entries()) {
    byName.set(name, role)
  }

  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name))
}

export function resolveRole(
  name: string,
  cwd?: string,
  extraRoots: readonly string[] = [],
  runtimeRoles: ReadonlyMap<string, SubagentRole> = new Map(),
): SubagentRole | undefined {
  const key = normalizeRoleName(name)
  return discoverRoles(cwd, extraRoots, runtimeRoles).find((role) => role.name === key)
}

export function formatRoleCatalog(roles: readonly SubagentRole[]): string {
  if (roles.length === 0) return ""
  const lines = roles.map((role) => {
    const tags: string[] = []
    if (role.readonly) tags.push("read-only")
    if (role.model) tags.push(`model=${role.model}`)
    if (role.workspace === "branch") tags.push("worktree")
    if (role.tools?.length) tags.push(`tools=${role.tools.join(",")}`)
    const suffix = tags.length ? ` [${tags.join("; ")}]` : ""
    return `- ${role.name}${suffix}: ${role.description}`
  })
  return `Available subagent roles (pass via spawn_agent \`role\`):\n${lines.join("\n")}`
}
