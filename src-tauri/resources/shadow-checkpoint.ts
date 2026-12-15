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
import { existsSync, readFileSync } from "node:fs"
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent"
import { storedRoots } from "./workspace.ts"

const IPC_PORT = Number(process.env.ORBIT_SHADOW_IPC_PORT ?? "")
const IPC_TOKEN = process.env.ORBIT_SHADOW_IPC_TOKEN ?? ""
const CONNECTION_ID = process.env.ORBIT_SHADOW_CONNECTION_ID ?? ""

const WORKSPACE_BUSY_MESSAGE =
  "The workspace is currently being modified by another agent. Please try again shortly."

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
  return Number.isFinite(IPC_PORT) && IPC_PORT > 0 && IPC_TOKEN.length > 0
}

function callHost(payload: Record<string, unknown>, timeoutMs = 120_000): Promise<RpcReply> {
  if (!ipcEnabled()) return Promise.resolve({ ok: false, code: "IPC_DISABLED", message: "shadow IPC disabled" })
  return new Promise((resolve) => {
    let settled = false
    let buffer = ""
    const finish = (reply: RpcReply) => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(reply)
    }
    const socket = net.createConnection({ host: "127.0.0.1", port: IPC_PORT }, () => {
      socket.write(`${JSON.stringify({ token: IPC_TOKEN, ...payload })}\n`)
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

function busyError(message: string): string {
  return JSON.stringify({ code: "WORKSPACE_BUSY", message, retryable: true })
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
  let blockedIteration: string | null = null
  let blockedRun: string | null = null
  let blockedMessage = ""
  let notifiedBlocked = new Set<string>()
  let gitUnavailable = false
  let loggedIpcError = false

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
    blockedIteration = null
    blockedRun = null
    notifiedBlocked = new Set()
    gitUnavailable = false
  })

  pi.on("agent_start", async (_event, ctx) => {
    sessionId = ctx.sessionManager.getSessionId()
    await releaseLock("agent_start")
    runCounter += 1
    runId = `${sessionId}:${Date.now()}:${runCounter}`
    iterationId = ""
    currentTurnIndex = 0
    blockedIteration = null
    blockedRun = null
    blockedMessage = ""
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
    if (!ipcEnabled()) return undefined
    if (!sessionId) sessionId = ctx.sessionManager.getSessionId()
    if (!runId) runId = `${sessionId}:bootstrap`
    if (!iterationId) iterationId = `${runId}:${currentTurnIndex}`

    if (blockedRun === runId || blockedIteration === iterationId) {
      return { block: true, reason: busyError(blockedMessage || WORKSPACE_BUSY_MESSAGE) }
    }

    if (!isMutatingTool({ toolName: event.toolName, input: event.input })) return undefined
    if (lock && lock.owner.iterationId === iterationId) return undefined

    const roots = workspaceRoots(ctx)
    const reply = await callHost({
      op: "lock.acquire",
      roots,
      cwd: ctx.cwd,
      sessionId,
      runId,
      iterationId,
      connectionId: CONNECTION_ID || undefined,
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
        blockedIteration = iterationId
        blockedRun = runId
        blockedMessage = result.message || WORKSPACE_BUSY_MESSAGE
        if (!notifiedBlocked.has(iterationId)) {
          notifiedBlocked.add(iterationId)
          try {
            ctx.ui.notify("WORKSPACE_BUSY：当前工作区被其他 Session 占用，本轮运行已终止，请稍后重试。", "warning")
            ctx.ui.setStatus(
              "gui-workspace-busy",
              JSON.stringify({
                code: "WORKSPACE_BUSY",
                message: blockedMessage,
                retryable: true,
                workspaceId: result.workspaceId ?? null,
                holder: result.holder ?? null,
              }),
            )
          } catch {
            /* ignore stale context */
          }
        }
        // Reject this call and abort the current run, never the session/process.
        ctx.abort()
        return { block: true, reason: busyError(blockedMessage) }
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
      if (baseline.code === "GIT_UNAVAILABLE") {
        gitUnavailable = true
      } else {
        console.error(`[orbit-shadow] baseline failed: ${baseline.code ?? ""} ${baseline.message ?? ""}`)
        reportDiagnostic(ctx, { status: "baseline_failed", error: baseline.message ?? baseline.code ?? "baseline failed" })
      }
    }
    return undefined
  })

  pi.on("turn_end", async (event, ctx) => {
    if (blockedRun === runId || blockedIteration === iterationId) return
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
          if (reply.code === "GIT_UNAVAILABLE") {
            gitUnavailable = true
            reportDiagnostic(ctx, { status: "git_unavailable" })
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
    blockedIteration = null
    blockedRun = null
    notifiedBlocked = new Set()
  }
  pi.on("agent_end", async () => cleanup("agent_end"))
  pi.on("agent_settled", async () => cleanup("agent_settled"))
  pi.on("session_shutdown", async () => cleanup("session_shutdown"))
}
