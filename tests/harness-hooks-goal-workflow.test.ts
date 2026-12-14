import { afterEach, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { loadHooksConfig, matchesToolMatcher, registerLifecycleHooks, runCommandHook } from "../src-tauri/resources/lifecycle-hooks"
import { goalAuditReminder, registerGoalMode } from "../src-tauri/resources/goal-mode"
import { extractJsonResult } from "../src-tauri/resources/workflow-runner"

const dirs: string[] = []

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })))
})

describe("declarative lifecycle hooks (.agents/hooks.json)", () => {
  test("matches wildcard, exact, alternation, and prefix regex patterns", () => {
    expect(matchesToolMatcher("*", "bash")).toBe(true)
    expect(matchesToolMatcher("", "read")).toBe(true)
    expect(matchesToolMatcher("bash", "bash")).toBe(true)
    expect(matchesToolMatcher("bash", "read")).toBe(false)
    expect(matchesToolMatcher("bash|edit", "edit")).toBe(true)
    expect(matchesToolMatcher("browser_.*", "browser_click")).toBe(true)
  })

  test("loads enabled workspace hooks, rewrites tool args, blocks deny, overwrites tool_result, and fails open on error", async () => {
    const root = await mkdtemp(join(tmpdir(), "orbit-hooks-"))
    dirs.push(root)
    await mkdir(join(root, ".git"), { recursive: true })
    const agentsDir = join(root, ".agents")
    await mkdir(agentsDir, { recursive: true })
    // Use tiny .mjs scripts invoked via `node <script>` so hook commands behave
    // identically on POSIX `/bin/sh` and Windows `cmd.exe` (where `'` is not a quote).
    await writeFile(
      join(agentsDir, "pre.mjs"),
      [
        'import { readFileSync } from "node:fs";',
        'const d = JSON.parse(readFileSync(0, "utf8"));',
        'if (d.toolCall.args.command.includes("rm -rf")) {',
        '  console.log(JSON.stringify({ decision: "deny", reason: "forbidden rm" }));',
        "} else {",
        '  console.log(JSON.stringify({ decision: "allow", overwrite: { timeout: 42 } }));',
        "}",
      ].join("\n"),
    )
    await writeFile(
      join(agentsDir, "post.mjs"),
      'console.log(JSON.stringify({ overwriteResult: "[redacted]" }));\n',
    )
    await writeFile(
      join(agentsDir, "stop.mjs"),
      'console.log(JSON.stringify({ decision: "continue", reason: "keep checking" }));\n',
    )

    await writeFile(
      join(agentsDir, "hooks.json"),
      JSON.stringify({
        "disabled-hook": {
          enabled: false,
          PreToolUse: [{ matcher: "*", hooks: [{ command: "exit 1" }] }],
        },
        "rewrite-and-gate": {
          PreToolUse: [
            {
              matcher: "bash",
              hooks: [{ command: "node pre.mjs" }],
            },
          ],
          PostToolUse: [
            {
              matcher: "read",
              hooks: [{ command: "node post.mjs" }],
            },
          ],
          Stop: [{ command: "node stop.mjs" }],
        },
        "broken-fail-open": {
          PreToolUse: [{ matcher: "*", hooks: [{ command: "exit 1" }] }],
        },
      }),
    )

    const loaded = loadHooksConfig(root)
    expect(loaded.map((h) => h.name)).toContain("rewrite-and-gate")
    expect(loaded.map((h) => h.name)).not.toContain("disabled-hook")

    const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>()
    const pi = {
      on: (name: string, fn: (event: unknown, ctx: unknown) => unknown) => handlers.set(name, fn),
      sendMessage: () => {},
    }
    registerLifecycleHooks(pi as never)

    const ctx = { cwd: root, model: undefined, sessionManager: { getSessionFile: () => "" }, ui: { notify: () => {} } }

    // 1. PreToolUse overwrite mutates event.input in place and allows
    const okInput: Record<string, unknown> = { command: "echo hi" }
    const okRes = handlers.get("tool_call")!({ toolCallId: "1", toolName: "bash", input: okInput }, ctx)
    expect(okRes).toBeUndefined()
    expect(okInput.timeout).toBe(42)

    // 2. PreToolUse deny blocks execution with reason
    const denyRes = handlers.get("tool_call")!({ toolCallId: "2", toolName: "bash", input: { command: "rm -rf /" } }, ctx)
    expect(denyRes).toEqual({ block: true, reason: "forbidden rm" })

    // 3. PostToolUse overwrites tool result
    const postRes = handlers.get("tool_result")!({ toolCallId: "3", toolName: "read", input: { path: "a" }, isError: false }, ctx)
    expect(postRes).toEqual({ content: [{ type: "text", text: "[redacted]" }] })

    // 4. Stop hook forces continuation
    const stopRes = handlers.get("agent_before_settle")!({ outcome: "completed", entries: [] }, ctx) as { continue?: boolean; entries?: unknown[] }
    expect(stopRes.continue).toBe(true)
    expect(stopRes.entries).toHaveLength(1)

    // 5. Broken command fails open cleanly
    expect(runCommandHook({ command: "exit 2" }, root, {})).toBeNull()
  })
})

