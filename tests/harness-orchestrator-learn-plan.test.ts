import { afterEach, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { decideOrchestratorPhase, pickDefaultPair } from "../src-tauri/resources/orchestrator-router"
import { buildAnchor, recallValidLessons, registerWorkspaceLearn, verifyAnchor, writeLessons } from "../src-tauri/resources/workspace-learn"
import { registerPlanMode } from "../src-tauri/resources/plan-mode"

const dirs: string[] = []

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })))
})

describe("Orchestrator dual-model router", () => {
  test("auto-pairs strongest planner with fastest executor from available models", () => {
    const models = [
      { provider: "google", id: "gemini-4-pro" },
      { provider: "google", id: "gemini-4-flash" },
      { provider: "orbit", id: "orchestrator", api: "pi-virtual" },
    ]
    const pair = pickDefaultPair(models)
    expect(pair?.planner.id).toBe("gemini-4-pro")
    expect(pair?.executor.id).toBe("gemini-4-flash")
  })

  test("starts in plan, hands off to execute after tool calls, stays sticky, and escalates back on repeated errors", () => {
    const start = decideOrchestratorPhase("user", undefined, [])
    expect(start.phase).toBe("plan")

    const afterPlanTool = decideOrchestratorPhase("continuation", start, [
      { role: "user", content: "implement feature" },
      { role: "assistant", content: [{ type: "toolCall", name: "edit" }] },
      { role: "toolResult", isError: false },
    ])
    expect(afterPlanTool.phase).toBe("execute")

    const sticky = decideOrchestratorPhase("continuation", afterPlanTool, [
      { role: "user", content: "implement feature" },
      { role: "toolResult", isError: true },
    ])
    expect(sticky.phase).toBe("execute")
    expect(sticky.consecutiveErrors).toBe(1)

    const escalated = decideOrchestratorPhase("continuation", sticky, [
      { role: "user", content: "implement feature" },
      { role: "toolResult", isError: true },
      { role: "toolResult", isError: true },
    ])
    expect(escalated.phase).toBe("plan")
    expect(escalated.consecutiveErrors).toBe(2)

    const retry = decideOrchestratorPhase("retry", afterPlanTool, [])
    expect(retry.phase).toBe("plan")
  })
})

