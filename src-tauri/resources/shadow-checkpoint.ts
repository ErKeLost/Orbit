/**
 * Iteration-level shadow Git checkpoints and workspace write ownership.
 *
 * Locking is intentionally NOT per tool call: parallel tool calls in one Pi
 * iteration share the same iteration ownership and execute concurrently. The
 * lock is acquired before the first potentially mutating tool in an iteration
 * and released after the `turn_end` checkpoint capture.
 *
 * `turn_end` is Pi's awaited boundary: tool results are already persisted and
 * the next LLM inference cannot start until this handler returns. Capture runs
 * modulo the Host coordinator (Rust) over a loopback token-authenticated IPC
 * channel; the Host does the synchronous `git add -A` / `write-tree` and writes
 * a durable journal entry before we release the lock. Commit creation happens
 * afterwards in the Host background finalizer.
 */

import net from "node:net"
import os from "node:os"
import path from "node:path"
import { existsSync, readFileSync } from "node:fs"
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent"
import { storedRoots } from "./workspace.ts"

function ipcPort(): number {
  return Number(process.env.ORBIT_SHADOW_IPC_PORT ?? "")
}

function ipcToken(): string {
  return process.env.ORBIT_SHADOW_IPC_TOKEN ?? ""
}

function connectionId(): string {
  return process.env.ORBIT_SHADOW_CONNECTION_ID ?? ""
}

const V3_SESSION_ID = process.env.ORBIT_SHADOW_V3_SESSION_ID ?? ""
const V3_MAX_CONFLICT_ATTEMPTS = 3
const V3_ROOT_REWRITES: Array<[string, string]> = (() => {
  try {
    const raw = JSON.parse(process.env.ORBIT_SHADOW_V3_ROOT_MAP ?? "{}") as Record<string, unknown>
    return Object.entries(raw)
      .filter((entry): entry is [string, string] => typeof entry[1] === "string" && entry[0].length > 1)
      .map(([from, to]) => [from.replace(/\\/g, "/"), to.replace(/\\/g, "/")] as [string, string])
      .sort((a, b) => b[0].length - a[0].length)
  } catch {
    return []
  }
})()
function rewriteV3Paths(value: unknown): unknown {
  if (!V3_ROOT_REWRITES.length) return value
  if (typeof value === "string") {
    let next = value
    for (const [from, to] of V3_ROOT_REWRITES) { if (next.includes(from)) next = next.split(from).join(to) }
    return next
  }
  if (Array.isArray(value)) return value.map(rewriteV3Paths)
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value)) out[key] = rewriteV3Paths(item)
    return out
  }
  return value
}

/** Tools that cannot write the workspace. Unknown/custom tools are conservative. */
const READ_ONLY_TOOLS = new Set([
  "read",
  "grep",
  "find",
  "ls",
  "git_archaeology",
  "question",
  "web_search",
])

/**
 * Delegation tools only start or message other agents; the child worker loads
 * this same extension through subagents/entry.ts, so the child itself takes the
 * workspace lock when it writes. Holding the parent lock here would make a
 * child's own write fail with WORKSPACE_BUSY while the parent waits for it.
 */
const DELEGATION_TOOLS = new Set([
  "spawn_agent",
  "define_subagent",
  "send_message",
  "followup_task",
  "wait_agent",
  "interrupt_agent",
  "list_agents",
  "run_workflow",
])

type Owner = {
  workspaceId: string
  sessionId: string
  runId: string
  iterationId: string
  acquiredAt: number
}

type LockInfo = {
  workspaceId: string
  owner: Owner
  roots: string[]
}

type RpcReply = {
  ok: boolean
  result?: unknown
  code?: string
  message?: string
}

type AcquireResult = {
  ok: boolean
  workspaceId?: string
  roots?: string[]
  owner?: Owner
  holder?: Owner
  code?: string
  message?: string
}

function ipcEnabled(): boolean {
  const port = ipcPort()
  return Number.isFinite(port) && port > 0 && ipcToken().length > 0
}

const SHADOW_IPC_TIMEOUT_MS = 5_000

function normalizeRootForCompare(dir: string): string {
  return path.resolve(dir).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase()
}

/**
 * Skip shadow-git snapshots on the user's home directory, filesystem root, or
 * broad OS user folders (`Desktop`, `Downloads`, `Documents`, `Library`):
 * snapshotting them copies gigabytes and blocks tool execution & mid-turn
 * steering delivery.
 */
export function isUnsupportedShadowRoot(dir: string): boolean {
  if (!dir.trim()) return true
  const resolved = path.resolve(dir)
  if (path.dirname(resolved) === resolved) return true
  const norm = normalizeRootForCompare(resolved)
  const home = normalizeRootForCompare(os.homedir())
  if (home && (norm === home || home.startsWith(`${norm}/`))) return true
  if (home) {
    for (const broad of ["desktop", "documents", "downloads", "library", "pictures", "movies", "music"]) {
      if (norm === `${home}/${broad}`) return true
    }
  }
  return false
}

