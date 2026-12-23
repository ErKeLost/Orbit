import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { describe, expect, test } from "bun:test"
import {
  canonicalPath,
  evaluateToolCall,
  GUARD_COMMAND,
  GUARD_PROMPT,
  GUARD_STATUS,
  isSecretPath,
  isWithin,
  parseGuardArgs,
  READONLY_TOOLS,
  registerSessionGuard,
  resolveLikePi,
} from "../src-tauri/resources/session-guard"

function project() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "orbit-guard-")))
  mkdirSync(join(root, "src"), { recursive: true })
  mkdirSync(join(root, ".git"), { recursive: true })
  writeFileSync(join(root, "src", "app.ts"), "export {}")
  writeFileSync(join(root, ".env"), "TOKEN=secret")
  writeFileSync(join(root, ".env.example"), "TOKEN=")
  writeFileSync(join(root, ".git", "config"), "[remote]")
  const outside = realpathSync(mkdtempSync(join(tmpdir(), "orbit-outside-")))
  writeFileSync(join(outside, "passwd"), "root:x")
  let hasLink = false
  try {
    symlinkSync(outside, join(root, "link"))
    hasLink = true
  } catch (error) {
    if (process.platform === "win32") {
      try {
        symlinkSync(outside, join(root, "link"), "junction")
        hasLink = true
      } catch (junctionError) {
        if ((junctionError as NodeJS.ErrnoException)?.code !== "EPERM") throw junctionError
      }
    } else {
      throw error
    }
  }
  return { root, outside, hasLink, policy: { root, cwd: root } }
}

describe("path resolution matches Pi's own tools", () => {
  test("strips @, expands ~ and file://, and resolves against the cwd", () => {
    expect(resolveLikePi("@src/a.ts", "/work/app")).toBe(resolve("/work/app", "src/a.ts"))
    expect(resolveLikePi("~/notes.md", "/work/app", "/Users/me")).toBe(resolve("/Users/me", "notes.md"))
    expect(resolveLikePi("~", "/work/app", "/Users/me")).toBe(resolve("/Users/me"))
    expect(resolveLikePi("file:///etc/passwd", "/work/app")).toBe(resolve("/etc/passwd"))
    expect(resolveLikePi("../other", "/work/app")).toBe(resolve("/work/other"))
    expect(resolveLikePi("/abs/x", "/work/app")).toBe(resolve("/abs/x"))
  })

  test("unicode spaces are normalised the way the tools do", () => {
    expect(resolveLikePi("src/my\u00A0file.ts", "/work/app")).toBe(resolve("/work/app", "src/my file.ts"))
  })

  test("canonicalPath follows symlinks and keeps a missing tail", () => {
    const { root, outside, hasLink } = project()
    if (hasLink) expect(canonicalPath(join(root, "link", "passwd"))).toBe(join(outside, "passwd"))
    expect(canonicalPath(join(root, "src", "new", "file.ts"))).toBe(join(root, "src", "new", "file.ts"))
  })

  test("isWithin accepts the root and its children only", () => {
    expect(isWithin("/work/app", "/work/app")).toBe(true)
    expect(isWithin("/work/app", "/work/app/src")).toBe(true)
    expect(isWithin("/work/app", "/work/app-other")).toBe(false)
    expect(isWithin("/work/app", "/work")).toBe(false)
  })
})

describe("secret files", () => {
  test("blocks credentials but keeps env templates readable", () => {
    for (const rel of [".env", ".env.local", "config/.env.production", "deploy/key.pem", "id_rsa", ".ssh/config", ".aws/credentials", ".git/config", "credentials.json", ".npmrc", ".dws/token"]) {
      expect(isSecretPath(rel)).toBe(true)
    }
    for (const rel of [".env.example", "src/app.ts", "docs/secrets-policy.md", "README.md", "src/environment.ts"]) {
      expect(isSecretPath(rel)).toBe(false)
    }
  })
})

