import { describe, expect, test } from "bun:test"
import { toolNeedsWorkspaceWriteLock } from "../src-tauri/resources/shadow-checkpoint.ts"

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