describe("source-anchored universal /learn", () => {
  test("auto-relocates shifted 3-line blocks and invalidates rewritten anchors", async () => {
    const root = await mkdtemp(join(tmpdir(), "orbit-learn-"))
    dirs.push(root)
    const file = join(root, "src", "auth.ts")
    await mkdir(join(root, "src"), { recursive: true })
    await writeFile(
      file,
      [
        "export function verifyToken(token: string) {",
        "  if (!token) return false",
        "  const normalized = token.trim()",
        "  return normalized.startsWith('v2_')",
        "}",
      ].join("\n"),
    )

    const anchor = buildAnchor(root, "src/auth.ts", 3)
    expect(anchor).not.toBeNull()
    expect(anchor?.symbolHint).toContain("export function verifyToken")
    expect(verifyAnchor(root, anchor!)).toEqual({ valid: true })

    // Insert 3 header comment lines above: block shifted down intact -> auto-relocates to line 6!
    await writeFile(
      file,
      [
        "// line 1",
        "// line 2",
        "// line 3",
        "export function verifyToken(token: string) {",
        "  if (!token) return false",
        "  const normalized = token.trim()",
        "  return normalized.startsWith('v2_')",
        "}",
      ].join("\n"),
    )
    expect(verifyAnchor(root, anchor!)).toEqual({ valid: true, relocatedLine: 6 })

    // Persist and verify recall auto-relocates
    writeLessons(root, [
      { id: "l1", title: "Always trim tokens", rule: "Trim before prefix check", anchors: [anchor!], createdAt: 1, verifiedAt: 1 },
    ])
    const recalled = recallValidLessons(root)
    expect(recalled.valid).toHaveLength(1)
    expect(recalled.valid[0].anchors[0].line).toBe(6)
    expect(recalled.staleCount).toBe(0)

    // Rewrite neighboring line -> anchor safely invalidates so stale rules don't pollute context!
    await writeFile(
      file,
      [
        "// line 1",
        "// line 2",
        "// line 3",
        "export function verifyToken(token: string) {",
        "  if (!token) throw new Error('missing')",
        "  const normalized = token.trim()",
        "  return normalized.startsWith('v3_')",
        "}",
      ].join("\n"),
    )
    const afterRewrite = recallValidLessons(root)
    expect(afterRewrite.valid).toHaveLength(0)
    expect(afterRewrite.staleCount).toBe(1)

    // Secret files are rejected
    await writeFile(join(root, ".env"), "API_KEY=secret\n")
    expect(buildAnchor(root, ".env", 1)).toBeNull()

    // Register smoke test & channel-session isolation
    const registered = new Map<string, { execute: (...args: unknown[]) => Promise<unknown> }>()
    const hooks = new Map<string, (event: any, ctx: any) => unknown>()
    registerWorkspaceLearn({
      registerTool: (t: { name: string; execute: (...args: unknown[]) => Promise<unknown> }) => registered.set(t.name, t),
      registerCommand: () => {},
      on: (name: string, fn: (event: any, ctx: any) => unknown) => hooks.set(name, fn),
      sendMessage: () => {},
    } as never, { isDisabled: () => true })
    expect(registered.has("save_learned_lesson")).toBe(true)
    await expect(
      registered.get("save_learned_lesson")!.execute("c1", { title: "t", rule: "r", anchors: [{ path: "src/auth.ts", line: 1 }] }, undefined, undefined, { cwd: root }),
    ).rejects.toThrow("禁止写入共享工作区经验")
    const ev = { systemPromptOptions: { sections: { learned_workspace_lessons: "stale" } as Record<string, string> } }
    hooks.get("before_agent_start")?.(ev, { cwd: root })
    expect(ev.systemPromptOptions.sections.learned_workspace_lessons).toBeUndefined()
  })
})

describe("/plan structured planning & approval gate", () => {
  test("blocks edits while exploring/awaiting_approval and unlocks after gui-plan-approve", async () => {
    const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>()
    const tools = new Map<string, { execute: (...args: unknown[]) => Promise<unknown> }>()
    const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>()
    const statuses: Record<string, string> = {}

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

    const ctrl = registerPlanMode(pi as never)
    await commands.get("plan")!.handler("Refactor auth module", ctx)
    expect(ctrl.getPlan()?.status).toBe("exploring")

    // Read-only tools allowed, write tools blocked
    expect(handlers.get("tool_call")!({ toolName: "read" }, ctx)).toBeUndefined()
    expect(handlers.get("tool_call")!({ toolName: "edit" }, ctx)).toMatchObject({ block: true })
    expect(handlers.get("tool_call")!({ toolName: "bash" }, ctx)).toMatchObject({ block: true })

    // Submitting plan saves artifact + moves to awaiting_approval (still write-blocked)
    await tools.get("submit_plan")!.execute(
      "tc1",
      { title: "Auth Refactor", body: "# Plan\n1. Update auth.ts", files: ["src/auth.ts"], checks: ["bun test"] },
      undefined,
      undefined,
      ctx,
    )
    expect(ctrl.getPlan()?.status).toBe("awaiting_approval")
    expect(statuses["gui-artifact"]).toContain("Plan: Auth Refactor")
    expect(handlers.get("tool_call")!({ toolName: "edit" }, ctx)).toMatchObject({ block: true })

    // Feedback returns to exploring (still read-only)
    await commands.get("gui-plan-feedback")!.handler(JSON.stringify({ feedback: "Also add migration tests" }), ctx)
    expect(ctrl.getPlan()?.status).toBe("exploring")

    // Approving lifts the read-only gate immediately
    await commands.get("gui-plan-approve")!.handler("", ctx)
    expect(ctrl.getPlan()?.status).toBe("approved")
    expect(handlers.get("tool_call")!({ toolName: "edit" }, ctx)).toBeUndefined()
  })
})
