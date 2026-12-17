import net from "node:net"
import os from "node:os"
import path from "node:path"
import { afterAll, describe, expect, test } from "bun:test"

// The extension reads the harness's shadow-v3 variables when it loads. When
// these tests run inside Orbit itself (a session's worktree), those variables
// are set for the harness's own Pi and would switch the module into the v3
// path, which is not what this file tests. They are cleared before the import
// and put back at the end.
const HARNESS_V3_VARS = ["ORBIT_SHADOW_V3_SESSION_ID", "ORBIT_SHADOW_DYNAMIC_V3", "ORBIT_SHADOW_V3_ROOT_MAP", "ORBIT_SHADOW_CONNECTION_ID"]
const savedV3 = HARNESS_V3_VARS.map(name => [name, process.env[name]] as const)
for (const name of HARNESS_V3_VARS) delete process.env[name]
afterAll(() => {
  for (const [name, value] of savedV3) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
})

const { isUnsupportedShadowRoot, registerShadowCheckpoint, toolNeedsV3Environment, toolNeedsWorkspaceWriteLock } = await import("../src-tauri/resources/shadow-checkpoint.ts")

describe("shadow checkpoint tool classification", () => {
  test("read-only built-ins and read-only custom tools never take the write lock", () => {
    for (const toolName of ["read", "grep", "find", "ls", "git_archaeology", "question", "web_search"]) {
      expect(toolNeedsWorkspaceWriteLock({ toolName, input: {} })).toBe(false)
    }
  })

  test("mutating tools, codemode and unknown custom tools are conservative", () => {
    for (const toolName of ["edit", "write", "bash", "powershell", "codemode", "mcp__custom", "some_new_tool"]) {
      expect(toolNeedsWorkspaceWriteLock({ toolName, input: {} })).toBe(true)
    }
  })

  test("delegation tools never hold the parent lock; child workers coordinate their own writes", () => {
    for (const toolName of ["spawn_agent", "send_message", "followup_task", "wait_agent", "interrupt_agent", "list_agents", "run_workflow"]) {
      expect(toolNeedsWorkspaceWriteLock({ toolName, input: {} })).toBe(false)
    }
  })

  test("nested tool calls inside code mode still use normal tool classification", () => {
    expect(toolNeedsWorkspaceWriteLock({ toolName: "edit", input: {} })).toBe(true)
    expect(toolNeedsWorkspaceWriteLock({ toolName: "read", input: {} })).toBe(false)
  })

  test("only shell and non-builtin execution tools wait for deferred V3 node_modules preparation", () => {
    for (const toolName of ["read", "write", "edit", "grep", "find", "ls", "spawn_agent", "run_workflow", "question", "web_search"]) {
      expect(toolNeedsV3Environment(toolName)).toBe(false)
    }
    for (const toolName of ["bash", "powershell", "codemode", "mcp__custom"]) {
      expect(toolNeedsV3Environment(toolName)).toBe(true)
    }
  })
})