describe("tool call verdicts", () => {
  test("allows the four read tools inside the project", () => {
    const { policy } = project()
    expect(evaluateToolCall("read", { path: "src/app.ts" }, policy)).toEqual({ block: false })
    expect(evaluateToolCall("read", { path: join(policy.root, "src", "app.ts") }, policy)).toEqual({ block: false })
    expect(evaluateToolCall("ls", {}, policy)).toEqual({ block: false })
    expect(evaluateToolCall("ls", { path: "." }, policy)).toEqual({ block: false })
    expect(evaluateToolCall("grep", { pattern: "foo|bar", glob: "**/*.ts" }, policy)).toEqual({ block: false })
    expect(evaluateToolCall("find", { pattern: "**/*.ts", path: "src" }, policy)).toEqual({ block: false })
  })

  test("blocks every other tool, however it was enabled", () => {
    const { policy } = project()
    for (const name of ["bash", "edit", "write", "gui_task", "browser_open", "codemode", "subagent", "web_search", "mcp__radius__query"]) {
      const verdict = evaluateToolCall(name, { command: "ls" }, policy)
      expect(verdict.block).toBe(true)
    }
  })

  test("blocks paths outside the project, however they are spelled", () => {
    const { policy } = project()
    for (const path of ["/etc/passwd", "../outside", "src/../../outside", "~/.ssh/id_rsa", "@/etc/hosts", "file:///etc/hosts", "~"]) {
      expect(evaluateToolCall("read", { path }, policy).block).toBe(true)
    }
    expect(evaluateToolCall("ls", { path: "/" }, policy).block).toBe(true)
    expect(evaluateToolCall("grep", { pattern: "x", path: ".." }, policy).block).toBe(true)
  })

  test("additional roots are readable, with the same secret-file rule", () => {
    const { outside, policy } = project()
    writeFileSync(join(outside, ".env"), "TOKEN=secret")
    const wide = { ...policy, roots: [outside] }
    expect(evaluateToolCall("read", { path: join(outside, "passwd") }, wide)).toEqual({ block: false })
    expect(evaluateToolCall("grep", { path: outside, pattern: "root" }, wide)).toEqual({ block: false })
    expect(evaluateToolCall("read", { path: join(outside, ".env") }, wide)).toMatchObject({ block: true, reason: expect.stringContaining("密钥") })
    expect(evaluateToolCall("read", { path: "/etc/passwd" }, wide)).toMatchObject({ block: true })
    expect(evaluateToolCall("read", { path: join(outside, "passwd") }, policy)).toMatchObject({ block: true, reason: expect.stringContaining("项目目录之外") })
  })

  test("a symlink inside the project does not lead out of it", () => {
    const { policy, hasLink } = project()
    if (!hasLink) return
    expect(evaluateToolCall("read", { path: "link/passwd" }, policy).block).toBe(true)
    expect(evaluateToolCall("ls", { path: "link" }, policy).block).toBe(true)
  })

  test("blocks secret files even inside the project", () => {
    const { policy } = project()
    expect(evaluateToolCall("read", { path: ".env" }, policy).block).toBe(true)
    expect(evaluateToolCall("read", { path: ".git/config" }, policy).block).toBe(true)
    expect(evaluateToolCall("read", { path: ".env.example" }, policy)).toEqual({ block: false })
  })

  test("blocks glob patterns that reach out of the search directory", () => {
    const { policy } = project()
    expect(evaluateToolCall("find", { pattern: "../**/*.ts" }, policy).block).toBe(true)
    expect(evaluateToolCall("find", { pattern: "/etc/*" }, policy).block).toBe(true)
    expect(evaluateToolCall("find", { pattern: "~/**" }, policy).block).toBe(true)
    expect(evaluateToolCall("grep", { pattern: "x", glob: "../*.env" }, policy).block).toBe(true)
    // grep 的 pattern 是正则：里面有 `..` 不是路径。
    expect(evaluateToolCall("grep", { pattern: "a\\.\\./b" }, policy)).toEqual({ block: false })
    expect(evaluateToolCall("grep", { pattern: "../x" }, policy)).toEqual({ block: false })
  })

  test("a missing or odd input does not slip through as an error", () => {
    const { policy } = project()
    expect(evaluateToolCall("read", undefined, policy)).toEqual({ block: false })
    expect(evaluateToolCall("read", "src/app.ts", policy)).toEqual({ block: false })
    expect(evaluateToolCall("read", { path: 12 }, policy)).toEqual({ block: false })
  })

  test("the reason names the tool or the path for the model", () => {
    const { policy } = project()
    const tool = evaluateToolCall("bash", {}, policy)
    const path = evaluateToolCall("read", { path: "/etc/passwd" }, policy)
    expect(tool.block && tool.reason).toContain("bash")
    expect(path.block && path.reason).toContain("/etc/passwd")
  })
})

