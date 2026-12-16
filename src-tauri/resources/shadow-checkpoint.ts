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
import { evaluateV3Tool, v3WorktreePrompt } from "./shadow-v3-paths.ts"

function ipcPort(): number {
  return Number(process.env.ORBIT_SHADOW_IPC_PORT ?? "")
}

function ipcToken(): string {
  return process.env.ORBIT_SHADOW_IPC_TOKEN ?? ""
}

function connectionId(): string {
  return process.env.ORBIT_SHADOW_CONNECTION_ID ?? ""
}

const V3_MAX_CONFLICT_ATTEMPTS = 3
const V3_IPC_TIMEOUT_MS = 120_000

function parseV3RootMap(raw: unknown): Array<[string, string]> {
  const obj = typeof raw === "string"
    ? (() => { try { return JSON.parse(raw) as Record<string, unknown> } catch { return {} } })()
    : raw && typeof raw === "object" && !Array.isArray(raw)
      ? raw as Record<string, unknown>
      : {}
  return Object.entries(obj)
    .filter((entry): entry is [string, string] => typeof entry[1] === "string" && entry[0].length > 1)
    .map(([from, to]) => [from.replace(/\\/g, "/"), to.replace(/\\/g, "/")] as [string, string])
    .sort((a, b) => b[0].length - a[0].length)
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

const NO_V3_ENV_TOOLS = new Set([
  ...READ_ONLY_TOOLS,
  "write",
  "edit",
  "request_secret",
  "write_artifact",
  ...DELEGATION_TOOLS,
])

export function toolNeedsV3Environment(toolName: string): boolean {
  return !NO_V3_ENV_TOOLS.has(toolName)
}

export function toolNeedsWorkspaceWriteLock(event: { toolName: string; input?: unknown }): boolean {
  if (READ_ONLY_TOOLS.has(event.toolName)) return false
  if (DELEGATION_TOOLS.has(event.toolName)) return false
  return true
}

const isMutatingTool = toolNeedsWorkspaceWriteLock

export function registerShadowCheckpoint(pi: ExtensionAPI): void {
  const dynamicV3 = process.env.ORBIT_SHADOW_DYNAMIC_V3 === "1"
  let v3SessionId = process.env.ORBIT_SHADOW_V3_SESSION_ID ?? ""
  let v3Child = Boolean(v3SessionId && process.env.PI_GUI_SUBAGENT === "1")
  let v3RootRewrites = parseV3RootMap(process.env.ORBIT_SHADOW_V3_ROOT_MAP ?? "{}")
  let v3EnvReady = false
  let v3EnvPromise: Promise<{ ok: boolean; error?: string }> | null = null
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
  let v3Failed = false
  let v3Outcome: "completed" | "aborted" | "error" | undefined
  let v3Iteration = 0
  let v3IdentityMismatch = false

  const ensureV3Environment = async (): Promise<{ ok: boolean; error?: string }> => {
    if (!v3SessionId || v3EnvReady || !ipcEnabled()) return { ok: true }
    if (v3EnvPromise) return v3EnvPromise
    const targetSessionId = v3SessionId
    const task = callHost({ op: "v3.env.ensure", sessionId: targetSessionId }, V3_IPC_TIMEOUT_MS)
      .then((reply) => {
        if (reply.ok) {
          v3EnvReady = true
          return { ok: true }
        }
        return { ok: false, error: reply.message ?? reply.code ?? "Worktree 环境准备失败" }
      })
      .finally(() => {
        if (v3EnvPromise === task) v3EnvPromise = null
      })
    v3EnvPromise = task
    return task
  }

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

  pi.on("session_start", async (_event, ctx) => {
    sessionId = ctx.sessionManager.getSessionId()
    const isPersisted = typeof ctx.sessionManager.getSessionFile !== "function" || Boolean(ctx.sessionManager.getSessionFile())
    if (dynamicV3 && !v3SessionId && !v3Child && sessionId && isPersisted) {
      let targetCwd = ctx.cwd
      if (ipcEnabled()) {
        const reply = await callHost({ op: "v3.session.lookup", sessionId }, V3_IPC_TIMEOUT_MS)
        if (reply.ok && reply.result && typeof reply.result === "object") {
          const info = reply.result as {
            v3SessionId?: string | null
            rootMap?: Record<string, string>
            worktreeCwd?: string | null
            connectionId?: string | null
          }
          if (typeof info.connectionId === "string" && info.connectionId) {
            process.env.ORBIT_SHADOW_CONNECTION_ID = info.connectionId
          }
          if (typeof info.v3SessionId === "string" && info.v3SessionId) {
            v3SessionId = info.v3SessionId
            v3Child = process.env.PI_GUI_SUBAGENT === "1"
            v3RootRewrites = parseV3RootMap(info.rootMap ?? {})
            v3EnvReady = false
            v3EnvPromise = null
            process.env.ORBIT_SHADOW_V3_SESSION_ID = v3SessionId
            process.env.ORBIT_SHADOW_V3_ROOT_MAP = JSON.stringify(info.rootMap ?? {})
          }
          if (typeof info.worktreeCwd === "string" && info.worktreeCwd) {
            targetCwd = info.worktreeCwd
          }
        }
      }
      if (targetCwd && existsSync(targetCwd)) {
        try {
          process.chdir(targetCwd)
        } catch {
          /* ignore non-fatal chdir errors */
        }
      }
    }
    v3IdentityMismatch = Boolean(v3SessionId && !v3Child && sessionId !== v3SessionId)
    resetIteration()
    runId = ""
    gitUnavailable = false
  })

  pi.on("before_agent_start", (event, ctx) => {
    if (v3SessionId) event.systemPromptOptions.sections.orbit_worktree = v3WorktreePrompt(ctx.cwd, v3RootRewrites)
    if (event.messageType === "custom" && (event.message as { customType?: string }).customType === "orbit-merge-conflict") {
      v3ConflictContinuation = true
    }
  })

  pi.on("agent_start", async (_event, ctx) => {
    sessionId = ctx.sessionManager.getSessionId()
    await releaseLock("agent_start")
    if (v3SessionId) {
      if (v3Child) return // Parent checkpoints inherited worker changes; never merge independently.
      if (v3IdentityMismatch) { ctx.abort(); return }
      if (v3RunId) return // Pi retries/follow-ups are low-level runs in the same Host transaction.
      v3RunId = v3ConflictContinuation && v3ConflictRunId ? v3ConflictRunId : `${v3SessionId}:${crypto.randomUUID()}`
      v3ConflictContinuation = false
      v3ConflictRunId = ""
      v3Failed = false
      v3Outcome = undefined
      const reply = await callHost({ op: "v3.run.begin", sessionId: v3SessionId, runId: v3RunId }, V3_IPC_TIMEOUT_MS)
      if (!reply.ok) {
        v3Failed = true
        reportDiagnostic(ctx, { status: "begin_failed", error: reply.message ?? reply.code })
        ctx.abort()
      }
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

  pi.on("user_bash", async (event, ctx) => {
    if (!v3SessionId) return
    const verdict = evaluateV3Tool("bash", { command: event.command }, ctx.cwd, v3RootRewrites)
    if (verdict.block) return { result: { output: verdict.block, exitCode: 1, cancelled: false, truncated: false } }
    const env = await ensureV3Environment()
    if (!env.ok) return { result: { output: env.error ?? "Worktree 环境准备失败", exitCode: 1, cancelled: false, truncated: false } }
  })

  pi.on("tool_call", async (event, ctx) => {
    if (v3SessionId) {
      if (v3IdentityMismatch || (!v3Child && (!v3RunId || v3Failed))) return { block: true, reason: "V3 run is not active; no tool executed." }
      const verdict = evaluateV3Tool(event.toolName, event.input, ctx.cwd, v3RootRewrites)
      if (verdict.block) return { block: true, reason: verdict.block }
      if (toolNeedsV3Environment(event.toolName)) {
        const env = await ensureV3Environment()
        if (!env.ok) return { block: true, reason: env.error ?? "Worktree 环境准备失败" }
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
    if (v3SessionId) {
      if (v3Child || !v3RunId || v3Failed || event.outcome !== "completed") return
      const reply = await callHost({
        op: "v3.checkpoint",
        sessionId: v3SessionId,
        runId: v3RunId,
        iterationId: `${v3RunId}:${++v3Iteration}`,
        messageId: event.messageEntryId,
      }, V3_IPC_TIMEOUT_MS)
      if (!reply.ok) {
        v3Failed = true
        ctx.abort()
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
  pi.on("agent_before_settle", (event) => { v3Outcome = event.outcome })
  pi.on("agent_settled", async (event, ctx) => {
    await cleanup("agent_settled")
    if (!v3SessionId || !v3RunId) return
    const settledRunId = v3RunId
    v3RunId = ""
    if (event.aborted || v3Failed || v3Outcome !== "completed") {
      const reply = await callHost({ op: "v3.run.cancel", sessionId: v3SessionId, runId: settledRunId }, V3_IPC_TIMEOUT_MS)
      if (!reply.ok) console.error(`[orbit-shadow-v3] cancel run failed: ${reply.message ?? reply.code ?? ""}`)
      return
    }
    const reply = await callHost({
      op: "v3.run.finish",
      sessionId: v3SessionId,
      runId: settledRunId,
      maxAttempts: V3_MAX_CONFLICT_ATTEMPTS,
    }, V3_IPC_TIMEOUT_MS)
    if (!reply.ok) {
      console.error(`[orbit-shadow-v3] finish run failed: ${reply.message ?? reply.code ?? ""}`)
      reportDiagnostic(ctx, { status: "merge_failed", error: reply.message ?? reply.code ?? "merge failed" })
      return
    }
    const outcome = reply.result as { status: string; merged: boolean; synced: boolean; message?: string; conflictFiles?: string[]; attempts?: number }
    if (outcome.status === "external_conflict") {
      reportDiagnostic(ctx, { status: "external_conflict", conflictFiles: outcome.conflictFiles ?? [], message: outcome.message ?? null })
      try {
        pi.sendMessage({
          customType: "orbit-external-conflict",
          content: outcome.message ?? "外部修改与 Shadow Main 冲突，请手动处理。",
          display: true,
          details: { conflictFiles: outcome.conflictFiles ?? [] },
        })
      } catch (error) {
        console.error(`[orbit-shadow-v3] inject external conflict notice failed: ${String(error)}`)
      }
      return
    }
    if (outcome.status === "conflict" && outcome.message) {
      v3ConflictRunId = settledRunId
      reportDiagnostic(ctx, { status: "conflict_resolving", conflictFiles: outcome.conflictFiles ?? [], attempts: outcome.attempts ?? 1 })
      try {
        pi.sendMessage(
          { customType: "orbit-merge-conflict", content: outcome.message, display: true, details: { runId: settledRunId, conflictFiles: outcome.conflictFiles ?? [] } },
          { triggerTurn: true, deliverAs: "followUp" },
        )
      } catch (error) {
        console.error(`[orbit-shadow-v3] inject conflict message failed: ${String(error)}`)
      }
      return
    }
    reportDiagnostic(ctx, { status: outcome.status, merged: outcome.merged, synced: outcome.synced })
  })
  pi.on("session_before_switch", () => v3SessionId && !v3Child ? { cancel: true } : undefined)
  pi.on("session_before_fork", () => v3SessionId && !v3Child ? { cancel: true } : undefined)
  pi.on("session_shutdown", async () => {
    await cleanup("session_shutdown")
    if (v3SessionId && v3RunId) await callHost({ op: "v3.run.cancel", sessionId: v3SessionId, runId: v3RunId }, V3_IPC_TIMEOUT_MS)
  })
}
