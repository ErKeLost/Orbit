import { afterAll, afterEach, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { parseModelReference } from "../src-tauri/resources/subagents/model-ref"
import { filterForkSession } from "../src-tauri/resources/subagents/fork"
import type { AgentNode, AgentSnapshot } from "../src-tauri/resources/subagents/types"

// The runtime resolves the worker's control-surface extension from the
// environment when it loads. Inside an Orbit session the harness exports its
// own entry for its Pi, and the fake Pi below would be handed that file
// instead of the one this repository builds. Cleared before the import, put
// back in `afterAll`.
const originalEntry = process.env.ORBIT_SUBAGENT_ENTRY
delete process.env.ORBIT_SUBAGENT_ENTRY
const { MAX_ACTIVE_CHILDREN, modelVisibleOutput, SubagentRuntime } = await import("../src-tauri/resources/subagents/runtime")
const { registerSubagentTools, SUBAGENT_TOOL_NAMES } = await import("../src-tauri/resources/subagents/tools")

const fakePi = resolve(import.meta.dir, "fixtures/fake-pi-rpc.mjs")

/**
 * The fake worker runs on a real Node. `bun test` runs this file under bun, and
 * the CI Web job is Ubuntu with Node from `setup-node` — so resolve Node from
 * PATH instead of hardcoding Homebrew, which made the child exit 1 and took all
 * 18 delegation tests down on every CI run. Scanned by hand: spawning `which`
 * at module-eval time left bun's spawner in an EBADF state for the real worker.
 */
function resolveTestNode(): string {
  if (/[/\\]node(\.exe)?$/i.test(process.execPath) && existsSync(process.execPath)) return process.execPath
  const separator = process.platform === "win32" ? ";" : ":"
  const names = process.platform === "win32" ? ["node.exe", "node"] : ["node"]
  for (const dir of (process.env.PATH ?? "").split(separator)) {
    if (!dir) continue
    for (const name of names) {
      const candidate = join(dir, name)
      if (existsSync(candidate)) return candidate
    }
  }
  return ["/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node"].find(existsSync) ?? process.execPath
}

const testNode = resolveTestNode()

/**
 * These tests describe a *supervisor* process whose own path is `/root`, and a
 * worker only becomes a worker when a test says so. Run the suite from inside an
 * agent session and the ambient `PI_GUI_AGENT_PATH` / `PI_GUI_SUBAGENT` put a
 * different path and role in the way, so four assertions fail for a reason that
 * has nothing to do with the code under test. Clear them for this file, put them
 * back afterwards; any test that needs a worker sets these itself.
 */
const ambientAgentEnv = [
  "PI_GUI_AGENT_PATH",
  "PI_GUI_SUBAGENT",
  "PI_GUI_AGENT_ID",
  "PI_GUI_AGENT_PARENT_ID",
  "PI_GUI_AGENT_TREE_DIR",
  "PI_GUI_AGENT_TREE_LIMIT",
].map((name) => [name, process.env[name]] as const)
for (const [name] of ambientAgentEnv) delete process.env[name]
const roots: string[] = []
const runtimes: SubagentRuntime[] = []
const originalNode = process.env.ORBIT_PI_NODE_PATH
const originalPi = process.env.ORBIT_PI_CLI_PATH
const originalHang = process.env.FIXTURE_HANG

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "orbit-subagent-runtime-"))
  const cwd = join(root, "project")
  const parentSession = join(root, "sessions", "parent.jsonl")
  await mkdir(cwd, { recursive: true })
  roots.push(root)
  return { root, cwd, parentSession }
}