describe("guard arguments", () => {
  test("off needs nothing; readonly defaults to the session directory", () => {
    const { root } = project()
    expect(parseGuardArgs('{"level":"off"}', root)).toEqual({ level: "off" })
    expect(parseGuardArgs('{"level":"readonly"}', root)).toEqual({ level: "readonly", root, roots: [] })
    expect(parseGuardArgs(JSON.stringify({ level: "readonly", root: join(root, "src") }), root)).toEqual({ level: "readonly", root: join(root, "src"), roots: [] })
  })

  test("additional roots widen the fence to the project's other directories, and nothing else", () => {
    const { root, outside } = project()
    expect(parseGuardArgs(JSON.stringify({ level: "readonly", root, roots: [outside, root, join(root, "src")] }), root)).toEqual({ level: "readonly", root, roots: [outside, join(root, "src")] })
    expect(parseGuardArgs(JSON.stringify({ level: "readonly", roots: [] }), root)).toEqual({ level: "readonly", root, roots: [] })
    expect(() => parseGuardArgs(JSON.stringify({ level: "readonly", roots: "not-a-list" }), root)).toThrow()
    expect(() => parseGuardArgs(JSON.stringify({ level: "readonly", roots: [""] }), root)).toThrow()
    expect(() => parseGuardArgs(JSON.stringify({ level: "readonly", roots: [42] }), root)).toThrow()
  })

  test("the fence can narrow but never widen", () => {
    const { root, outside, hasLink } = project()
    expect(() => parseGuardArgs(JSON.stringify({ level: "readonly", root: outside }), root)).toThrow()
    expect(() => parseGuardArgs(JSON.stringify({ level: "readonly", root: join(root, "..") }), root)).toThrow()
    if (hasLink) expect(() => parseGuardArgs(JSON.stringify({ level: "readonly", root: join(root, "link") }), root)).toThrow()
  })

  test("rejects unknown levels and broken JSON", () => {
    const { root } = project()
    expect(() => parseGuardArgs('{"level":"full"}', root)).toThrow()
    expect(() => parseGuardArgs("{", root)).toThrow()
    expect(() => parseGuardArgs("", root)).toThrow()
  })
})

type Handler = (event: any, ctx: any) => unknown

function harness(activeTools = ["read", "bash", "edit", "write", "grep", "find", "ls", "gui_task"]) {
  const handlers = new Map<string, Handler>()
  const commands = new Map<string, (args: string, ctx: any) => Promise<void>>()
  const statuses: Record<string, string> = {}
  let active = [...activeTools]
  const pi = {
    registerCommand: (name: string, command: { handler: (args: string, ctx: any) => Promise<void> }) => commands.set(name, command.handler),
    on: (name: string, handler: Handler) => handlers.set(name, handler),
    getAllTools: () => ["read", "bash", "edit", "write", "grep", "find", "ls", "gui_task"].map((name) => ({ name })),
    getActiveTools: () => [...active],
    setActiveTools: (names: string[]) => { active = [...names] },
  }
  registerSessionGuard(pi as never)
  const ctx = (cwd: string) => ({ cwd, waitForIdle: async () => {}, ui: { setStatus: (key: string, text: string) => { statuses[key] = text } } })
  return {
    active: () => active,
    status: () => JSON.parse(statuses[GUARD_STATUS] ?? "null"),
    run: (args: unknown, cwd: string) => commands.get(GUARD_COMMAND)!(JSON.stringify(args), ctx(cwd)),
    emit: (name: string, event: unknown, cwd: string) => handlers.get(name)?.(event, ctx(cwd)),
  }
}