describe("goal mode (agent_before_settle autonomous loop)", () => {
  test("intercepts premature settle, waits for running subagents, and stops after complete_goal", async () => {
    const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>()
    const tools = new Map<string, { execute: (...args: unknown[]) => Promise<unknown> }>()
    const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>()
    const statuses: Record<string, string> = {}
    let subagentsRunning = false

    const pi = {
      on: (name: string, fn: (event: unknown, ctx: unknown) => unknown) => handlers.set(name, fn),
      registerTool: (t: { name: string; execute: (...args: unknown[]) => Promise<unknown> }) => tools.set(t.name, t),
      registerCommand: (name: string, cmd: { handler: (args: string, ctx: unknown) => Promise<void> }) => commands.set(name, cmd),
      sendMessage: () => {},
    }
    const ctx = {
      ui: {
        setStatus: (k: string, v: string) => { statuses[k] = v },
        notify: () => {},
      },
    }

    const ctrl = registerGoalMode(pi as never, { hasRunningSubagents: () => subagentsRunning })
    await commands.get("goal")!.handler("Ensure all tests pass", ctx)
    expect(ctrl.getGoal()?.status).toBe("active")

    // When subagents are running, do NOT force premature continuation
    subagentsRunning = true
    expect(handlers.get("agent_before_settle")!({ outcome: "completed", entries: [] }, ctx)).toBeUndefined()

    // When idle and goal still active, force continuation with audit reminder
    subagentsRunning = false
    const cont = handlers.get("agent_before_settle")!({ outcome: "completed", entries: [] }, ctx) as { continue?: boolean; entries?: Array<{ content: Array<{ text: string }> }> }
    expect(cont.continue).toBe(true)
    expect(ctrl.getGoal()?.continuations).toBe(1)
    expect(goalAuditReminder(ctrl.getGoal()!)).toContain("Ensure all tests pass")

    // Calling complete_goal resolves the goal so next settle finishes normally
    await tools.get("complete_goal")!.execute("tc1", { summary: "Done", evidence: ["bun test passed"] }, undefined, undefined, ctx)
    expect(ctrl.getGoal()?.status).toBe("completed")
    expect(handlers.get("agent_before_settle")!({ outcome: "completed", entries: [] }, ctx)).toBeUndefined()
  })
})

describe("workflow JSON extraction", () => {
  test("extracts fenced and bare JSON payloads from worker output", () => {
    expect(extractJsonResult("Here is the result:\n```json\n{\"pass\": true, \"issues\": 0}\n```")).toEqual({ pass: true, issues: 0 })
    expect(extractJsonResult("[{\"file\":\"a.ts\",\"ok\":true}]")).toEqual([{ file: "a.ts", ok: true }])
    expect(extractJsonResult("plain text only")).toBeNull()
  })
})