/** A parent conversation in the shape spawn sees: tool payloads plus an unanswered call. */
async function seedParentSession(parentSession: string) {
  const entries = [
    { type: "session", version: 3, id: "parent-id", timestamp: new Date().toISOString(), cwd: "/tmp" },
    { type: "message", id: "e1", parentId: null, timestamp: new Date().toISOString(), message: { role: "user", content: [{ type: "text", text: "把登录按钮改成蓝色" }] } },
    { type: "message", id: "e2", parentId: "e1", timestamp: new Date().toISOString(), message: { role: "assistant", provider: "p", api: "a", model: "m", stopReason: "toolUse", content: [{ type: "toolCall", id: "tc-read", name: "read", arguments: { path: "src/LoginButton.tsx" } }] } },
    { type: "message", id: "e3", parentId: "e2", timestamp: new Date().toISOString(), message: { role: "toolResult", toolCallId: "tc-read", toolName: "read", isError: false, content: [{ type: "text", text: "SECRET_TOOL_PAYLOAD_".repeat(50) }] } },
    { type: "message", id: "e4", parentId: "e3", timestamp: new Date().toISOString(), message: { role: "assistant", provider: "p", api: "a", model: "m", stopReason: "stop", content: [{ type: "text", text: "改完了，顺便补个单测。" }] } },
  ]
  await mkdir(join(parentSession, ".."), { recursive: true })
  await writeFile(parentSession, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`)
}

async function spawnArgv(root: string, agentId: string): Promise<string[]> {
  return JSON.parse(await readFile(join(root, "sessions", "subagents", agentId, "fixture-argv.json"), "utf8")) as string[]
}

async function spawnedPrompts(root: string, agentId: string): Promise<string> {
  const raw = await readFile(join(root, "sessions", "subagents", agentId, "fixture-prompts.jsonl"), "utf8")
  return raw.trim().split("\n").map((line) => JSON.parse(line) as string).join("\n")
}

function makeRuntime(
  parentSession: string | undefined,
  deliver?: (node: AgentNode, output: string) => void,
  publish?: (snapshot: AgentSnapshot) => void,
): SubagentRuntime {
  const runtime = new SubagentRuntime(
    "parent",
    publish ?? (() => {}),
    parentSession,
    deliver ? { deliver } : undefined,
  )
  runtimes.push(runtime)
  return runtime
}

function useFakePi() {
  process.env.ORBIT_PI_NODE_PATH = testNode
  process.env.ORBIT_PI_CLI_PATH = fakePi
  delete process.env.ORBIT_SUBAGENT_ENTRY
}

/** Poll until `check` passes or the deadline elapses. */
async function until(check: () => boolean, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (check()) return true
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  return check()
}

afterEach(async () => {
  await Promise.all(runtimes.splice(0).map((runtime) => runtime.dispose()))
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
  if (originalNode === undefined) delete process.env.ORBIT_PI_NODE_PATH
  else process.env.ORBIT_PI_NODE_PATH = originalNode
  if (originalPi === undefined) delete process.env.ORBIT_PI_CLI_PATH
  else process.env.ORBIT_PI_CLI_PATH = originalPi
  if (originalHang === undefined) delete process.env.FIXTURE_HANG
  else process.env.FIXTURE_HANG = originalHang
})

afterAll(() => {
  if (originalEntry === undefined) delete process.env.ORBIT_SUBAGENT_ENTRY
  else process.env.ORBIT_SUBAGENT_ENTRY = originalEntry
  for (const [name, value] of ambientAgentEnv) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
})

describe("collaboration surface", () => {
  test("exposes the Codex V2 tool set and injects orchestration only when enabled", async () => {
    const tools: string[] = []
    let spawnExecutionMode: string | undefined
    const handlers = new Map<string, (event: unknown) => unknown>()
    let active: string[] = []
    const pi = {
      registerTool: (tool: { name: string; executionMode?: string }) => {
        tools.push(tool.name)
        if (tool.name === "spawn_agent") spawnExecutionMode = tool.executionMode
      },
      on: (name: string, handler: (event: unknown) => unknown) => handlers.set(name, handler),
      getActiveTools: () => active,
      sendMessage: () => {},
    }
    registerSubagentTools(pi as never)
    // Collaboration tool surface: Codex V2 six + runtime define_subagent (still no batch spawn_agents).
    expect(tools).toEqual([...SUBAGENT_TOOL_NAMES])
    expect([...SUBAGENT_TOOL_NAMES]).toHaveLength(7)
    expect(tools).toContain("define_subagent")
    expect(tools).not.toContain("spawn_agents")
    expect(spawnExecutionMode).toBe("sequential")

    const beforeStart = handlers.get("before_agent_start") as (event: { systemPrompt: string; systemPromptOptions: { sections: Record<string, string> } }) => Promise<unknown>
    const event = () => ({ systemPrompt: "base", systemPromptOptions: { sections: {} as Record<string, string> } })
    const inactive = event()
    expect(await beforeStart(inactive)).toBeUndefined()
    expect(inactive.systemPromptOptions.sections.multi_agent_mode).toBeUndefined()
    active = [...SUBAGENT_TOOL_NAMES]
    const enabled = event()
    expect(await beforeStart(enabled)).toBeUndefined()
    expect(enabled.systemPromptOptions.sections.multi_agent_mode).toContain("You are the supervisor")
  })

  test("tells the supervisor that results arrive as messages, not tool results", async () => {
    const tools: Array<{ name: string; description: string }> = []
    const pi = { registerTool: (tool: { name: string; description: string }) => tools.push(tool), on: () => {}, getActiveTools: () => [], sendMessage: () => {} }
    registerSubagentTools(pi as never)
    const spawn = tools.find((tool) => tool.name === "spawn_agent")!
    expect(spawn.description).toContain("delivered to you later as a separate message")
    const wait = tools.find((tool) => tool.name === "wait_agent")!
    expect(wait.description).toContain("never worker content")
  })

  test("warns every agent that the working directory is shared", async () => {
    const handlers = new Map<string, (event: unknown) => unknown>()
    let active: string[] = []
    const pi = {
      registerTool: () => {},
      on: (name: string, handler: (event: unknown) => unknown) => handlers.set(name, handler),
      getActiveTools: () => active,
      sendMessage: () => {},
    }
    registerSubagentTools(pi as never)
    const beforeStart = handlers.get("before_agent_start") as (event: { systemPrompt: string; systemPromptOptions: { sections: Record<string, string> } }) => Promise<unknown>
    active = [...SUBAGENT_TOOL_NAMES]

    const rootEvent = { systemPrompt: "base", systemPromptOptions: { sections: {} as Record<string, string> } }
    await beforeStart(rootEvent)
    const root = rootEvent.systemPromptOptions.sections.multi_agent_mode
    expect(root).toContain("All agents share the same directory")
    expect(root).toContain("edits made by one agent are immediately visible to all other agents")
    expect(root).toContain(`up to ${MAX_ACTIVE_CHILDREN} workers can be active at once`)
    expect(root).toContain("prefer short waits with visible progress updates")
    expect(root).toContain("Delegation is not the end of the task")
    expect(root).toContain("main agent owns user-facing communication")
    expect(root).toContain("After a progress report, continue the current Agent Loop")
    expect(root).toContain("Do not narrate every tool call")
    expect(root).not.toContain("You can also end your turn after delegating")
    expect(root).not.toContain("prefer longer waits")

    // Workers can spawn too, so they need the same warning.
    process.env.PI_GUI_SUBAGENT = "1"
    const childEvent = { systemPrompt: "base", systemPromptOptions: { sections: {} as Record<string, string> } }
    await beforeStart(childEvent)
    delete process.env.PI_GUI_SUBAGENT
    const child = childEvent.systemPromptOptions.sections.multi_agent_mode
    expect(child).toContain("You are a specialist")
    expect(child).toContain("All agents share the same directory")
    expect(child).toContain(`up to ${MAX_ACTIVE_CHILDREN} workers can be active at once`)
  })

  test("caps model-visible child output while preserving a transcript pointer", () => {
    const output = modelVisibleOutput("内容".repeat(30_000))
    expect(Buffer.byteLength(output, "utf8")).toBeLessThan(52 * 1024)
    expect(output).toContain("完整内容保留在子会话中")
  })
})

describe("asynchronous delegation", () => {
  test("spawn returns before the worker finishes, and the result is delivered later", async () => {
    const paths = await fixture()
    useFakePi()
    const delivered: Array<{ node: AgentNode; output: string }> = []
    const runtime = makeRuntime(paths.parentSession, (node, output) => delivered.push({ node, output }))

    const started = await runtime.spawn({ name: "unit_tests", task: "补单测", cwd: paths.cwd })
    // The tool result carries an identity, never the answer.
    expect(started.output).toBe("")
    expect(started.agent.status).toBe("running")
    expect(delivered).toHaveLength(0)

    expect(await until(() => delivered.length > 0)).toBe(true)
    expect(delivered[0].output).toBe("result-1")
    expect(delivered[0].node.status).toBe("completed")
    expect(delivered[0].node.name).toBe("unit_tests")
    expect(delivered[0].node.path).toBe("/root/unit_tests")
  })

  test("wait_agent returns a signal, exactly like Codex, and leaks no worker content", async () => {
    const paths = await fixture()
    useFakePi()
    const runtime = makeRuntime(paths.parentSession)
    await runtime.spawn({ name: "alpha", task: "a", cwd: paths.cwd })

    const outcome = await runtime.waitForUpdate(4_000)
    // The model-visible text is Codex's contract: a signal, never a report.
    expect(outcome.message).toBe("Wait completed.")
    expect(outcome.timedOut).toBe(false)
    expect(outcome.message).not.toContain("alpha")
    expect(outcome.message).not.toContain("result-1")
    // Who finished is structured data, so the UI keeps the detail.
    expect(outcome.updated.map((node) => node.name)).toEqual(["alpha"])
  })

  test("wait_agent times out while workers are still running", async () => {
    const paths = await fixture()
    useFakePi()
    process.env.FIXTURE_HANG = "1"
    const runtime = makeRuntime(paths.parentSession)
    await runtime.spawn({ name: "stuck", task: "never finishes", cwd: paths.cwd })

    const outcome = await runtime.waitForUpdate(150)
    expect(outcome.timedOut).toBe(true)
    expect(outcome.message).toBe("Wait timed out.")
  })

  test("wait_agent reports immediately when there are no live agents", async () => {
    const paths = await fixture()
    const runtime = makeRuntime(paths.parentSession)
    const outcome = await runtime.waitForUpdate(50)
    expect(outcome.timedOut).toBe(false)
    expect(outcome.message).toBe("No live agents.")
  })

  test("two concurrent waits are both woken by one completion", async () => {
    const paths = await fixture()
    useFakePi()
    const runtime = makeRuntime(paths.parentSession)
    await runtime.spawn({ name: "solo", task: "a", cwd: paths.cwd })

    // Models do emit parallel wait_agent calls; a single waiter slot would leave
    // the first one blocked until its timeout and report a false timeout.
    const [first, second] = await Promise.all([runtime.waitForUpdate(4_000), runtime.waitForUpdate(4_000)])
    expect(first.timedOut).toBe(false)
    expect(second.timedOut).toBe(false)
    expect(first.message).toBe("Wait completed.")
    expect(second.message).toBe("Wait completed.")
  })

  test("an aborted wait reports an interruption instead of a timeout", async () => {
    const paths = await fixture()
    useFakePi()
    process.env.FIXTURE_HANG = "1"
    const runtime = makeRuntime(paths.parentSession)
    await runtime.spawn({ name: "stuck", task: "never finishes", cwd: paths.cwd })

    const controller = new AbortController()
    const waiting = runtime.waitForUpdate(4_000, controller.signal)
    setTimeout(() => controller.abort(), 30)
    const outcome = await waiting
    expect(outcome.interrupted).toBe(true)
    expect(outcome.timedOut).toBe(false)
    expect(outcome.message).toBe("Wait interrupted by new input.")
  })

  test("send_message to a settled worker queues for the next follow-up instead of claiming delivery", async () => {
    const paths = await fixture()
    useFakePi()
    const runtime = makeRuntime(paths.parentSession)
    const node = await runtime.spawn({ name: "idle", task: "a", cwd: paths.cwd })
    expect(await until(() => runtime.snapshot().recent.some((entry) => entry.name === "idle"))).toBe(true)

    const queued = await runtime.send(node.agent.id, "one more thing", "steer")
    expect(queued.status).toBe("completed")
    expect(queued.summary).toContain("followup_task")
  })

  test("the tree budget stops a fan-out that the per-process limit would allow", async () => {
    const paths = await fixture()
    useFakePi()
    const previousLimit = process.env.PI_GUI_AGENT_TREE_LIMIT
    process.env.PI_GUI_AGENT_TREE_LIMIT = "2"
    process.env.FIXTURE_HANG = "1"
    try {
      const runtime = makeRuntime(paths.parentSession)
      await runtime.spawn({ name: "one", task: "a", cwd: paths.cwd })
      await runtime.spawn({ name: "two", task: "b", cwd: paths.cwd })
      // The per-process limit is 8, so only the tree budget can refuse this one.
      await expect(runtime.spawn({ name: "three", task: "c", cwd: paths.cwd })).rejects.toThrow(
        /整棵 agent 树的并发已满/,
      )
    } finally {
      if (previousLimit === undefined) delete process.env.PI_GUI_AGENT_TREE_LIMIT
      else process.env.PI_GUI_AGENT_TREE_LIMIT = previousLimit
    }
  })

  test("a settled worker is reclaimed after the idle grace period", async () => {
    const paths = await fixture()
    useFakePi()
    const previousTtl = process.env.ORBIT_PI_IDLE_WORKER_TTL_MS
    process.env.ORBIT_PI_IDLE_WORKER_TTL_MS = "150"
    try {
      const runtime = makeRuntime(paths.parentSession)
      await runtime.spawn({ name: "shortlived", task: "a", cwd: paths.cwd })
      expect(await until(() => runtime.snapshot().recent.some((entry) => entry.name === "shortlived"))).toBe(true)

      // The idle reclaimer drops the process without touching the record.
      expect(await until(() => !runtime.liveAgentNames().some((line) => line.startsWith("shortlived")), 5_000)).toBe(true)
      expect(runtime.snapshot().recent.some((entry) => entry.name === "shortlived")).toBe(true)
    } finally {
      if (previousTtl === undefined) delete process.env.ORBIT_PI_IDLE_WORKER_TTL_MS
      else process.env.ORBIT_PI_IDLE_WORKER_TTL_MS = previousTtl
    }
  })

  test("a second follow-up turn reports again", async () => {
    const paths = await fixture()
    useFakePi()
    const delivered: string[] = []
    const runtime = makeRuntime(paths.parentSession, (_node, output) => delivered.push(output))
    const started = await runtime.spawn({ name: "worker", task: "first", cwd: paths.cwd })
    expect(await until(() => delivered.length === 1)).toBe(true)

    await runtime.send(started.agent.id, "again", "followUp")
    expect(await until(() => delivered.length === 2)).toBe(true)
    expect(delivered).toEqual(["result-1", "result-2"])
  })

  test("steering an idle worker queues without starting a turn", async () => {
    const paths = await fixture()
    useFakePi()
    const delivered: string[] = []
    const runtime = makeRuntime(paths.parentSession, (_node, output) => delivered.push(output))
    const started = await runtime.spawn({ name: "worker", task: "first", cwd: paths.cwd })
    expect(await until(() => delivered.length === 1)).toBe(true)

    await runtime.send(started.agent.id, "note for later", "steer")
    await new Promise((resolve) => setTimeout(resolve, 80))
    expect(delivered).toHaveLength(1)

    // The queued note rides along with the next task instead of being lost.
    await runtime.send(started.agent.id, "second task", "followUp")
    expect(await until(() => delivered.length === 2)).toBe(true)
    const prompts = await spawnedPrompts(paths.root, started.agent.id)
    expect(prompts).toContain("note for later")
    expect(prompts.indexOf("note for later")).toBeLessThan(prompts.indexOf("second task"))
  })
})

describe("context inheritance", () => {
  test("forks a filtered copy of the supervisor session and drops tool payloads", async () => {
    const paths = await fixture()
    await seedParentSession(paths.parentSession)
    useFakePi()
    const runtime = makeRuntime(paths.parentSession)

    const started = await runtime.spawn({ name: "worker", task: "写单测", cwd: paths.cwd })
    const argv = await spawnArgv(paths.root, started.agent.id)
    expect(argv).toContain("--fork")
    const fork = argv[argv.indexOf("--fork") + 1]
    // The fork source lives beside the worker, never the supervisor's own file.
    expect(fork).toBe(join(paths.root, "sessions", "subagents", started.agent.id, "fork-source.jsonl"))
    expect(fork).not.toBe(paths.parentSession)

    const content = await readFile(fork, "utf8")
    expect(content).toContain("把登录按钮改成蓝色")
    expect(content).toContain("改完了，顺便补个单测。")
    // Codex-style: the conversation is inherited, tool traffic is not.
    expect(content).not.toContain("SECRET_TOOL_PAYLOAD")
    expect(content).not.toContain("toolResult")

    const prompt = await spawnedPrompts(paths.root, started.agent.id)
    expect(prompt).toContain("你已继承父 agent 的对话上下文摘要")
    expect(prompt).not.toContain("含工具调用与结果")
    expect(prompt).not.toContain("父 Agent 上下文")
  })

  test("the filtered fork is a linear chain so Pi can still walk it", async () => {
    const paths = await fixture()
    await seedParentSession(paths.parentSession)
    const { content } = filterForkSession(await readFile(paths.parentSession, "utf8"))
    const entries = content.trim().split("\n").map((line) => JSON.parse(line) as { id?: string; parentId?: string | null })
    const body = entries.slice(1)
    expect(body[0].parentId).toBeNull()
    for (let index = 1; index < body.length; index += 1) {
      expect(body[index].parentId).toBe(body[index - 1].id)
    }
  })

  test("context: isolated starts empty and still works without a parent session", async () => {
    const paths = await fixture()
    useFakePi()
    const runtime = makeRuntime(paths.parentSession)
    const isolated = await runtime.spawn({ name: "solo", task: "standalone", cwd: paths.cwd, context: "isolated" })
    expect(await spawnArgv(paths.root, isolated.agent.id)).not.toContain("--fork")
    expect(await spawnedPrompts(paths.root, isolated.agent.id)).not.toContain("你已继承")

    // Parent session file is never written in this fixture: Pi persists lazily.
    expect(existsSync(paths.parentSession)).toBe(false)
    const fallback = await runtime.spawn({ name: "fallback", task: "inherit anyway", cwd: paths.cwd })
    expect(await spawnArgv(paths.root, fallback.agent.id)).not.toContain("--fork")
  })
})

describe("agent addressing and lifecycle", () => {
  test("resolves targets by agent id or unique task name", async () => {
    const paths = await fixture()
    useFakePi()
    const runtime = makeRuntime(paths.parentSession)
    const started = await runtime.spawn({ name: "worker", task: "x", cwd: paths.cwd })

    expect(runtime.resolveAgentId(started.agent.id)).toBe(started.agent.id)
    expect(runtime.resolveAgentId("worker")).toBe(started.agent.id)
    expect(() => runtime.resolveAgentId("missing")).toThrow("找不到 agent")
    expect(() => runtime.resolveAgentId("  ")).toThrow("不能为空")
  })

  test("assigns Codex-style canonical paths and addresses them like Codex does", async () => {
    const paths = await fixture()
    useFakePi()
    const runtime = makeRuntime(paths.parentSession)
    const started = await runtime.spawn({ name: "unit_tests", task: "x", cwd: paths.cwd })

    expect(started.agent.path).toBe("/root/unit_tests")
    // The supervisor is /root, so its children hang directly off it.
    expect(runtime.selfPath).toBe("/root")
    // Absolute path, path relative to the supervisor, and the opaque id all work.
    expect(runtime.resolveAgentId("/root/unit_tests")).toBe(started.agent.id)
    expect(runtime.resolveAgentId("unit_tests")).toBe(started.agent.id)
    expect(runtime.resolveAgentId(started.agent.id)).toBe(started.agent.id)
    expect(() => runtime.resolveAgentId("/root/missing")).toThrow("找不到 agent")
    expect(runtime.liveAgentNames()).toEqual(["/root/unit_tests [running]"])
  })

  test("a worker's children hang off its own path, not the root", async () => {
    const paths = await fixture()
    useFakePi()
    // A worker process receives its path through PI_GUI_AGENT_PATH.
    const runtime = new SubagentRuntime("parent", () => {}, paths.parentSession, { selfPath: "/root/researcher" })
    runtimes.push(runtime)
    const child = await runtime.spawn({ name: "worker", task: "x", cwd: paths.cwd })
    expect(child.agent.path).toBe("/root/researcher/worker")
    expect(runtime.resolveAgentId("worker")).toBe(child.agent.id)
    expect(runtime.resolveAgentId("/root/researcher/worker")).toBe(child.agent.id)
    expect(runtime.liveAgentNames()).toEqual(["/root/researcher/worker [running]"])
  })

  test("rejects a task name that cannot be an agent path segment", async () => {
    const paths = await fixture()
    useFakePi()
    const runtime = makeRuntime(paths.parentSession)
    // Codex rejects rather than rewrites, so the model learns the rule.
    await expect(runtime.spawn({ name: "unit-tests", task: "x", cwd: paths.cwd })).rejects.toThrow("lowercase letters")
    await expect(runtime.spawn({ name: "root", task: "x", cwd: paths.cwd })).rejects.toThrow("reserved")
    expect(runtime.snapshot().active).toHaveLength(0)
  })

  test("rejects ambiguous task names instead of guessing", async () => {
    const paths = await fixture()
    useFakePi()
    const runtime = makeRuntime(paths.parentSession)
    await runtime.spawn({ name: "dup", task: "one", cwd: paths.cwd })
    await runtime.spawn({ name: "dup", task: "two", cwd: paths.cwd })
    expect(() => runtime.resolveAgentId("dup")).toThrow("不唯一")
  })

  test("interrupts a running worker and publishes an aborted state", async () => {
    const paths = await fixture()
    useFakePi()
    process.env.FIXTURE_HANG = "1"  // The worker must still be running when the interrupt reaches it.
    const runtime = makeRuntime(paths.parentSession)
    const started = await runtime.spawn({ name: "long", task: "never", cwd: paths.cwd })
    expect(runtime.snapshot().active).toHaveLength(1)

    const interrupted = await runtime.interrupt(started.agent.id)
    expect(interrupted.status).toBe("aborted")
    expect(runtime.snapshot().active).toHaveLength(0)
    expect(runtime.snapshot().recent[0]?.endedAt).toEqual(expect.any(Number))
  })

  test("a new user turn never kills workers, and eviction only touches finished ones", async () => {
    const paths = await fixture()
    useFakePi()
    const runtime = makeRuntime(paths.parentSession)

    // A live worker must survive a new user turn. The GUI sends its mode-sync
    // prompts concurrently with the user's message, so reclaiming on input once
    // raced a spawn and killed running workers.
    process.env.FIXTURE_HANG = "1"
    const running = await runtime.spawn({ name: "busy", task: "long", cwd: paths.cwd })
    runtime.beginUserTurn()
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(runtime.snapshot().active.map((node) => node.id)).toEqual([running.agent.id])
    expect(runtime.resolveAgentId(running.agent.id)).toBe(running.agent.id)
  })

  test("a new user turn drops the previous turn's workers from the published snapshot", async () => {
    const paths = await fixture()
    useFakePi()
    const published: AgentSnapshot[] = []
    const runtime = makeRuntime(paths.parentSession, undefined, (snapshot) => published.push(snapshot))

    const first = await runtime.spawn({ name: "first", task: "quick", cwd: paths.cwd })
    expect(await until(() => runtime.snapshot().recent.length === 1)).toBe(true)
    expect(runtime.snapshot().recent[0]?.id).toBe(first.agent.id)

    // `recent` used to be "every settled worker, capped at 80", so a message sent
    // seconds ago displayed workers from minutes earlier. The fold belongs to the
    // new turn, so the new turn starts with nothing settled in it.
    runtime.beginUserTurn()
    expect(runtime.snapshot().recent).toHaveLength(0)
    // The GUI is told straight away rather than on the 64ms publish throttle,
    // otherwise a stale row survives into the first frame of the new turn.
    expect(published.at(-1)?.recent).toHaveLength(0)
    // Only the published list is scoped: the worker stays addressable by id and
    // path, because follow-up turns still have to reach it.
    expect(runtime.resolveAgentId(first.agent.id)).toBe(first.agent.id)
    expect(runtime.resolveAgentId(`/root/first`)).toBe(first.agent.id)

    // A worker that settles in the new turn does belong to it.
    const second = await runtime.spawn({ name: "second", task: "quick", cwd: paths.cwd })
    expect(await until(() => runtime.snapshot().recent.length === 1)).toBe(true)
    expect(runtime.snapshot().recent[0]?.id).toBe(second.agent.id)
  })

  test("eviction bounds live processes without touching active workers", async () => {
    const paths = await fixture()
    useFakePi()
    const runtime = makeRuntime(paths.parentSession)
    const started = []
    for (let index = 0; index < 13; index += 1) {
      started.push(await runtime.spawn({ name: `w${index}`, task: "quick", cwd: paths.cwd }))
      expect(await until(() => runtime.snapshot().recent.length === index + 1)).toBe(true)
    }
    // The oldest finished worker is gone; the newest is still addressable.
    expect(() => runtime.resolveAgentId(started[0].agent.id)).toThrow()
    expect(runtime.resolveAgentId(started[12].agent.id)).toBe(started[12].agent.id)
  })

  test("delivers each worker result through pi.sendMessage with turn triggering", async () => {
    const paths = await fixture()
    await seedParentSession(paths.parentSession)
    useFakePi()

    const registered = new Map<string, { execute: (...args: unknown[]) => Promise<unknown> }>()
    const sent: Array<{ message: Record<string, unknown>; options: Record<string, unknown> | undefined }> = []
    const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>()
    const pi = {
      registerTool: (tool: { name: string; execute: (...args: unknown[]) => Promise<unknown> }) => registered.set(tool.name, tool),
      on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => handlers.set(name, handler),
      getActiveTools: () => [...SUBAGENT_TOOL_NAMES],
      sendMessage: (message: Record<string, unknown>, options?: Record<string, unknown>) => sent.push({ message, options }),
    }
    registerSubagentTools(pi as never)

    const statuses: string[] = []
    const ctx = {
      cwd: paths.cwd,
      model: { provider: "fixture", id: "m" },
      thinkingLevel: "off",
      sessionManager: { getSessionId: () => "parent", getSessionFile: () => paths.parentSession },
      ui: { setStatus: (key: string) => statuses.push(key) },
    }

    try {
      const result = (await registered.get("spawn_agent")!.execute("call-1", { task_name: "worker", message: "do it" }, undefined, undefined, ctx)) as {
        content: Array<{ text: string }>
      }
      // The tool result is an acknowledgement, not the answer.
      expect(result.content[0].text).toContain("will arrive as a separate FINAL_ANSWER message")
      expect(result.content[0].text).not.toContain("result-1")
      expect(sent).toHaveLength(0)

      expect(await until(() => sent.length > 0)).toBe(true)
      const delivered = sent[0]
      expect(delivered.message.customType).toBe("subagent_result")
      expect(delivered.message.content).toEqual([{ type: "text", text: expect.stringContaining("Message Type: FINAL_ANSWER") }])
      expect((delivered.message.content as Array<{ text: string }>)[0].text).toContain("result-1")
      // Codex's delivery contract: inject into context and start a turn if idle.
      expect(delivered.options).toEqual({ triggerTurn: true })
      // The payload stays visible so the work fold can show it; it must not be
      // hidden, or the report would be unreachable outside the child session.
      expect(delivered.message.display).toBe(true)
      expect(statuses).toContain("gui-agents")
    } finally {
      await handlers.get("session_shutdown")?.({}, ctx)
    }
  })

  test("a new top-level user turn resets the tree, but an injected result does not", async () => {
    useFakePi()
    const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>()
    const pi = { registerTool: () => {}, on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => handlers.set(name, handler), getActiveTools: () => [], sendMessage: () => {} }
    registerSubagentTools(pi as never)
    const input = handlers.get("input")!
    // Only real user input resets; extension-injected results and streaming
    // steers must leave the running tree alone.
    expect(await input({ streamable: true, source: "rpc", streamingBehavior: "steer" }, {})).toBeUndefined()
    expect(await input({ source: "extension" }, {})).toBeUndefined()
    expect(await input({ source: "rpc" }, {})).toBeUndefined()
  })

  test("restores capability-bearing built-ins without re-enabling extension discovery", async () => {
    const paths = await fixture()
    useFakePi()
    const runtime = makeRuntime(paths.parentSession)
    const started = await runtime.spawn({ name: "worker", task: "x", cwd: paths.cwd })
    const argv = await spawnArgv(paths.root, started.agent.id)

    // `--no-extensions` stays: discovery must remain off so Orbit's own GUI
    // extension cannot register itself inside a worker.
    expect(argv).toContain("--no-extensions")
    // ...but the built-ins a worker needs to match its supervisor come back.
    const extensions = argv.flatMap((arg, index) => (arg === "--extension" ? [argv[index + 1]] : []))
    expect(extensions).toContain("builtin:mcp")
    expect(extensions).toContain("builtin:codemode")
    expect(extensions).toContain("builtin:tool-search")
    expect(extensions).toContain("builtin:llama.cpp")
    // The worker's own control surface is the only file extension.
    expect(extensions.filter((name) => name.endsWith(".ts"))).toHaveLength(1)
    expect(extensions.some((name) => name.includes("gui-extension"))).toBe(false)
  })

  test("passes the worker model as --provider/--model instead of one joined reference", async () => {
    const paths = await fixture()
    useFakePi()
    const runtime = makeRuntime(paths.parentSession)
    // Orbit's custom provider `Deepseek` only differs in case from the built-in
    // catalog provider `deepseek`. Joined into `Deepseek/deepseek-flash`, Pi
    // lowercases the prefix and binds the catalog provider, which has no key in
    // auth.json — the worker then dies with "No API key found for deepseek".
    const started = await runtime.spawn({ name: "worker", task: "x", cwd: paths.cwd, model: { provider: "Deepseek", id: "deepseek-flash" } })
    const argv = await spawnArgv(paths.root, started.agent.id)
    expect(argv).not.toContain("Deepseek/deepseek-flash")
    expect(argv[argv.indexOf("--provider") + 1]).toBe("Deepseek")
    expect(argv[argv.indexOf("--model") + 1]).toBe("deepseek-flash")
  })

  test("keeps model ids that contain slashes intact", async () => {
    const paths = await fixture()
    useFakePi()
    const runtime = makeRuntime(paths.parentSession)
    const started = await runtime.spawn({ name: "worker", task: "x", cwd: paths.cwd, model: parseModelReference("llmgate/devin/gpt-5.5") })
    const argv = await spawnArgv(paths.root, started.agent.id)
    expect(argv[argv.indexOf("--provider") + 1]).toBe("llmgate")
    expect(argv[argv.indexOf("--model") + 1]).toBe("devin/gpt-5.5")
  })

  test("publishes snapshots for the activity panel", async () => {
    const paths = await fixture()
    useFakePi()
    const snapshots: AgentSnapshot[] = []
    const runtime = makeRuntime(paths.parentSession, undefined, (snapshot) => snapshots.push(structuredClone(snapshot)))
    const started = await runtime.spawn({ name: "worker", task: "inspect", cwd: paths.cwd })
    // Snapshot publication is throttled to 64 ms, so poll rather than assume.
    expect(await until(() => snapshots.some((snapshot) => snapshot.active.some((agent) => agent.status === "running")))).toBe(true)
    expect(started.agent.sessionPath).toMatch(/[\\/]subagents[\\/]/)
  })

  test("keeps thinking_delta isolated from streamingText and clears thinking on tool-only message_end", () => {
    const streams: Array<{ streamingThinking: string | undefined; streamingText: string | undefined } | null> = []
    const runtime = new SubagentRuntime("parent", () => {}, undefined, {
      onStreamUpdate: (stream) => streams.push(stream ? { streamingThinking: stream.streamingThinking, streamingText: stream.streamingText } : null),
    })
    runtimes.push(runtime)

    const node: AgentNode = {
      id: "agent-stream-test",
      path: "/root/code_review",
      parentId: null,
      name: "code_review",
      task: "review",
      status: "running",
      summary: "",
      startedAt: Date.now(),
      turn: 1,
      childrenIds: [],
    }
    const handle = {
      output: "",
      lastProgress: "",
      streamingText: "",
      streamingThinking: "",
      liveEntries: [],
    }
    // 挂入内部表并设为当前观察目标，验证 handleEvent 实时流隔离与清理行为。
    const internal = runtime as unknown as {
      nodes: Map<string, AgentNode>
      children: Map<string, typeof handle>
      handleEvent: (n: AgentNode, h: typeof handle, e: Record<string, unknown>) => void
    }
    internal.nodes.set(node.id, node)
    internal.children.set(node.id, handle)
    runtime.watchStream(node.id)
    streams.length = 0

    internal.handleEvent(node, handle, {
      type: "message_update",
      assistantMessageEvent: { type: "thinking_delta", delta: "先检查 SVG 几何参数" },
    })
    expect(handle.streamingThinking).toBe("先检查 SVG 几何参数")
    expect(handle.streamingText).toBe("")

    internal.handleEvent(node, handle, {
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", delta: "审查完成，无阻塞问题。" },
    })
    expect(handle.streamingThinking).toBe("先检查 SVG 几何参数")
    expect(handle.streamingText).toBe("审查完成，无阻塞问题。")

    // 工具调用轮没有 text 内容时，message_end 必须清空 streamingThinking 并立即推送给侧栏。
    handle.streamingText = ""
    streams.length = 0
    internal.handleEvent(node, handle, {
      type: "message_end",
      message: { role: "assistant", content: [{ type: "thinking", thinking: "先检查 SVG 几何参数" }, { type: "toolCall", id: "t1", name: "bash" }] },
    })
    expect(handle.streamingThinking).toBe("")
    expect(handle.streamingText).toBe("")
    expect(streams.at(-1)).toEqual({ streamingThinking: undefined, streamingText: undefined })
  })
})