describe("shadow checkpoint concurrent sessions", () => {
  test("never blocks tool calls or aborts the run when another session holds the checkpoint lease", async () => {
    const server = net.createServer((socket) => {
      let buf = ""
      socket.setEncoding("utf8")
      socket.on("data", (chunk) => {
        buf += chunk
        if (!buf.includes("\n")) return
        socket.write(`${JSON.stringify({
          ok: true,
          result: {
            ok: false,
            code: "WORKSPACE_BUSY",
            message: "The workspace is currently being modified by another agent. Please try again shortly.",
            workspaceId: "ws-1",
            holder: { workspaceId: "ws-1", sessionId: "other-session", runId: "r1", iterationId: "i1", acquiredAt: 1 },
          },
        })}\n`)
      })
    })
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    const address = server.address() as net.AddressInfo
    const prevPort = process.env.ORBIT_SHADOW_IPC_PORT
    const prevToken = process.env.ORBIT_SHADOW_IPC_TOKEN
    process.env.ORBIT_SHADOW_IPC_PORT = String(address.port)
    process.env.ORBIT_SHADOW_IPC_TOKEN = "test-token"

    try {
      const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>()
      registerShadowCheckpoint({
        on(name: string, fn: (event: unknown, ctx: unknown) => unknown) {
          handlers.set(name, fn)
        },
      } as never)

      let aborted = false
      const notifications: string[] = []
      const statuses = new Map<string, string | undefined>()
      const ctx = {
        cwd: process.cwd(),
        sessionManager: { getSessionId: () => "session-2", getEntries: () => [] },
        abort: () => { aborted = true },
        ui: {
          notify: (msg: string) => notifications.push(msg),
          setStatus: (key: string, value: string | undefined) => statuses.set(key, value),
        },
      }

      await handlers.get("agent_start")?.({}, ctx)
      await handlers.get("turn_start")?.({ turnIndex: 0 }, ctx)
      const outcome = await handlers.get("tool_call")?.({ toolName: "bash", input: { command: "git status" } }, ctx)
      expect(outcome).toBeUndefined()
      expect(aborted).toBe(false)
      expect(notifications).toEqual([])
      expect(statuses.get("gui-workspace-busy")).toBeUndefined()
      expect(JSON.parse(statuses.get("gui-shadow-checkpoint") ?? "{}")).toMatchObject({ status: "concurrent_skipped" })
    } finally {
      if (prevPort === undefined) delete process.env.ORBIT_SHADOW_IPC_PORT
      else process.env.ORBIT_SHADOW_IPC_PORT = prevPort
      if (prevToken === undefined) delete process.env.ORBIT_SHADOW_IPC_TOKEN
      else process.env.ORBIT_SHADOW_IPC_TOKEN = prevToken
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  test("skips home, desktop, and filesystem root immediately without touching shadow IPC", () => {
    const home = os.homedir()
    expect(isUnsupportedShadowRoot(home)).toBe(true)
    expect(isUnsupportedShadowRoot(path.dirname(home))).toBe(true)
    expect(isUnsupportedShadowRoot(path.join(home, "Desktop"))).toBe(true)
    expect(isUnsupportedShadowRoot(path.join(home, "Downloads"))).toBe(true)
    expect(isUnsupportedShadowRoot(path.parse(home).root)).toBe(true)
    expect(isUnsupportedShadowRoot(path.join(home, "work", "my-project"))).toBe(false)
  })

  test("dynamically binds V3 session on session_start and ensures env lazily only before shell execution", async () => {
    const ops: string[] = []
    const worktreeDir = process.cwd()
    const originalDir = path.join(os.tmpdir(), "orbit-v3-original-src")
    const server = net.createServer((socket) => {
      let buf = ""
      socket.setEncoding("utf8")
      socket.on("data", (chunk) => {
        buf += chunk
        let nl = buf.indexOf("\n")
        while (nl >= 0) {
          const req = JSON.parse(buf.slice(0, nl)) as { op: string }
          buf = buf.slice(nl + 1)
          ops.push(req.op)
          if (req.op === "v3.session.lookup") {
            socket.write(`${JSON.stringify({
              ok: true,
              result: {
                v3SessionId: "v3-dyn-1",
                rootMap: { [originalDir]: worktreeDir },
                worktreeCwd: worktreeDir,
                connectionId: "conn-dyn-1",
              },
            })}\n`)
          } else if (req.op === "v3.run.begin") {
            socket.write(`${JSON.stringify({ ok: true, result: { status: "running" } })}\n`)
          } else if (req.op === "v3.env.ensure") {
            socket.write(`${JSON.stringify({ ok: true, result: { ready: true } })}\n`)
          } else {
            socket.write(`${JSON.stringify({ ok: true, result: {} })}\n`)
          }
          nl = buf.indexOf("\n")
        }
      })
    })
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    const address = server.address() as net.AddressInfo
    const prevPort = process.env.ORBIT_SHADOW_IPC_PORT
    const prevToken = process.env.ORBIT_SHADOW_IPC_TOKEN
    const prevDyn = process.env.ORBIT_SHADOW_DYNAMIC_V3
    const prevV3 = process.env.ORBIT_SHADOW_V3_SESSION_ID
    const prevMap = process.env.ORBIT_SHADOW_V3_ROOT_MAP
    const prevConn = process.env.ORBIT_SHADOW_CONNECTION_ID
    process.env.ORBIT_SHADOW_IPC_PORT = String(address.port)
    process.env.ORBIT_SHADOW_IPC_TOKEN = "test-token"
    process.env.ORBIT_SHADOW_DYNAMIC_V3 = "1"
    delete process.env.ORBIT_SHADOW_V3_SESSION_ID
    delete process.env.ORBIT_SHADOW_V3_ROOT_MAP

    try {
      const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>()
      registerShadowCheckpoint({
        on(name: string, fn: (event: unknown, ctx: unknown) => unknown) {
          handlers.set(name, fn)
        },
      } as never)
      const idleCtx = {
        cwd: worktreeDir,
        sessionManager: { getSessionId: () => "ephemeral-idle", getSessionFile: () => undefined, getEntries: () => [] },
        abort: () => {},
        ui: { notify: () => {}, setStatus: () => {} },
      }
      const ctx = {
        cwd: worktreeDir,
        sessionManager: { getSessionId: () => "v3-dyn-1", getSessionFile: () => `${worktreeDir}/session.jsonl`, getEntries: () => [] },
        abort: () => {},
        ui: { notify: () => {}, setStatus: () => {} },
      }

      // Idle `--no-session` boot must not touch Shadow IPC and keeps switching unlocked.
      await handlers.get("session_start")?.({}, idleCtx)
      expect(ops).toEqual([])
      expect(handlers.get("session_before_switch")?.({}, idleCtx)).toBeUndefined()

      await handlers.get("session_start")?.({}, ctx)
      expect(ops).toEqual(["v3.session.lookup"])
      expect(process.env.ORBIT_SHADOW_V3_SESSION_ID).toBe("v3-dyn-1")
      expect(process.env.ORBIT_SHADOW_CONNECTION_ID).toBe("conn-dyn-1")
      // Once bound to a V3 session, subsequent switches are locked just like static V3 workers.
      expect(handlers.get("session_before_switch")?.({}, ctx)).toEqual({ cancel: true })

      await handlers.get("agent_start")?.({}, ctx)
      expect(ops).toEqual(["v3.session.lookup", "v3.run.begin"])

      // File read/edit tools do NOT trigger v3.env.ensure.
      expect(await handlers.get("tool_call")?.({ toolName: "read", input: { path: "package.json" } }, ctx)).toBeUndefined()
      expect(ops).toEqual(["v3.session.lookup", "v3.run.begin"])

      // First bash call triggers v3.env.ensure once; second bash call hits memoized ready state.
      expect(await handlers.get("tool_call")?.({ toolName: "bash", input: { command: "echo ok" } }, ctx)).toBeUndefined()
      expect(await handlers.get("tool_call")?.({ toolName: "bash", input: { command: "echo again" } }, ctx)).toBeUndefined()
      expect(ops).toEqual(["v3.session.lookup", "v3.run.begin", "v3.env.ensure"])
    } finally {
      if (prevPort === undefined) delete process.env.ORBIT_SHADOW_IPC_PORT; else process.env.ORBIT_SHADOW_IPC_PORT = prevPort
      if (prevToken === undefined) delete process.env.ORBIT_SHADOW_IPC_TOKEN; else process.env.ORBIT_SHADOW_IPC_TOKEN = prevToken
      if (prevDyn === undefined) delete process.env.ORBIT_SHADOW_DYNAMIC_V3; else process.env.ORBIT_SHADOW_DYNAMIC_V3 = prevDyn
      if (prevV3 === undefined) delete process.env.ORBIT_SHADOW_V3_SESSION_ID; else process.env.ORBIT_SHADOW_V3_SESSION_ID = prevV3
      if (prevMap === undefined) delete process.env.ORBIT_SHADOW_V3_ROOT_MAP; else process.env.ORBIT_SHADOW_V3_ROOT_MAP = prevMap
      if (prevConn === undefined) delete process.env.ORBIT_SHADOW_CONNECTION_ID; else process.env.ORBIT_SHADOW_CONNECTION_ID = prevConn
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})