function callHost(payload: Record<string, unknown>, timeoutMs = SHADOW_IPC_TIMEOUT_MS): Promise<RpcReply> {
  if (!ipcEnabled()) return Promise.resolve({ ok: false, code: "IPC_DISABLED", message: "shadow IPC disabled" })
  const port = ipcPort()
  const token = ipcToken()
  return new Promise((resolve) => {
    let settled = false
    let buffer = ""
    const finish = (reply: RpcReply) => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(reply)
    }
    const socket = net.createConnection({ host: "127.0.0.1", port }, () => {
      socket.write(`${JSON.stringify({ token, ...payload })}\n`)
    })
    socket.setEncoding("utf8")
    socket.setTimeout(timeoutMs, () => finish({ ok: false, code: "IPC_TIMEOUT", message: "shadow IPC timed out" }))
    socket.on("data", (chunk: string) => {
      buffer += chunk
      const newline = buffer.indexOf("\n")
      if (newline < 0) return
      const line = buffer.slice(0, newline).trim()
      try {
        finish(JSON.parse(line) as RpcReply)
      } catch {
        finish({ ok: false, code: "IPC_BAD_RESPONSE", message: "invalid shadow IPC response" })
      }
    })
    socket.on("error", (error: Error) => finish({ ok: false, code: "IPC_ERROR", message: error.message }))
    socket.on("close", () => {
      if (!settled) finish({ ok: false, code: "IPC_CLOSED", message: "shadow IPC connection closed" })
    })
  })
}

/** Sub-agent workers receive attached roots in their child config env. */
function childConfigExtraRoots(): string[] {
  const parse = (raw: string | undefined): string[] => {
    if (!raw) return []
    try {
      const value = JSON.parse(raw) as { extraRoots?: unknown }
      return Array.isArray(value.extraRoots)
        ? value.extraRoots.filter((root): root is string => typeof root === "string" && root.trim().length > 0)
        : []
    } catch {
      return []
    }
  }
  const file = process.env.PI_GUI_AGENT_CONFIG_FILE?.trim()
  if (file && existsSync(file)) {
    try {
      const roots = parse(readFileSync(file, "utf8"))
      if (roots.length) return roots
    } catch {
      /* ignore malformed child config */
    }
  }
  return parse(process.env.PI_GUI_AGENT_CONFIG)
}