describe("registered guard", () => {
  test("a single-turn guard blocks the tools without narrowing the session", async () => {
    const { root } = project()
    const original = ["read", "bash", "write"]
    const h = harness(original)
    await h.run({ level: "readonly", once: true }, root)
    // 不收窄激活集：Pi 会把这轮的工具集写进会话文件，收窄一次这个长期会话就再也长不回 bash。
    expect(h.active()).toEqual(original)
    expect(h.status()).toMatchObject({ armed: true, once: true })
    expect(h.emit("tool_call", { toolName: "bash" }, root)).toMatchObject({ block: true })
    expect(h.emit("tool_call", { toolName: "read", input: { path: "src/app.ts" } }, root)).toBeUndefined()
    h.emit("agent_settled", { aborted: true }, root)
    expect(h.active()).toEqual(original)
    expect(h.status()).toEqual({ armed: false })
    expect(h.emit("tool_call", { toolName: "bash" }, root)).toBeUndefined()
  })
  test("arming narrows the tool set, blocks the rest, and publishes its state", async () => {
    const { root } = project()
    const h = harness()
    await h.run({ level: "readonly", root }, root)
    expect(h.active()).toEqual([...READONLY_TOOLS])
    expect(h.status()).toEqual({ armed: true, level: "readonly", root, roots: [], tools: [...READONLY_TOOLS], blocked: 0 })
    // 拦下的次数记在状态里：起草结束时写进 notes，评估时看它，不看提示词怎么说。
    h.emit("tool_call", { toolName: "bash", input: { command: "ls" } }, root)
    expect(h.status()).toMatchObject({ blocked: 1 })
    expect(h.emit("tool_call", { toolName: "bash", input: { command: "ls" } }, root)).toMatchObject({ block: true })
    expect(h.emit("tool_call", { toolName: "gui_task", input: {} }, root)).toMatchObject({ block: true })
    expect(h.emit("tool_call", { toolName: "read", input: { path: "/etc/passwd" } }, root)).toMatchObject({ block: true })
    expect(h.emit("tool_call", { toolName: "read", input: { path: "src/app.ts" } }, root)).toBeUndefined()
  })

  test("arming with additional roots lets the session read them and says so in its status", async () => {
    const { root, outside } = project()
    const h = harness()
    await h.run({ level: "readonly", root, roots: [outside] }, root)
    expect(h.status()).toEqual({ armed: true, level: "readonly", root, roots: [outside], tools: [...READONLY_TOOLS], blocked: 0 })
    expect(h.emit("tool_call", { toolName: "read", input: { path: join(outside, "passwd") } }, root)).toBeUndefined()
    expect(h.emit("tool_call", { toolName: "read", input: { path: "/etc/passwd" } }, root)).toMatchObject({ block: true })
  })

  test("the guard still blocks when a switch re-enables tools behind its back", async () => {
    const { root } = project()
    const h = harness()
    await h.run({ level: "readonly", root }, root)
    // 例如「操作电脑」开关在新会话里把 gui_task 又加回了工具集。
    expect(h.emit("tool_call", { toolName: "gui_task", input: { task: "click" } }, root)).toMatchObject({ block: true })
  })

  test("disarming restores exactly the tools it replaced, and arming twice does not lose them", async () => {
    const { root } = project()
    const h = harness(["read", "bash", "ls"])
    await h.run({ level: "readonly", root }, root)
    await h.run({ level: "readonly", root }, root)
    await h.run({ level: "off" }, root)
    expect(h.active()).toEqual(["read", "bash", "ls"])
    expect(h.status()).toEqual({ armed: false })
    expect(h.emit("tool_call", { toolName: "bash", input: {} }, root)).toBeUndefined()
  })

  test("the system prompt only carries the rules while armed", async () => {
    const { root } = project()
    const h = harness()
    const event = () => ({ systemPrompt: "base", systemPromptOptions: { sections: {} as Record<string, string>, promptGuidelines: [], toolGuidelines: {} } })
    expect(h.emit("before_agent_start", event(), root)).toBeUndefined()
    await h.run({ level: "readonly", root }, root)
    const armed = event()
    expect(h.emit("before_agent_start", armed, root)).toBeUndefined()
    expect(armed.systemPromptOptions.sections.session_guard).toBe(GUARD_PROMPT)
    await h.run({ level: "off" }, root)
    const off = event()
    expect(h.emit("before_agent_start", off, root)).toBeUndefined()
    expect(off.systemPromptOptions.sections).toEqual({})
  })

  test("a replaced session starts unguarded", async () => {
    const { root } = project()
    const h = harness()
    await h.run({ level: "readonly", root }, root)
    h.emit("session_start", {}, root)
    expect(h.status()).toEqual({ armed: false })
    expect(h.emit("tool_call", { toolName: "bash", input: {} }, root)).toBeUndefined()
  })

  test("a fence outside the session directory is refused and nothing changes", async () => {
    const { root, outside } = project()
    const h = harness()
    await expect(h.run({ level: "readonly", root: outside }, root)).rejects.toThrow()
    expect(h.active()).toContain("bash")
    expect(h.emit("tool_call", { toolName: "bash", input: {} }, root)).toBeUndefined()
  })

  test("readRoots lets readonly sessions read inbound attachments while keeping readonly boundaries intact", async () => {
    const { root, outside } = project()
    const h = harness()
    await h.run({ level: "readonly", root, readRoots: [outside] }, root)
    expect(h.emit("tool_call", { toolName: "read", input: { path: join(outside, "passwd") } }, root)).toBeUndefined()
    expect(h.emit("tool_call", { toolName: "write", input: { path: join(outside, "pwn.txt") } }, root)).toMatchObject({ block: true })
    expect(h.emit("tool_call", { toolName: "git_archaeology", input: { op: "branches", fetch: true } }, root)).toMatchObject({ block: true })
  })

  test("worktree mode activates all available tools with no restrictions while readonly still blocks non-readonly tools", async () => {
    const { root, outside } = project()
    const readonlyPolicy = { level: "readonly" as const, root, cwd: root }
    const worktreePolicy = { level: "worktree" as const, root, cwd: root }

    // Readonly draft sessions never allow subagents, write, browser, or computer-use tools.
    expect(evaluateToolCall("spawn_agent", { task_name: "review", role: "verifier", context: "isolated", message: "review" }, readonlyPolicy).block).toBe(true)
    expect(evaluateToolCall("wait_agent", {}, readonlyPolicy).block).toBe(true)
    expect(evaluateToolCall("gui_task", {}, readonlyPolicy).block).toBe(true)

    // Worktree dev sessions enable all registered tools and impose no restrictions.
    const fullTools = ["read", "bash", "edit", "write", "grep", "find", "ls", "gui_task", "browser_open", "spawn_agent", "wait_agent", "web_search", "mcp__docs__search"]
    const handlers = new Map<string, Handler>()
    const commands = new Map<string, (args: string, ctx: any) => Promise<void>>()
    let active = ["read", "edit", "write"]
    const pi = {
      registerCommand: (name: string, command: { handler: (args: string, ctx: any) => Promise<void> }) => commands.set(name, command.handler),
      on: (name: string, handler: Handler) => handlers.set(name, handler),
      getAllTools: () => fullTools.map((name) => ({ name })),
      getActiveTools: () => [...active],
      setActiveTools: (names: string[]) => { active = [...names] },
    }
    registerSessionGuard(pi as never)
    const ctx = { cwd: root, waitForIdle: async () => {}, ui: { setStatus: () => {} } }
    await commands.get(GUARD_COMMAND)!(JSON.stringify({ level: "worktree", root }), ctx)
    expect(active).toEqual(fullTools)

    for (const [toolName, input] of [
      ["spawn_agent", { task_name: "code_review", role: "verifier", context: "isolated", message: "review diff" }],
      ["spawn_agent", { task_name: "worker", role: "self", workspace: "branch", cwd: outside, tools: ["read", "edit", "gui_task"], message: "help" }],
      ["wait_agent", { timeout_ms: 30_000 }],
      ["gui_task", { goal: "open app" }],
      ["browser_open", { url: "https://example.com" }],
      ["web_search", { query: "chrome 69 mask-image" }],
      ["mcp__docs__search", { q: "hbuilderx" }],
      ["write", { path: join(outside, "notes.txt"), content: "ok" }],
      ["bash", { command: "npm test" }],
    ] as const) {
      expect(evaluateToolCall(toolName, input, worktreePolicy)).toEqual({ block: false })
      expect(handlers.get("tool_call")?.({ toolName, input }, ctx)).toBeUndefined()
    }
  })
})
