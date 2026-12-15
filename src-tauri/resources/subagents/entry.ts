import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"
import { registerSubagentTools, SUBAGENT_TOOL_NAMES } from "./index.ts"
import { READONLY_SUBAGENT_TOOLS } from "./roles.ts"
import { enableFastSearchTools, FAST_SEARCH_GUIDELINE } from "../search-tools.ts"
import { CURRENT_DATE_SECTION, currentDateSection } from "../current-date.ts"
import { applyRequestBudget, resolveRequestBudgetSettings, type BudgetMessage } from "../request-budget.ts"
import { extraRoots, readRootContext, workspacePrompt } from "../workspace.ts"
import { registerGitArchaeology } from "../git-archaeology.ts"
import { registerShadowCheckpoint } from "../shadow-checkpoint.ts"

export interface ChildAgentConfig {
  role?: string
  systemPrompt?: string
  allowedTools?: string[]
  readonly?: boolean
  extraRoots?: string[]
  skills?: string[]
  worktreeBranch?: string
  worktreePath?: string
}

function loadChildConfig(): ChildAgentConfig {
  const file = process.env.PI_GUI_AGENT_CONFIG_FILE?.trim()
  if (file && existsSync(file)) {
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown
      if (parsed && typeof parsed === "object") return parsed as ChildAgentConfig
    } catch {
      // Ignore malformed config file.
    }
  }
  const inline = process.env.PI_GUI_AGENT_CONFIG?.trim()
  if (inline) {
    try {
      const parsed = JSON.parse(inline) as unknown
      if (parsed && typeof parsed === "object") return parsed as ChildAgentConfig
    } catch {
      // Ignore malformed inline config.
    }
  }
  return {}
}

function readJsonFile(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"))
  } catch {
    return null
  }
}

const AGENT_DIR = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi/agent")
const REQUEST_BUDGET_CONFIG_PATH = join(AGENT_DIR, "request-budget.json")

/** Child agent extension: inherits core Orbit runtime capabilities plus role boundaries. */
export default function (pi: ExtensionAPI): void {
  const config = loadChildConfig()
  const allowSet = config.allowedTools?.length ? new Set(config.allowedTools) : null
  const readonlySet = new Set<string>(READONLY_SUBAGENT_TOOLS)
  const canDelegate = !config.readonly && (!allowSet || SUBAGENT_TOOL_NAMES.some((name) => allowSet.has(name)))

  if (canDelegate) {
    registerSubagentTools(pi)
  }
  registerGitArchaeology(pi)
  // Every child worker shares the workspace coordinator with the parent: a
  // sub-agent started in the same workspace (or resumed via followup_task /
  // send_message) acquires and releases the same write lock when it edits.
  registerShadowCheckpoint(pi)

  pi.on("session_start", () => {
    enableFastSearchTools(pi)
    if (allowSet || config.readonly) {
      const all = pi.getAllTools().map((tool) => tool.name)
      const filtered = all.filter((name) => {
        if (config.readonly && !readonlySet.has(name)) return false
        if (allowSet && !allowSet.has(name)) return false
        return true
      })
      pi.setActiveTools(filtered)
    }
  })

  if (config.readonly || allowSet) {
    pi.on("tool_call", (event) => {
      const name = event.toolName
      if (config.readonly && !readonlySet.has(name)) {
        return {
          block: true,
          reason: `子 agent 角色「${config.role ?? "readonly"}」为只读模式，禁止调用 ${name}。仅允许：${[...readonlySet].join(", ")}。`,
        }
      }
      if (allowSet && !allowSet.has(name)) {
        return {
          block: true,
          reason: `子 agent 角色「${config.role ?? "custom"}」未授权工具 ${name}。已授权工具：${[...allowSet].join(", ")}。`,
        }
      }
      return undefined
    })
  }

  pi.on("resources_discover", () => {
    const roots = config.extraRoots ?? []
    const skillPaths = [
      ...roots.flatMap((root) => [join(root, ".pi/skills"), join(root, ".agents/skills")]),
      ...(config.skills ?? []),
    ]
    return skillPaths.length > 0 ? { skillPaths } : undefined
  })

  pi.on("context", (event, ctx) => {
    const settings = resolveRequestBudgetSettings(
      readJsonFile(REQUEST_BUDGET_CONFIG_PATH),
      ctx.model?.inputLimits?.maxRequestBytes,
    )
    const result = applyRequestBudget(event.messages as unknown as BudgetMessage[], settings)
    return result.dropped ? { messages: result.messages as unknown as typeof event.messages } : undefined
  })

  pi.on("before_agent_start", (event, ctx) => {
    const lines = event.systemPromptOptions.promptGuidelines
    if (!lines.includes(FAST_SEARCH_GUIDELINE)) lines.push(FAST_SEARCH_GUIDELINE)
    event.systemPromptOptions.sections = {
      ...event.systemPromptOptions.sections,
      [CURRENT_DATE_SECTION]: currentDateSection(),
    }

    const extraSections: string[] = []
    if (config.extraRoots?.length) {
      const extras = extraRoots(ctx.cwd, config.extraRoots)
      const ws = workspacePrompt(
        ctx.cwd,
        extras,
        extras.flatMap((root) => {
          const text = readRootContext(root)
          return text ? [{ root, text }] : []
        }),
      )
      if (ws) extraSections.push(ws)
    }

    if (config.worktreeBranch && config.worktreePath) {
      extraSections.push(
        [
          "<isolated_worktree>",
          `You are working inside an isolated Git worktree at ${config.worktreePath} on branch ${config.worktreeBranch}.`,
          "Your edits do not collide with the parent agent or sibling workers. Leave clean, verified changes (or commits on this branch) and summarize changed files in your final answer.",
          "</isolated_worktree>",
        ].join("\n"),
      )
    }

    if (config.systemPrompt?.trim()) {
      extraSections.push(`<subagent_role name="${config.role ?? "custom"}">\n${config.systemPrompt.trim()}\n</subagent_role>`)
    }

    if (extraSections.length > 0) {
      return { systemPrompt: `${event.systemPrompt}\n\n${extraSections.join("\n\n")}` }
    }
    return undefined
  })
}
