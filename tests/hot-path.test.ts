import { describe, expect, test } from "bun:test"
import { collectChanges } from "../src/lib/changes"
import { gitPollInterval, noteGitPoll } from "../src/lib/git"
import { foregroundFlushDelay } from "../src/lib/stream-cadence"

describe("change panel", () => {
  test("an unchanged tool call is not parsed again", () => {
    const messages = [{ message: { content: [{ type: "toolCall", id: "t1", name: "write", arguments: { path: "a.ts", content: "hello" } }] } }]
    const first = collectChanges(messages, {})
    const second = collectChanges(messages, {})
    expect(second[0]?.change).toBe(first[0]?.change)
    const edited = [{ message: { content: [{ type: "toolCall", id: "t1", name: "write", arguments: { path: "a.ts", content: "hello!" } }] } }]
    expect(collectChanges(edited, {})[0]?.change).not.toBe(first[0]?.change)
  })

  test("sessions can reuse a call id for different paths and nested edits", () => {
    const edit = (path: string, after: string) => [{ message: { content: [{
      type: "toolCall", id: "edit-1", name: "edit", arguments: { path, edits: [{ oldText: "old", newText: after }] },
    }] } }]
    const a = edit("one.ts", "first"), b = edit("two.ts", "second")
    const first = collectChanges(a, {})[0].change
    expect(collectChanges(b, {})[0].change).toEqual({ kind: "snippet", name: "two.ts", before: "old", after: "second" })
    expect(collectChanges(a, {})[0].change).toBe(first)
  })

  test("a late patch takes precedence and removing it restores the request preview", () => {
    const messages = [{ message: { content: [{ type: "toolCall", id: "late", name: "write", arguments: { path: "a.ts", content: "new" } }] } }]
    const snippet = collectChanges(messages, {})[0].change
    const patch = "--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+new"
    expect(collectChanges(messages, { late: { details: { patch } } })[0].change).toEqual({ kind: "patch", name: "a.ts", patch })
    expect(collectChanges(messages, {})[0].change).toEqual(snippet)
  })
})

describe("git poll", () => {
  test("two unchanged polls stretch the interval, a change restores it", () => {
    const key = `test:${Date.now()}`
    expect(gitPollInterval(false, 0)).toBe(false)
    expect(noteGitPoll(key, "1:2:3")).toBe(0)
    expect(gitPollInterval(true, 0)).toBe(5_000)
    expect(noteGitPoll(key, "1:2:3")).toBe(1)
    expect(noteGitPoll(key, "1:2:3")).toBe(2)
    expect(gitPollInterval(true, 2)).toBe(10_000)
    expect(noteGitPoll(key, "2:0:1")).toBe(0)
  })
})

describe("stream cadence", () => {
  test("a long active reply leaves the animation frame", () => {
    expect(foregroundFlushDelay(100)).toBeNull()
    expect(foregroundFlushDelay(8_000)).toBe(32)
  })
})
