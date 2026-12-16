import { spawnSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent"

export interface HookHandlerSpec {
  type?: "command"
  command: string
  timeout?: number
}

export interface ToolHookGroup {
  matcher?: string
  hooks: HookHandlerSpec[]
}

export interface NamedHookSpec {
  enabled?: boolean
  SessionStart?: HookHandlerSpec[]
  PreInvocation?: HookHandlerSpec[]
  PreToolUse?: ToolHookGroup[]
  PostToolUse?: ToolHookGroup[]
  Stop?: HookHandlerSpec[]
}

export interface LoadedHook {
  name: string
  baseDir: string
  spec: NamedHookSpec
}

const DEFAULT_TIMEOUT_SECS = 30

function expandHome(value: string): string {
  if (value === "~") return homedir()
  if (value.startsWith("~/") || value.startsWith("~\\")) return join(homedir(), value.slice(2))
  return value
}

function agentDir(): string {
  const env = process.env.PI_CODING_AGENT_DIR?.trim()
  if (env) return expandHome(env)
  return join(homedir(), ".pi", "agent")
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

function readHooksFile(filePath: string): LoadedHook[] {
  if (!existsSync(filePath)) return []
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(filePath, "utf8"))
  } catch {
    return []
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return []
  const baseDir = dirname(filePath)
  const hooks: LoadedHook[] = []
  for (const [name, raw] of Object.entries(parsed as Record<string, unknown>)) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue
    const spec = raw as NamedHookSpec
    if (spec.enabled === false) continue
    hooks.push({ name, baseDir, spec })
  }
  return hooks
}

/**
 * Discover and merge `hooks.json` files from global and workspace customization roots.
 * Global hooks run before workspace hooks; disabled entries are skipped.
 */
export function loadHooksConfig(cwd: string): LoadedHook[] {
  const candidates = [
    join(homedir(), ".agents", "hooks.json"),
    join(agentDir(), "hooks.json"),
    ...ancestorDirsToRepoRoot(cwd)
      .reverse()
      .flatMap((dir) => [join(dir, ".pi", "hooks.json"), join(dir, ".agents", "hooks.json")]),
  ]
  const seen = new Set<string>()
  const merged: LoadedHook[] = []
  for (const candidate of candidates) {
    const abs = resolve(candidate)
    if (seen.has(abs)) continue
    seen.add(abs)
    merged.push(...readHooksFile(abs))
  }
  return merged
}

/** AGY-compatible regex tool matcher: `"*"` or `""` matches all tools. */
export function matchesToolMatcher(matcher: string | undefined, toolName: string): boolean {
  const pattern = (matcher ?? "").trim()
  if (!pattern || pattern === "*") return true
  try {
    return new RegExp(`^(?:${pattern})$`).test(toolName)
  } catch {
    return pattern === toolName
  }
}

