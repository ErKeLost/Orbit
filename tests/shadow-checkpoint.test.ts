import net from "node:net"
import os from "node:os"
import path from "node:path"
import { describe, expect, test } from "bun:test"
import { isUnsupportedShadowRoot, registerShadowCheckpoint, toolNeedsWorkspaceWriteLock } from "../src-tauri/resources/shadow-checkpoint.ts"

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
})
