import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent"
import { mapV3Path, type V3RootMap } from "./shadow-v3-paths.ts"

function executionRoots(entries: WorkspaceEntry[], cwd: string): string[] {
  let mapping: V3RootMap = []
  if (process.env.ORBIT_SHADOW_V3_SESSION_ID) {
    const raw = JSON.parse(process.env.ORBIT_SHADOW_V3_ROOT_MAP ?? "{}") as Record<string, string>
    mapping = Object.entries(raw)
  }
  return extraRoots(cwd, [
    ...storedRoots(entries, cwd).map(root => mapV3Path(root, cwd, mapping)),
    ...mapping.map(([, destination]) => destination),
  ])
}

export const WORKSPACE_TYPE = "pi-gui-workspace"
export const WORKSPACE_STATUS = "gui-workspace"
const CONTEXT_FILES = ["AGENTS.override.md", "AGENTS.md", "CLAUDE.md"]

type WorkspaceEntry = { type: string; customType?: string; data?: unknown }

function rootsFromData(data: unknown): string[] {
  if (!data || typeof data !== "object") return []
  const roots = (data as { roots?: unknown }).roots
  return Array.isArray(roots) ? roots.filter((item): item is string => typeof item === "string") : []
}

function rootKey(value: string): string {
  const normalized = value.replace(/\\/g, "/").replace(/\/+$/, "") || "/"
  if (/^[A-Za-z]:$/.test(normalized)) return `${normalized.toLowerCase()}/`
  return normalized.replace(/^[A-Za-z]:(?=\/)/, (drive) => drive.toLowerCase())
}

function trimRoot(value: string): string {
  if (/^[A-Za-z]:[\\/]+$/.test(value)) {
    return `${value.slice(0, 2)}${value.includes("\\") ? "\\" : "/"}`
  }
  return value.replace(/[\\/]+$/, "") || "/"
}

export function extraRoots(cwd: string, roots: string[]): string[] {
  const seen = new Set([rootKey(cwd)])
  return roots.flatMap((root) => {
    const key = rootKey(root)
    if (seen.has(key)) return []
    seen.add(key)
    return [trimRoot(root)]
  })
}

export function storedRoots(entries: WorkspaceEntry[], cwd: string): string[] {
  const entry = entries.findLast((item) => item.type === "custom" && item.customType === WORKSPACE_TYPE)
  return extraRoots(cwd, rootsFromData(entry?.data))
}

export function readRootContext(root: string): string | undefined {
  const path = CONTEXT_FILES.map((name) => join(root, name)).find(existsSync)
  return path ? readFileSync(path, "utf8") : undefined
}

export function workspacePrompt(cwd: string, extras: string[], contexts: { root: string; text: string }[]): string | undefined {
  if (!extras.length) return
  const listing = [cwd, ...extras].map((root) => `- ${root}`).join("\n")
  const files = contexts.map(({ root, text }) => `<root path="${root}">\n${text}\n</root>`).join("\n\n")
  return [
    "Session home (process cwd): " + cwd,
    "Attached roots:",
    listing,
    "Use absolute paths. Relative paths resolve to the session home.",
    ...(files ? ["", files] : []),
  ].join("\n")
}

function publish(ctx: Pick<ExtensionContext, "cwd" | "sessionManager" | "ui">) {
  const roots = executionRoots(ctx.sessionManager.getEntries(), ctx.cwd)
  ctx.ui.setStatus(WORKSPACE_STATUS, JSON.stringify({ roots }))
}

export function registerWorkspace(pi: ExtensionAPI): void {
  pi.registerCommand("gui-workspace-set", {
    description: "GUI: attach extra project roots to this session",
    handler: async (args, ctx) => {
      const input = JSON.parse(args) as { roots?: unknown }
      if (!Array.isArray(input.roots) || input.roots.some(root => typeof root !== "string")) throw new Error("Expected roots array")
      const roots = extraRoots(ctx.cwd, input.roots)
      const current = storedRoots(ctx.sessionManager.getEntries(), ctx.cwd)
      if (roots.length !== current.length || roots.some((root, index) => root !== current[index])) pi.appendEntry(WORKSPACE_TYPE, { roots })
      ctx.ui.setStatus(WORKSPACE_STATUS, JSON.stringify({ roots }))
    },
  })
  pi.on("session_start", (_event, ctx) => publish(ctx))
  pi.on("resources_discover", (_event, ctx) => {
    const extras = executionRoots(ctx.sessionManager.getEntries(), ctx.cwd)
    if (!extras.length) return
    return { skillPaths: extras.flatMap((root) => [join(root, ".pi/skills"), join(root, ".agents/skills")]) }
  })
  pi.on("before_agent_start", (event, ctx) => {
    const extras = executionRoots(ctx.sessionManager.getEntries(), ctx.cwd)
    const prompt = workspacePrompt(
      ctx.cwd,
      extras,
      extras.flatMap((root) => {
        const text = readRootContext(root)
        return text ? [{ root, text }] : []
      }),
    )
    if (!prompt) {
      delete event.systemPromptOptions.sections.attached_roots
      return
    }
    event.systemPromptOptions.sections.attached_roots = prompt
  })
}