export function runCommandHook(
  handler: HookHandlerSpec,
  baseDir: string,
  payload: Record<string, unknown>,
): Record<string, unknown> | null {
  if ((handler.type ?? "command") !== "command" || !handler.command?.trim()) return null
  const timeoutMs = Math.max(1, Math.min(300, handler.timeout ?? DEFAULT_TIMEOUT_SECS)) * 1000
  const command = handler.command.replace(/^~(?=[/\\]|$)/, homedir())
  const isWin = process.platform === "win32"
  const shell = isWin ? process.env.COMSPEC || "cmd.exe" : "/bin/sh"
  const args = isWin ? ["/d", "/s", "/c", command] : ["-c", command]
  try {
    const result = spawnSync(shell, args, {
      cwd: baseDir,
      input: JSON.stringify(payload),
      encoding: "utf8",
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer: 2 * 1024 * 1024,
    })
    // User/workspace hooks fail open on non-zero exit, timeout, or malformed JSON.
    if (result.error || result.status !== 0) return null
    const stdout = (result.stdout ?? "").trim()
    if (!stdout) return {}
    const parsed = JSON.parse(stdout) as unknown
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

function extractInjectedSystemMessages(output: Record<string, unknown>): string[] {
  const steps = output.injectSteps
  if (!Array.isArray(steps)) return []
  const texts: string[] = []
  for (const step of steps) {
    if (!step || typeof step !== "object") continue
    const record = step as Record<string, unknown>
    const sys = record.systemMessage
    if (sys && typeof sys === "object" && typeof (sys as { systemMessage?: unknown }).systemMessage === "string") {
      const msg = (sys as { systemMessage: string }).systemMessage.trim()
      if (msg) texts.push(msg)
    } else if (typeof record.userMessage === "string" && record.userMessage.trim()) {
      texts.push(record.userMessage.trim())
    }
  }
  return texts
}

function commonPayload(ctx: Pick<ExtensionContext, "cwd" | "model" | "sessionManager">, eventName: string) {
  return {
    hookEventName: eventName,
    cwd: ctx.cwd,
    workspacePaths: [ctx.cwd],
    transcriptPath: ctx.sessionManager?.getSessionFile?.() ?? "",
    modelName: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "",
  }
}

export function registerLifecycleHooks(pi: ExtensionAPI): void {
  let invocationNum = 0
  let stopContinuationActive = false
  let stopExecutionNum = 0

  pi.on("input", (event) => {
    if (!event.streamingBehavior) {
      invocationNum = 0
      stopContinuationActive = false
      stopExecutionNum = 0
    }
  })

  pi.on("session_start", (_event, ctx) => {
    const hooks = loadHooksConfig(ctx.cwd)
    const injected: string[] = []
    for (const hook of hooks) {
      for (const handler of hook.spec.SessionStart ?? []) {
        const out = runCommandHook(handler, hook.baseDir, commonPayload(ctx, "SessionStart"))
        if (out) injected.push(...extractInjectedSystemMessages(out))
      }
    }
    if (injected.length > 0) {
      pi.sendMessage({
        customType: "orbit-hook-session-start",
        content: [{ type: "text", text: injected.join("\n\n") }],
        display: false,
      })
    }
  })

  pi.on("before_agent_start", (event, ctx) => {
    const hooks = loadHooksConfig(ctx.cwd)
    const injected: string[] = []
    const currentInvocation = invocationNum
    invocationNum += 1
    for (const hook of hooks) {
      for (const handler of hook.spec.PreInvocation ?? []) {
        const out = runCommandHook(handler, hook.baseDir, {
          ...commonPayload(ctx, "PreInvocation"),
          invocationNum: currentInvocation,
        })
        if (out) injected.push(...extractInjectedSystemMessages(out))
      }
    }
    if (injected.length > 0) {
      event.systemPromptOptions.sections.lifecycle_hooks = injected.join("\n\n")
    } else {
      delete event.systemPromptOptions.sections.lifecycle_hooks
    }
  })

  pi.on("tool_call", (event, ctx) => {
    const hooks = loadHooksConfig(ctx.cwd)
    const mutatedKeys: string[] = []
    for (const hook of hooks) {
      for (const group of hook.spec.PreToolUse ?? []) {
        if (!matchesToolMatcher(group.matcher, event.toolName)) continue
        for (const handler of group.hooks ?? []) {
          const out = runCommandHook(handler, hook.baseDir, {
            ...commonPayload(ctx, "PreToolUse"),
            toolCall: {
              id: event.toolCallId,
              name: event.toolName,
              args: event.input,
            },
          })
          if (!out) continue
          if (out.overwrite && typeof out.overwrite === "object" && !Array.isArray(out.overwrite)) {
            const target = event.input as Record<string, unknown>
            for (const [k, v] of Object.entries(out.overwrite as Record<string, unknown>)) {
              target[k] = v
              mutatedKeys.push(k)
            }
          }
          if (out.decision === "deny") {
            const reason = typeof out.reason === "string" && out.reason.trim()
              ? out.reason.trim()
              : `Blocked by PreToolUse hook "${hook.name}"`
            return { block: true, reason }
          }
        }
      }
    }
    if (mutatedKeys.length > 0) {
      ctx.ui.notify(`Hook 改写了 ${event.toolName} 参数：${[...new Set(mutatedKeys)].join(", ")}`, "info")
    }
    return undefined
  })

  pi.on("tool_result", (event, ctx) => {
    const hooks = loadHooksConfig(ctx.cwd)
    let overwritten: string | undefined
    for (const hook of hooks) {
      for (const group of hook.spec.PostToolUse ?? []) {
        if (!matchesToolMatcher(group.matcher, event.toolName)) continue
        for (const handler of group.hooks ?? []) {
          const out = runCommandHook(handler, hook.baseDir, {
            ...commonPayload(ctx, "PostToolUse"),
            toolCall: {
              id: event.toolCallId,
              name: event.toolName,
              args: event.input,
            },
            ...(event.isError ? { error: "tool failed" } : {}),
          })
          if (out && typeof out.overwriteResult === "string") {
            overwritten = out.overwriteResult
          }
        }
      }
    }
    if (overwritten !== undefined) {
      return { content: [{ type: "text", text: overwritten }] }
    }
    return undefined
  })

  pi.on("agent_before_settle", (event, ctx) => {
    if (event.outcome === "aborted") return undefined
    const hooks = loadHooksConfig(ctx.cwd)
    const reasons: string[] = []
    for (const hook of hooks) {
      for (const handler of hook.spec.Stop ?? []) {
        const out = runCommandHook(handler, hook.baseDir, {
          ...commonPayload(ctx, "Stop"),
          executionNum: stopExecutionNum,
          terminationReason: event.outcome === "error" ? "ERROR" : "NO_TOOL_CALL",
          fullyIdle: true,
          continuationActive: stopContinuationActive,
          continuation_active: stopContinuationActive,
        })
        if (out?.decision === "continue") {
          reasons.push(
            typeof out.reason === "string" && out.reason.trim()
              ? out.reason.trim()
              : `Hook "${hook.name}" requested continuation.`,
          )
        }
      }
    }
    if (reasons.length > 0) {
      stopContinuationActive = true
      stopExecutionNum += 1
      return {
        continue: true,
        entries: [
          ...event.entries,
          {
            type: "custom_message",
            customType: "orbit-hook-stop-continue",
            content: [{ type: "text", text: `<hook_stop_continue>\n${reasons.join("\n")}\n</hook_stop_continue>` }],
            display: false,
          },
        ],
      }
    }
    return undefined
  })
}
