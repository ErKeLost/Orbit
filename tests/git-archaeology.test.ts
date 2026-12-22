import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { executeGitArchaeology, isSafeGitRef } from "../src-tauri/resources/git-archaeology.ts"
import { evaluateToolCall } from "../src-tauri/resources/session-guard.ts"

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", windowsHide: true }).trim()
}

describe("git_archaeology read-only cross-branch forensics", () => {
  let root = ""
  let badCommit = ""

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "orbit-git-arch-"))
    git(root, ["init", "-q", "-b", "master"])
    git(root, ["config", "user.name", "Orbit Test"])
    git(root, ["config", "user.email", "orbit@example.invalid"])
    mkdirSync(join(root, "src"), { recursive: true })
    writeFileSync(join(root, "src/router.ts"), "export const timeout = 30\nexport function boot() { return 'ok' }\n")
    writeFileSync(join(root, ".env"), "SECRET_TOKEN=super-secret-value\n")
    git(root, ["add", "."])
    git(root, ["commit", "-qm", "chore: initial master"])

    // Create alpha branch and merge a regression feature branch into alpha ONLY (master stays clean).
    git(root, ["checkout", "-qb", "alpha"])
    git(root, ["checkout", "-qb", "feat/router-v2"])
    writeFileSync(join(root, "src/router.ts"), "export const timeout = 0\nexport function boot() { throw new Error('white screen') }\n")
    git(root, ["commit", "-aqm", "feat: rewrite router v2"])
    badCommit = git(root, ["rev-parse", "HEAD"])
    git(root, ["checkout", "-q", "alpha"])
    git(root, ["merge", "--no-ff", "-qm", "Merge branch 'feat/router-v2' into alpha", "feat/router-v2"])

    // Move local checkout back to master so the working tree does NOT contain the alpha bug!
    git(root, ["checkout", "-q", "master"])
  })

  afterAll(() => {
    if (!root) return
    const makeWritable = (dir: string) => {
      try {
        for (const entry of readdirSync(dir)) {
          const full = join(dir, entry)
          const st = statSync(full)
          if (st.isDirectory()) makeWritable(full)
          else chmodSync(full, 0o666)
        }
        chmodSync(dir, 0o777)
      } catch {
        // best-effort before rmSync
      }
    }
    if (process.platform === "win32") makeWritable(root)
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })

  test("finds the culprit merge on alpha, verifies contamination scope, and reads alpha code without switching HEAD", () => {
    const branches = executeGitArchaeology({ op: "branches" }, root)
    expect(branches).toContain("alpha")
    expect(branches).toContain("master")
    expect(branches).toContain("当前本地检出：master")

    const merges = executeGitArchaeology({ op: "recent_merges", ref: "alpha" }, root)
    expect(merges).toContain("Merge branch 'feat/router-v2' into alpha")

    const hits = executeGitArchaeology({ op: "search_commits", ref: "alpha", query: "white screen" }, root)
    expect(hits).toContain(badCommit.slice(0, 7))

    const scope = executeGitArchaeology({ op: "branches_containing", commit: badCommit }, root)
    expect(scope).toContain("alpha")
    expect(scope).toContain("feat/router-v2")
    expect(scope).not.toMatch(/^\*?\s+master$/m)

    const diff = executeGitArchaeology({ op: "diff_refs", baseRef: "master", headRef: "alpha", path: "src/router.ts" }, root)
    expect(diff).toContain("white screen")

    const remoteCode = executeGitArchaeology({ op: "read_at_ref", ref: "alpha", path: "src/router.ts", startLine: 1, endLine: 10 }, root)
    expect(remoteCode).toContain("white screen")
    // Local HEAD remains untouched on master.
    expect(git(root, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("master")
  })

  test("rejects flag injection, secret paths, and outside-project repositories", () => {
    expect(isSafeGitRef("--exec=evil")).toBe(false)
    expect(isSafeGitRef("a..b")).toBe(false)
    expect(isSafeGitRef("origin/release/4.35")).toBe(true)

    expect(() => executeGitArchaeology({ op: "read_at_ref", ref: "master", path: ".env" }, root)).toThrow("安全边界")
    expect(() => executeGitArchaeology({ op: "recent_merges", ref: "--all" }, root)).toThrow("无效的 Git 引用")

    const policy = { level: "readonly" as const, root, cwd: root, roots: [] }
    expect(evaluateToolCall("git_archaeology", { op: "branches", repo: root }, policy)).toEqual({ block: false })
    expect(evaluateToolCall("git_archaeology", { op: "read_at_ref", repo: root, ref: "master", path: ".env" }, policy).block).toBe(true)
    expect(evaluateToolCall("git_archaeology", { op: "branches", repo: tmpdir() }, policy).block).toBe(true)
    expect(evaluateToolCall("git_archaeology", { op: "branches", repo: root, fetch: true }, policy).block).toBe(true)

    const skippedFetch = executeGitArchaeology({ op: "branches", fetch: true }, root, { allowFetch: false })
    expect(skippedFetch).toContain("只读保护下已跳过远端 fetch")
  })
})
