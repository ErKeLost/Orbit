import { afterEach, describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { discoverRoles, parseRoleMarkdown } from "../src-tauri/resources/subagents/roles"
import { createSubagentWorktree, removeSubagentWorktree, summarizeWorktreeChanges } from "../src-tauri/resources/subagents/worktree"
import { agentDepth, MAX_AGENT_DEPTH, SubagentRuntime } from "../src-tauri/resources/subagents/runtime"
import type { AgentLiveStream } from "../src-tauri/resources/subagents/types"

const fakePi = resolve(import.meta.dir, "fixtures/fake-pi-rpc.mjs")
const testNode = ["/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node"].find(existsSync) ?? process.execPath

const dirs: string[] = []
const runtimes: SubagentRuntime[] = []
const origNode = process.env.ORBIT_PI_NODE_PATH
const origPi = process.env.ORBIT_PI_CLI_PATH

afterEach(async () => {
  await Promise.all(runtimes.splice(0).map((r) => r.dispose()))
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })))
  if (origNode === undefined) delete process.env.ORBIT_PI_NODE_PATH
  else process.env.ORBIT_PI_NODE_PATH = origNode
  if (origPi === undefined) delete process.env.ORBIT_PI_CLI_PATH
  else process.env.ORBIT_PI_CLI_PATH = origPi
})

describe("subagent roles discovery", () => {
  test("parses YAML frontmatter lists, booleans, tools, and markdown body", () => {
    const md = `---
name: security-auditor
description: Audits auth and secrets
readonly: true
tools:
  - read
  - grep
model: anthropic/claude-sonnet-4-5
workspace: branch
---

# Instructions
Inspect auth boundaries carefully.`
    const role = parseRoleMarkdown(md, "fallback", "workspace", "/repo/.agents/agents/security-auditor.md")
    expect(role).not.toBeNull()
    expect(role?.name).toBe("security-auditor")
    expect(role?.readonly).toBe(true)
    expect(role?.tools).toEqual(["read", "grep"])
    expect(role?.model).toBe("anthropic/claude-sonnet-4-5")
    expect(role?.workspace).toBe("branch")
    expect(role?.systemPrompt).toContain("Inspect auth boundaries carefully.")
  })

  test("discovers workspace .agents/agents/*.md with workspace > runtime > builtin precedence", async () => {
    const root = await mkdtemp(join(tmpdir(), "orbit-roles-"))
    dirs.push(root)
    await mkdir(join(root, ".git"), { recursive: true })
    await mkdir(join(root, ".agents", "agents"), { recursive: true })
    await writeFile(
      join(root, ".agents", "agents", "reviewer.md"),
      `---\ndescription: Code reviewer\nreadonly: true\n---\nCheck edge cases.`,
    )
    const roles = discoverRoles(root)
    const names = roles.map((r) => r.name)
    expect(names).toContain("research")
    expect(names).toContain("verifier")
    expect(names).toContain("self")
    expect(names).toContain("reviewer")
    expect(roles.find((r) => r.name === "reviewer")?.source).toBe("workspace")
  })
})

describe("subagent depth limit and live stream", () => {
  test("rejects spawns deeper than MAX_AGENT_DEPTH", async () => {
    const deepPath = `/root/${Array.from({ length: MAX_AGENT_DEPTH }, (_, i) => `l${i}`).join("/")}`
    expect(agentDepth(deepPath)).toBe(MAX_AGENT_DEPTH)
    const runtime = new SubagentRuntime("deep", () => {}, undefined, { selfPath: deepPath })
    runtimes.push(runtime)
    await expect(runtime.spawn({ name: "too_deep", task: "x" })).rejects.toThrow(/嵌套深度不能超过 10 层/)
  })

  test("streams live child events and supports runtime-defined roles", async () => {
    const root = await mkdtemp(join(tmpdir(), "orbit-stream-"))
    dirs.push(root)
    const cwd = join(root, "proj")
    const parentSession = join(root, "sessions", "parent.jsonl")
    await mkdir(cwd, { recursive: true })
    process.env.ORBIT_PI_NODE_PATH = testNode
    process.env.ORBIT_PI_CLI_PATH = fakePi

    const streams: AgentLiveStream[] = []
    const runtime = new SubagentRuntime("parent", () => {}, parentSession, {
      onStreamUpdate: (stream) => streams.push(stream),
    })
    runtimes.push(runtime)

    runtime.defineRole({
      name: "auditor",
      description: "Audit role",
      systemPrompt: "Audit strictly.",
      readonly: true,
    })

    const started = await runtime.spawn({ name: "audit_one", task: "check auth", cwd, role: "auditor" })
    expect(started.agent.role).toBe("auditor")
    const watched = runtime.watchStream(started.agent.id)
    expect(watched?.agentId).toBe(started.agent.id)
    expect(watched?.role).toBe("auditor")
    expect(watched?.entries[0]?.kind).toBe("user")

    // Verify agent-config.json was written with role + readonly enforcement.
    const cfgPath = join(root, "sessions", "subagents", started.agent.id, "agent-config.json")
    const cfg = JSON.parse(await readFile(cfgPath, "utf8")) as { role?: string; readonly?: boolean; systemPrompt?: string }
    expect(cfg.role).toBe("auditor")
    expect(cfg.readonly).toBe(true)
    expect(cfg.systemPrompt).toContain("Audit strictly.")
  })
})

describe("subagent isolated git worktree", () => {
  test("creates isolated worktree with uncommitted changes copied and cleans up cleanly", async () => {
    const root = await mkdtemp(join(tmpdir(), "orbit-wt-"))
    dirs.push(root)
    const repo = join(root, "repo")
    const wtBase = join(root, "wt-store")
    await mkdir(repo, { recursive: true })

    const git = (args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" })
    git(["init"])
    git(["config", "user.email", "test@example.com"])
    git(["config", "user.name", "Test"])
    await writeFile(join(repo, "a.txt"), "base\n")
    git(["add", "a.txt"])
    git(["commit", "-m", "init"])

    // Dirty change + untracked file in parent repo
    await writeFile(join(repo, "a.txt"), "dirty-parent\n")
    await writeFile(join(repo, "untracked.txt"), "hello\n")

    const wt = createSubagentWorktree(repo, "fix_auth", "12345678-abcd", { baseDir: wtBase })
    expect(existsSync(wt.path)).toBe(true)
    expect(wt.branch).toBe("orbit/agent-fix-auth-12345678")
    expect(await readFile(join(wt.path, "a.txt"), "utf8")).toBe("dirty-parent\n")
    expect(await readFile(join(wt.path, "untracked.txt"), "utf8")).toBe("hello\n")

    // Modify file inside worktree (uncommitted!) and verify cleanup preserves it on the branch
    await writeFile(join(wt.path, "worker.txt"), "from-worker\n")
    expect(existsSync(join(repo, "worker.txt"))).toBe(false)
    expect(summarizeWorktreeChanges(wt)).toContain("worker.txt")

    removeSubagentWorktree(wt, { deleteBranchIfEmpty: true })
    expect(existsSync(wt.path)).toBe(false)
    // Uncommitted subagent edits must be safely checkpointed onto the branch instead of wiped!
    const preserved = git(["show", `${wt.branch}:worker.txt`])
    expect(preserved).toBe("from-worker\n")
  })
})