function workspaceRoots(ctx: ExtensionContext): string[] {
  const extras = [...storedRoots(ctx.sessionManager.getEntries(), ctx.cwd), ...childConfigExtraRoots()]
  const seen = new Set<string>()
  return [ctx.cwd, ...extras].filter((root) => {
    const key = root.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase()
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

export function toolNeedsWorkspaceWriteLock(event: { toolName: string; input?: unknown }): boolean {
  if (READ_ONLY_TOOLS.has(event.toolName)) return false
  if (DELEGATION_TOOLS.has(event.toolName)) return false
  return true
}

const isMutatingTool = toolNeedsWorkspaceWriteLock

export function registerShadowCheckpoint(pi: ExtensionAPI): void {
  let sessionId = ""
  let runCounter = 0
  let runId = ""
  let iterationId = ""
  let currentTurnIndex = 0
  let lock: LockInfo | null = null
  let gitUnavailable = false
  let loggedIpcError = false
  let v3RunId = ""
  let v3ConflictRunId = ""
  let v3ConflictContinuation = false

  const resetIteration = () => {
    currentTurnIndex = 0
    iterationId = ""
    lock = null
  }

  const releaseLock = async (reason: string) => {
    const held = lock
    if (!held) return
    lock = null
    try {
      const reply = await callHost({ op: "lock.release", owner: held.owner })
      if (!reply.ok) console.error(`[orbit-shadow] release (${reason}) failed: ${reply.code ?? ""} ${reply.message ?? ""}`)
    } catch (error) {
      console.error(`[orbit-shadow] release (${reason}) failed: ${String(error)}`)
    }
  }

  const reportDiagnostic = (ctx: ExtensionContext, payload: Record<string, unknown>) => {
    try {
      ctx.ui.setStatus("gui-shadow-checkpoint", JSON.stringify(payload))
    } catch {
      /* stale extension context after session replacement */
    }
  }

  pi.on("session_start", (_event, ctx) => {
    sessionId = ctx.sessionManager.getSessionId()
    resetIteration()
    runId = ""
    gitUnavailable = false
  })

  pi.on("before_agent_start", (event) => {
    if (event.messageType === "custom" && (event.message as { customType?: string }).customType === "orbit-merge-conflict") {
      v3ConflictContinuation = true
    }
  })

  pi.on("agent_start", async (_event, ctx) => {
    sessionId = ctx.sessionManager.getSessionId()
    await releaseLock("agent_start")
    if (V3_SESSION_ID) {
      if (v3ConflictContinuation && v3ConflictRunId) {
        runId = v3ConflictRunId
        v3ConflictContinuation = false
      } else {
        runCounter += 1
        runId = `${V3_SESSION_ID}:${Date.now()}:${runCounter}`
      }
      v3RunId = runId
      iterationId = ""
      currentTurnIndex = 0
      gitUnavailable = false
      const reply = await callHost({ op: "v3.run.begin", sessionId: V3_SESSION_ID, runId })
      if (!reply.ok) console.error(`[orbit-shadow-v3] begin run failed: ${reply.code ?? ""} ${reply.message ?? ""}`)
      return
    }
    runCounter += 1
    runId = `${sessionId}:${Date.now()}:${runCounter}`
    iterationId = ""
    currentTurnIndex = 0
    gitUnavailable = false
    try {
      ctx.ui.setStatus("gui-workspace-busy", undefined)
    } catch {
      /* stale extension context after session replacement */
    }
  })

  pi.on("turn_start", async (event) => {
    await releaseLock("turn_start")
    currentTurnIndex = event.turnIndex
    iterationId = `${runId || sessionId}:${event.turnIndex}`
  })

  pi.on("tool_call", async (event, ctx) => {
    if (V3_SESSION_ID) {
      if (V3_ROOT_REWRITES.length && event.input && typeof event.input === "object") {
        const rewritten = rewriteV3Paths(event.input) as Record<string, unknown>
        for (const key of Object.keys(event.input)) delete (event.input as Record<string, unknown>)[key]
        Object.assign(event.input, rewritten)
      }
      return undefined
    }
    if (!ipcEnabled() || gitUnavailable) return undefined
    if (!sessionId) sessionId = ctx.sessionManager.getSessionId()
    if (!runId) runId = `${sessionId}:bootstrap`
    if (!iterationId) iterationId = `${runId}:${currentTurnIndex}`

    if (!isMutatingTool({ toolName: event.toolName, input: event.input })) return undefined
    if (lock && lock.owner.iterationId === iterationId) return undefined

    const roots = workspaceRoots(ctx)
    if (roots.some(isUnsupportedShadowRoot)) {
      gitUnavailable = true
      return undefined
    }
    const reply = await callHost({
      op: "lock.acquire",
      roots,
      cwd: ctx.cwd,
      sessionId,
      runId,
      iterationId,
      connectionId: connectionId() || undefined,
    })
    if (!reply.ok || !reply.result) {
      if (reply.code !== "IPC_DISABLED" && !loggedIpcError) {
        loggedIpcError = true
        console.error(`[orbit-shadow] lock acquire IPC failed: ${reply.code ?? ""} ${reply.message ?? ""}`)
      }
      return undefined
    }
    const result = reply.result as AcquireResult
    if (!result.ok) {
      if (result.code === "WORKSPACE_BUSY") {
        // Orbit supports running multiple sessions concurrently in the same workspace.
        // Shadow Git checkpointing is strictly observational: when another session holds
        // the snapshot lease, gracefully skip checkpoint capture for this iteration instead
        // of blocking tool execution or aborting the user's run.
        reportDiagnostic(ctx, {
          status: "concurrent_skipped",
          workspaceId: result.workspaceId ?? null,
          holder: result.holder ?? null,
        })
        return undefined
      }
      console.error(`[orbit-shadow] lock acquire rejected: ${result.code ?? ""} ${result.message ?? ""}`)
      return undefined
    }

    if (!result.workspaceId || !result.owner) return undefined
    lock = {
      workspaceId: result.workspaceId,
      owner: result.owner,
      roots: result.roots ?? roots,
    }

    // Baseline must exist before the first mutating tool executes. We already
    // hold the workspace lock, so this capture is coordinated and synchronous.
    const baseline = await callHost({ op: "baseline.ensure", roots, owner: lock.owner })
    if (!baseline.ok) {
      if (baseline.code === "GIT_UNAVAILABLE" || baseline.code === "UNSUPPORTED_ROOT" || baseline.code === "CAPTURE_TIMEOUT" || baseline.code === "IPC_TIMEOUT") {
        gitUnavailable = true
        await releaseLock(`baseline_${baseline.code.toLowerCase()}`)
      } else {
        console.error(`[orbit-shadow] baseline failed: ${baseline.code ?? ""} ${baseline.message ?? ""}`)
        reportDiagnostic(ctx, { status: "baseline_failed", error: baseline.message ?? baseline.code ?? "baseline failed" })
      }
    }
    return undefined
  })

  pi.on("turn_end", async (event, ctx) => {
    if (V3_SESSION_ID) {
      if (!v3RunId) return
      const reply = await callHost({
        op: "v3.checkpoint",
        sessionId: V3_SESSION_ID,
        runId: v3RunId,
        iterationId: iterationId || `${v3RunId}:${event.turnIndex}`,
        messageId: event.messageEntryId,
      })
      if (!reply.ok) {
        console.error(`[orbit-shadow-v3] checkpoint failed: ${reply.code ?? ""} ${reply.message ?? ""}`)
        reportDiagnostic(ctx, { status: "checkpoint_failed", error: reply.message ?? reply.code ?? "checkpoint failed" })
      } else if (reply.result) {
        const cp = reply.result as { checkpointId?: string; iterationId?: string }
        reportDiagnostic(ctx, { status: "checkpointed", checkpointId: cp.checkpointId ?? null, iterationId: cp.iterationId ?? null })
      }
      return
    }
    const held = lock
    if (!held || held.owner.iterationId !== iterationId) return
    try {
      if (!gitUnavailable) {
        const reply = await callHost({
          op: "checkpoint.capture",
          roots: held.roots,
          owner: held.owner,
          messageId: event.messageEntryId,
          toolResultEntryIds: event.toolResultEntryIds,
          turnIndex: event.turnIndex,
          outcome: event.outcome,
          timestamp: Date.now(),
        })
        if (!reply.ok) {
          if (reply.code === "GIT_UNAVAILABLE" || reply.code === "UNSUPPORTED_ROOT" || reply.code === "CAPTURE_TIMEOUT" || reply.code === "IPC_TIMEOUT") {
            gitUnavailable = true
            reportDiagnostic(ctx, { status: reply.code.toLowerCase() })
          } else {
            console.error(`[orbit-shadow] capture failed: ${reply.code ?? ""} ${reply.message ?? ""}`)
            reportDiagnostic(ctx, { status: "capture_failed", error: reply.message ?? reply.code ?? "capture failed" })
          }
        } else if (reply.result) {
          const checkpoint = reply.result as { id?: string; status?: string }
          reportDiagnostic(ctx, { status: checkpoint.status ?? "captured", checkpointId: checkpoint.id ?? null })
        }
      }
    } catch (error) {
      console.error(`[orbit-shadow] capture threw: ${String(error)}`)
      reportDiagnostic(ctx, { status: "capture_failed", error: String(error) })
    } finally {
      await releaseLock("turn_end")
    }
  })

  const cleanup = async (reason: string) => {
    await releaseLock(reason)
  }
  pi.on("agent_end", async () => cleanup("agent_end"))
  pi.on("agent_settled", async (event, ctx) => {
    await cleanup("agent_settled")
    if (!V3_SESSION_ID || !v3RunId) return
    if ((event as { aborted?: boolean }).aborted) {
      const reply = await callHost({ op: "v3.run.cancel", sessionId: V3_SESSION_ID, runId: v3RunId })
      if (!reply.ok) console.error(`[orbit-shadow-v3] cancel run failed: ${reply.message ?? reply.code ?? ""}`)
      return
    }
    const reply = await callHost({
      op: "v3.run.finish",
      sessionId: V3_SESSION_ID,
      runId: v3RunId,
      maxAttempts: V3_MAX_CONFLICT_ATTEMPTS,
    })
    if (!reply.ok) {
      console.error(`[orbit-shadow-v3] finish run failed: ${reply.message ?? reply.code ?? ""}`)
      reportDiagnostic(ctx, { status: "merge_failed", error: reply.message ?? reply.code ?? "merge failed" })
      return
    }
    const outcome = reply.result as { status?: string; message?: string; conflictFiles?: string[]; attempts?: number }
    if (outcome.status === "conflict" && outcome.message) {
      v3ConflictRunId = v3RunId
      v3ConflictContinuation = true
      reportDiagnostic(ctx, { status: "conflict_resolving", conflictFiles: outcome.conflictFiles ?? [], attempts: outcome.attempts ?? 1 })
      try {
        pi.sendMessage(
          { customType: "orbit-merge-conflict", content: outcome.message, display: true, details: { runId: v3RunId, conflictFiles: outcome.conflictFiles ?? [] } },
          { triggerTurn: true, deliverAs: "followUp" },
        )
      } catch (error) {
        console.error(`[orbit-shadow-v3] inject conflict message failed: ${String(error)}`)
      }
      return
    }
    reportDiagnostic(ctx, { status: outcome.status ?? "completed", merged: true, synced: outcome.status === "completed" })
  })
  pi.on("session_shutdown", async () => cleanup("session_shutdown"))
}
