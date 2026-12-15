import { describe, test, expect } from "bun:test"
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, linkSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { evaluateV3Tool, mapV3Path, v3WorktreePrompt } from "../src-tauri/resources/shadow-v3-paths.ts"

describe("V3 tool-layer environment boundaries", () => {
  test("routes only address fields, preserving content and exact edit matches", () => {
    const roots: [string,string][] = [["/original/app", "/session/app"], ["/original/app/sub", "/session/sub"]]
    const input = { path: "/original/app/sub/f", edits: [{ oldText: "/original/app", newText: "/original/app/new" }] }
    expect(evaluateV3Tool("edit", input, "/session/app", roots)).toEqual({})
    expect(input.path).toBe("/session/sub/f")
    expect(input.edits[0]?.oldText).toBe("/original/app")
    expect(input.edits[0]?.newText).toBe("/original/app/new")
    expect(mapV3Path("/original/app-other/f", "/session/app", roots)).toBe("/original/app-other/f")
    expect(mapV3Path("/session/app/f", "/session/app", roots)).toBe("/session/app/f")
    const write = { path: "f", content: "/original/app" }
    expect(evaluateV3Tool("write", write, "/session/app", roots)).toEqual({})
    expect(write.content).toBe("/original/app")
  })
  test("rejects traversal, metadata, source shell paths and unsupported branch workers", () => {
    const roots: [string,string][] = [["/original/app", "/session/app"]]
    for (const path of ["../outside", ".git", ".git/config"]) expect(evaluateV3Tool("write", {path}, "/session/app", roots).block).toBeTruthy()
    const bash = {command:"echo test > /original/app/f"}
    expect(evaluateV3Tool("bash", bash, "/session/app", roots).block).toBeTruthy()
    expect(bash.command).toBe("echo test > /original/app/f")
    expect(evaluateV3Tool("bash", {command:"cat /session/app/f /original/app-other/f"}, "/session/app", roots)).toEqual({})
    expect(evaluateV3Tool("spawn_agent", {workspace:"branch"}, "/session/app", roots).block).toBeTruthy()
    expect(evaluateV3Tool("write", {path:"f"}, "/other/branch", roots).block).toBeTruthy()
    expect(v3WorktreePrompt("/session/app", roots)).toContain("not an OS sandbox")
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
