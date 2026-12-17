import { describe, test, expect } from "bun:test"
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, linkSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { evaluateV3Tool, mapV3Path, v3WorktreePrompt } from "../src-tauri/resources/shadow-v3-paths.ts"

describe("V3 tool-layer environment boundaries", () => {
  test("routes only address fields, preserving content and exact edit matches", () => {
    const base = join(tmpdir(), "orbit-v3-routing")
    const original = join(base, "original", "app")
    const session = join(base, "session", "app")
    const roots: [string,string][] = [[original, session], [join(original, "sub"), join(base, "session", "sub")]]
    const input = { path: join(original, "sub", "f"), edits: [{ oldText: original, newText: join(original, "new") }] }
    expect(evaluateV3Tool("edit", input, session, roots)).toEqual({})
    expect(input.path).toBe(join(base, "session", "sub", "f"))
    expect(input.edits[0]?.oldText).toBe(original)
    expect(input.edits[0]?.newText).toBe(join(original, "new"))
    expect(mapV3Path(`${original}-other/f`, session, roots)).toBe(`${original}-other/f`)
    expect(mapV3Path(join(session, "f"), session, roots)).toBe(join(session, "f"))
    const write = { path: "f", content: original }
    expect(evaluateV3Tool("write", write, session, roots)).toEqual({})
    expect(write.content).toBe(original)
  })
  test("rejects traversal, metadata, source shell paths and unsupported branch workers", () => {
    const base = join(tmpdir(), "orbit-v3-boundaries")
    const original = join(base, "original", "app")
    const session = join(base, "session", "app")
    const roots: [string,string][] = [[original, session]]
    for (const path of ["../outside", ".git", ".git/config"]) expect(evaluateV3Tool("write", {path}, session, roots).block).toBeTruthy()
    const unsafeCommand = `echo test > ${join(original, "f")}`
    const bash = {command:unsafeCommand}
    expect(evaluateV3Tool("bash", bash, session, roots).block).toBeTruthy()
    expect(bash.command).toBe(unsafeCommand)
    expect(evaluateV3Tool("bash", {command:`cat ${join(session, "f")} ${original}-other/f`}, session, roots)).toEqual({})
    expect(evaluateV3Tool("spawn_agent", {workspace:"branch"}, session, roots).block).toBeTruthy()
    expect(evaluateV3Tool("write", {path:"f"}, join(base, "other", "branch"), roots).block).toBeTruthy()
    const prompt = v3WorktreePrompt(session, roots)
    // The prompt quotes paths the way the model reads them (JSON escaping, so a
    // Windows backslash is doubled), and the expectation is built the same way.
    expect(prompt).toContain(`Session worktree to use instead: ${JSON.stringify(session)}`)
    expect(prompt).toContain("Treat the session worktree as the project root")
    expect(prompt).toContain("Orbit automatically checkpoints your worktree changes")
  })
  test("rejects writes through symlinks and hardlinks", () => {
    const dir = mkdtempSync(join(tmpdir(), "orbit-v3-paths-"))
    try {
      const source = join(dir,"source"), tree = join(dir,"tree")
      mkdirSync(source); mkdirSync(tree)
      writeFileSync(join(source,"f"), "original")
      symlinkSync(source,join(tree,"escape"), "dir")
      linkSync(join(source,"f"),join(tree,"hard"))
      const roots: [string,string][] = [[source,tree]]
      expect(evaluateV3Tool("write", {path:"escape/new"},tree,roots).block).toBeTruthy()
      expect(evaluateV3Tool("edit", {path:"hard"},tree,roots).block).toBeTruthy()
      expect(evaluateV3Tool("write", {path:"new/regular"},tree,roots)).toEqual({})
    } finally { rmSync(dir,{recursive:true,force:true}) }
  })
})
