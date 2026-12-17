import { afterEach, expect, test } from "bun:test"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import net from "node:net"
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager } from "@earendil-works/pi-coding-agent"
import { USER_COMMUNICATION_GUIDELINE } from "../src-tauri/resources/steering.ts"

const ENV_KEYS = [
  "PI_CODING_AGENT_DIR", "PI_GUI_SUBAGENT", "ORBIT_SHADOW_DYNAMIC_V3",
  "ORBIT_SHADOW_V3_SESSION_ID", "ORBIT_SHADOW_V3_ROOT_MAP",
  "ORBIT_SHADOW_IPC_PORT", "ORBIT_SHADOW_IPC_TOKEN", "ORBIT_SHADOW_CONNECTION_ID",
] as const

const savedEnv = new Map<string, string | undefined>()
const savedArgv1 = process.argv[1]
let cleanup: (() => void) | undefined

afterEach(() => {
  cleanup?.()
  cleanup = undefined
  for (const key of ENV_KEYS) {
    const value = savedEnv.get(key)
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  savedEnv.clear()
  process.argv[1] = savedArgv1
})

function setEnv(key: string, value: string | undefined) {
  if (!savedEnv.has(key)) savedEnv.set(key, process.env[key])
  if (value === undefined) delete process.env[key]
  else process.env[key] = value
}

const TAGS = [
  "orbit_worktree", "multi_agent_mode", "browser_use_mode", "computer_use_mode",
  "fast_search", "user_communication", "current_date", "attached_roots",
  "early_handler", "late_handler",
] as const

function occurrences(text: string, tag: string) {
  return text.split(`<${tag}>`).length - 1
}

test("real provider request keeps every prompt section and lets handlers after gui-extension add theirs", async () => {
  for (const key of ENV_KEYS) savedEnv.set(key, process.env[key])
  const dir = mkdtempSync(join(tmpdir(), "orbit-prompt-sections-"))
  const project = join(dir, "project")
  const worktree = join(dir, "worktree")
  const extraRoot = join(dir, "extra")
  const agentDir = join(dir, "agent")
  mkdirSync(project); mkdirSync(worktree); mkdirSync(extraRoot); mkdirSync(agentDir)

  const ipc = net.createServer(socket => {
    socket.setEncoding("utf8")
    let buffer = ""
    socket.on("data", chunk => {
      buffer += chunk
      while (buffer.includes("\n")) {
        const index = buffer.indexOf("\n")
        buffer = buffer.slice(index + 1)
        socket.write(`${JSON.stringify({ ok: true, result: { status: "completed", merged: false, synced: false } })}\n`)
      }
    })
  })
  await new Promise<void>(done => ipc.listen(0, "127.0.0.1", () => done()))

  const requests: any[] = []
  const provider = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const body = await request.json() as { messages?: Array<{ role?: string; content?: unknown }> }
      requests.push(body)
      const chunks = [
        { id: "c1", object: "chat.completion.chunk", created: 1, model: "mock-model", choices: [{ index: 0, delta: { role: "assistant", content: "OK" }, finish_reason: null }] },
        { id: "c1", object: "chat.completion.chunk", created: 1, model: "mock-model", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } },
      ].map(chunk => `data: ${JSON.stringify(chunk)}`).concat("data: [DONE]").join("\n\n") + "\n\n"
      return new Response(chunks, { headers: { "content-type": "text/event-stream" } })
    },
  })
  cleanup = () => {
    provider.stop(true)
    ipc.close()
    rmSync(dir, { recursive: true, force: true })
  }

  const baseUrl = `http://127.0.0.1:${provider.port}/v1`
  writeFileSync(join(agentDir, "models.json"), JSON.stringify({
    providers: {
      mock: {
        baseUrl, api: "openai-completions", authHeader: true,
        models: [{ id: "mock-model", name: "Mock", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 4096 }],
      },
    },
  }))
  writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ mock: { type: "api_key", key: "test" } }))
  writeFileSync(join(agentDir, "settings.json"), "{}")

  const sessionManager = SessionManager.inMemory(project)
  const sessionId = sessionManager.getSessionId()
  setEnv("PI_CODING_AGENT_DIR", agentDir)
  setEnv("PI_GUI_SUBAGENT", undefined)
  setEnv("ORBIT_SHADOW_DYNAMIC_V3", undefined)
  setEnv("ORBIT_SHADOW_V3_SESSION_ID", sessionId)
  setEnv("ORBIT_SHADOW_V3_ROOT_MAP", JSON.stringify({ [project]: worktree }))
  setEnv("ORBIT_SHADOW_IPC_PORT", String((ipc.address() as net.AddressInfo).port))
  setEnv("ORBIT_SHADOW_IPC_TOKEN", "test-token")
  setEnv("ORBIT_SHADOW_CONNECTION_ID", undefined)

  // gui-extension resolves pi's SettingsManager relative to argv[1]; point it at
  // the real pi entry so the real extension can be loaded in this test process.
  process.argv[1] = resolve("node_modules/@earendil-works/pi-coding-agent/dist/cli.js")
  const gui = (await import("../src-tauri/resources/gui-extension.ts")).default
  const runtime = await ModelRuntime.create({
    authPath: join(agentDir, "auth.json"),
    modelsPath: join(agentDir, "models.json"),
    allowModelNetwork: false,
    refreshOnCreate: false,
  })
  const model = runtime.getModel("mock", "mock-model")!
  const resourceLoader = new DefaultResourceLoader({
    cwd: project,
    agentDir,
    extensionFactories: [
      (pi: any) => {
        pi.registerCommand("probe-workspace", {
          description: "probe",
          handler: async () => {},
        })
        pi.on("before_agent_start", (event: any) => {
          event.systemPromptOptions.sections.early_handler = "early section survives"
        })
      },
      (pi: any) => gui(pi),
      (pi: any) => {
        pi.on("before_agent_start", (event: any) => {
          event.systemPromptOptions.sections.late_handler = "late section survives"
        })
      },
    ],
  })
  await resourceLoader.reload()
  expect(resourceLoader.getExtensions().errors).toEqual([])

  const { session } = await createAgentSession({
    cwd: project,
    agentDir,
    modelRuntime: runtime,
    model: model as never,
    resourceLoader,
    sessionManager,
  })
  try {
    await session.prompt("first prompt")
    expect(requests).toHaveLength(1)
    const body = requests[0]
    // Text parts are joined as text; stringifying the array would double the
    // JSON escaping of a Windows path and no longer match the prompt.
    const systemText = body.messages.filter((m: any) => m.role === "system").map((m: any) => typeof m.content === "string"
      ? m.content
      : Array.isArray(m.content)
        ? m.content.map((part: any) => (typeof part?.text === "string" ? part.text : "")).join("\n")
        : String(m.content)).join("\n")
    // Computer Use registers its tool on macOS only; elsewhere the section is
    // deliberately dropped, so it is expected only where the tool exists.
    for (const tag of TAGS.filter(tag => tag !== "computer_use_mode" || process.platform === "darwin")) {
      expect({ tag, count: occurrences(systemText, tag) }).toEqual({ tag, count: 1 })
    }
    // The prompt the model actually receives carries both mapped paths and the
    // handling rule for the shadow worktree. The root map is written with
    // forward slashes (Windows included), so both sides are compared that way.
    const slashes = (value: string) => value.replace(/\\/g, "/")
    const promptText = slashes(systemText)
    expect(promptText).toContain(`Original project workspace: ${JSON.stringify(slashes(project))}`)
    expect(promptText).toContain(`Session worktree to use instead: ${JSON.stringify(slashes(worktree))}`)
    expect(systemText).toContain("Treat the session worktree as the project root")
    expect(systemText).toContain("Orbit automatically checkpoints your worktree changes")
    expect(systemText).toContain("early section survives")
    expect(systemText).toContain("late section survives")
    // Agent Communication Upgrade: real request carries the full lifecycle
    // guideline and the delegation/waiting corrections.
    expect(systemText).toContain(USER_COMMUNICATION_GUIDELINE)
    expect(systemText).toContain("Delegation is not the end of the task")
    expect(systemText).toContain("prefer short waits with visible progress updates")
    expect(systemText).toContain("After a progress report, continue the current Agent Loop")
    expect(systemText).toContain("Do not narrate every tool call")
    expect(systemText).not.toContain("You can also end your turn after delegating")

    // A second run must not duplicate sections or carry stale conditional
    // sections after a mode is turned off.
    await session.prompt("/gui-computer-use-mode {\"enabled\":false}").catch(() => undefined)
    await session.prompt("second prompt")
    expect(requests.length).toBeGreaterThanOrEqual(2)
    const second = requests.at(-1)
    const secondSystem = second.messages.filter((m: any) => m.role === "system").map((m: any) => typeof m.content === "string" ? m.content : JSON.stringify(m.content)).join("\n")
    for (const tag of ["orbit_worktree", "multi_agent_mode", "browser_use_mode", "fast_search", "user_communication", "current_date", "early_handler", "late_handler"]) {
      expect({ tag, count: occurrences(secondSystem, tag) }).toEqual({ tag, count: 1 })
    }
    expect(occurrences(secondSystem, "computer_use_mode")).toBe(0)
  } finally {
    session.dispose()
  }
}, 30000)
