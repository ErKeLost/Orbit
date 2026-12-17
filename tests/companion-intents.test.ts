import { describe, expect, test } from "bun:test"
import type { Event } from "../src/lib/protocol"
import {
  COMPANION_TOOL,
  endedStatus,
  initialCompanionState,
  isCompanionStatus,
  isTerminal,
  operationLabel,
  progressEvent,
  rect,
  reduceCompanionEvent,
  reservedOperation,
  targetFromPayload,
  terminalPhaseFor,
  type CompanionStatus,
} from "../src/features/companion/model/intents"

// ---------------------------------------------------------------- helpers

const FRAME = { x: 412, y: 188, w: 160, h: 28 }
const WINDOW = { x: 100, y: 80, w: 1200, h: 800 }

function progress(type: string, payload: Record<string, unknown> = {}, options: { id?: string; tool?: string; step?: number; status?: string } = {}): Event {
  return {
    type: "tool_execution_update",
    toolCallId: options.id ?? "call-1",
    toolName: options.tool ?? COMPANION_TOOL,
    partialResult: { content: [{ type: "text", text: "x" }], details: { kind: "gui_task_progress", event: { type, step: options.step ?? 1, status: options.status ?? "running", payload } } },
  }
}

function start(id = "call-1", tool = COMPANION_TOOL): Event {
  return { type: "tool_execution_start", toolCallId: id, toolName: tool, args: {} }
}

function end(id = "call-1", status?: CompanionStatus, isError = false, tool = COMPANION_TOOL): Event {
  return { type: "tool_execution_end", toolCallId: id, toolName: tool, isError, ...(status ? { result: { content: [], details: { status } } } : {}) }
}

/** A run that has reached the "planned" phase, as every mid-run test starts there. */
function planned() {
  let state = reduceCompanionEvent(initialCompanionState(), start())
  state = reduceCompanionEvent(state, progress("decided", { operation: "CLICK", candidate: "button 播放", target: { frame: FRAME, window: WINDOW, app: "Demo", title: "Demo" } }))
  return state
}

// ---------------------------------------------------------------- pure helpers

describe("companion pure helpers", () => {
  test("initial state is idle with a zero sequence", () => {
    const state = initialCompanionState()
    expect(state.phase).toBe("idle")
    expect(state.target).toBeNull()
    expect(state.confirm).toBeNull()
    expect(state.status).toBeNull()
    expect(state.seq).toBe(0)
  })

  test("terminal phases and status mapping", () => {
    expect(isTerminal("finished")).toBe(true)
    expect(isTerminal("failed")).toBe(true)
    expect(isTerminal("stopped")).toBe(true)
    for (const phase of ["idle", "listening", "thinking", "planned", "confirming", "acting", "acted"] as const) expect(isTerminal(phase)).toBe(false)
    expect(terminalPhaseFor("done")).toBe("finished")
    expect(terminalPhaseFor("aborted")).toBe("stopped")
    for (const status of ["blocked", "needs_review", "needs_text", "timeout", "max_actions", "max_decisions", "error"] as const) expect(terminalPhaseFor(status)).toBe("failed")
  })

  test("status guard accepts exactly the contract's statuses", () => {
    for (const status of ["done", "blocked", "needs_review", "needs_text", "timeout", "aborted", "max_actions", "max_decisions", "error"]) expect(isCompanionStatus(status)).toBe(true)
    for (const bad of ["Done", "", "ok", undefined, null, 1, {}]) expect(isCompanionStatus(bad)).toBe(false)
  })

  test("rect rejects anything that is not a finite positive rectangle", () => {
    expect(rect({ x: 1, y: 2, w: 3, h: 4 })).toEqual({ x: 1, y: 2, w: 3, h: 4 })
    expect(rect({ x: -1, y: 2, w: 3, h: 4 })).toEqual({ x: -1, y: 2, w: 3, h: 4 })
    expect(rect({ x: 0, y: 0, w: 0, h: 4 })).toBeNull()
    expect(rect({ x: 0, y: 0, w: 3, h: -1 })).toBeNull()
    expect(rect({ x: Number.NaN, y: 0, w: 3, h: 4 })).toBeNull()
    expect(rect({ x: 0, y: Number.POSITIVE_INFINITY, w: 3, h: 4 })).toBeNull()
    expect(rect({ x: "0", y: 0, w: 3, h: 4 })).toBeNull()
    expect(rect(null)).toBeNull()
    expect(rect(undefined)).toBeNull()
    expect(rect([0, 0, 3, 4])).toBeNull()
    expect(rect("0,0,3,4")).toBeNull()
  })

  test("targetFromPayload keeps only well-formed rectangles", () => {
    expect(targetFromPayload({ target: { frame: FRAME, window: WINDOW, app: "Demo", title: "Demo" } })).toEqual({ frame: FRAME, window: WINDOW, app: "Demo", title: "Demo" })
    expect(targetFromPayload({ target: { frame: FRAME, app: "Demo" } })).toEqual({ frame: FRAME, app: "Demo", title: "" })
    expect(targetFromPayload({ target: { window: WINDOW, title: "Demo" } })).toEqual({ window: WINDOW, app: "", title: "Demo" })
    expect(targetFromPayload({ target: { frame: { x: 0, y: 0, w: 0, h: 0 }, window: WINDOW } })).toEqual({ window: WINDOW, app: "", title: "" })
    expect(targetFromPayload({ target: { frame: { x: 0, y: 0, w: 0, h: 0 } } })).toBeNull()
    expect(targetFromPayload({ target: "Demo" })).toBeNull()
    expect(targetFromPayload({})).toBeNull()
  })

  test("operation labels fall back to a generic word", () => {
    expect(operationLabel("CLICK")).toBe("点击")
    expect(operationLabel("TYPE_TEXT")).toBe("输入")
    expect(operationLabel("SOMETHING_NEW")).toBe("操作")
    expect(operationLabel(undefined)).toBe("操作")
  })

  test("reserved operations are recognised by legacy and lowercase names", () => {
    expect(reservedOperation("DONE")).toBe("done")
    expect(reservedOperation("done")).toBe("done")
    expect(reservedOperation("WAIT")).toBe("reobserve")
    expect(reservedOperation("reobserve")).toBe("reobserve")
    expect(reservedOperation("BLOCKED")).toBe("abstain")
    expect(reservedOperation("abstain")).toBe("abstain")
    expect(reservedOperation("CLICK")).toBeNull()
    expect(reservedOperation(undefined)).toBeNull()
  })

  test("progressEvent only accepts gui_task updates carrying a well-formed progress record", () => {
    expect(progressEvent(progress("decided"))).toMatchObject({ type: "decided", step: 1, status: "running", payload: {} })
    expect(progressEvent(progress("decided", {}, { tool: "bash" }))).toBeNull()
    expect(progressEvent(start())).toBeNull()
    expect(progressEvent({ type: "tool_execution_update", toolCallId: "c", toolName: COMPANION_TOOL })).toBeNull()
    expect(progressEvent({ type: "tool_execution_update", toolCallId: "c", toolName: COMPANION_TOOL, partialResult: "text" })).toBeNull()
    expect(progressEvent({ type: "tool_execution_update", toolCallId: "c", toolName: COMPANION_TOOL, partialResult: { details: { kind: "other", event: { type: "decided" } } } })).toBeNull()
    expect(progressEvent({ type: "tool_execution_update", toolCallId: "c", toolName: COMPANION_TOOL, partialResult: { details: { kind: "gui_task_progress", event: null } } })).toBeNull()
    expect(progressEvent({ type: "tool_execution_update", toolCallId: "c", toolName: COMPANION_TOOL, partialResult: { details: { kind: "gui_task_progress", event: { step: 1 } } } })).toBeNull()
    // A non-object payload is read as empty rather than thrown on.
    expect(progressEvent(progress("status", [1, 2, 3] as unknown as Record<string, unknown>))?.payload).toEqual({})
    expect(progressEvent(progress("status", "note" as unknown as Record<string, unknown>))?.payload).toEqual({})
  })

  test("endedStatus reads the status off the tool result", () => {
    expect(endedStatus(end("c", "done"))).toBe("done")
    expect(endedStatus(end("c", "error", true))).toBe("error")
    expect(endedStatus(end("c"))).toBeNull()
    expect(endedStatus(end("c", undefined, false, "bash"))).toBeNull()
    expect(endedStatus({ type: "tool_execution_end", toolCallId: "c", toolName: COMPANION_TOOL, isError: false, result: { details: { status: "nope" } } })).toBeNull()
    expect(endedStatus({ type: "tool_execution_end", toolCallId: "c", toolName: COMPANION_TOOL, isError: false, result: "string" })).toBeNull()
    expect(endedStatus({ type: "tool_execution_end", toolCallId: "c", toolName: COMPANION_TOOL, isError: false, result: { details: "x" } })).toBeNull()
  })
})

// ---------------------------------------------------------------- reducer

describe("reduceCompanionEvent", () => {
  test("a gui_task start opens the run in thinking", () => {
    const state = reduceCompanionEvent(initialCompanionState(), start("call-9"))
    expect(state.phase).toBe("thinking")
    expect(state.toolCallId).toBe("call-9")
    expect(state.caption).toBe("正在准备")
    expect(state.seq).toBe(1)
  })

  test("events for other tools are ignored and return the same object", () => {
    const initial = initialCompanionState()
    expect(reduceCompanionEvent(initial, start("c", "bash"))).toBe(initial)
    expect(reduceCompanionEvent(initial, progress("decided", {}, { tool: "read" }))).toBe(initial)
    expect(reduceCompanionEvent(initial, end("c", "done", false, "bash"))).toBe(initial)
    expect(reduceCompanionEvent(initial, { type: "message_update" })).toBe(initial)
    expect(reduceCompanionEvent(initial, { type: "tool_execution_update", toolCallId: "c", toolName: COMPANION_TOOL, partialResult: { details: { kind: "gui_task_progress", event: { type: "mystery" } } } })).toBe(initial)
  })

  test("launching names the app", () => {
    const state = reduceCompanionEvent(reduceCompanionEvent(initialCompanionState(), start()), progress("launching", { app: "Safari" }, { step: 0 }))
    expect(state.phase).toBe("thinking")
    expect(state.caption).toBe("正在连接 Safari")
    expect(state.step).toBe(0)
    const missing = reduceCompanionEvent(reduceCompanionEvent(initialCompanionState(), start()), progress("launching", {}, { step: 0 }))
    expect(missing.caption).toBe("正在连接 桌面应用")
  })

  test("decided flies to the target and says what it will do", () => {
    const state = planned()
    expect(state.phase).toBe("planned")
    expect(state.target).toEqual({ frame: FRAME, window: WINDOW, app: "Demo", title: "Demo" })
    expect(state.caption).toBe("准备点击")
    expect(state.confirm).toBeNull()
  })

  test("decided with a risky flag says so", () => {
    const state = reduceCompanionEvent(reduceCompanionEvent(initialCompanionState(), start()), progress("decided", { operation: "TYPE_TEXT", risky: true }))
    expect(state.caption).toBe("准备输入（需要你确认）")
    expect(state.target).toBeNull()
  })

  test("decided for a reserved candidate keeps thinking and keeps the previous target", () => {
    const before = planned()
    for (const name of ["DONE", "done"]) {
      const done = reduceCompanionEvent(before, progress("decided", { operation: name }, { step: 2 }))
      expect(done.phase).toBe("thinking")
      expect(done.caption).toBe("判断是否完成")
      expect(done.target).toEqual(before.target)
    }
    expect(reduceCompanionEvent(before, progress("decided", { operation: "WAIT" }, { step: 2 })).caption).toBe("等待界面变化")
    expect(reduceCompanionEvent(before, progress("decided", { operation: "BLOCKED" }, { step: 2 })).caption).toBe("找不到可执行的操作")
    expect(reduceCompanionEvent(before, progress("decided", { operation: "BLOCKED" }, { step: 2 })).phase).toBe("thinking")
  })

  test("decided with a malformed target never replaces a good one", () => {
    const before = planned()
    const bad = reduceCompanionEvent(before, progress("decided", { operation: "CLICK", target: { frame: { x: Number.NaN, y: 0, w: 10, h: 10 }, window: { x: 0, y: 0, w: -1, h: 5 } } }, { step: 2 }))
    expect(bad.target).toEqual(before.target)
    expect(bad.phase).toBe("planned")
    const none = reduceCompanionEvent(reduceCompanionEvent(initialCompanionState(), start()), progress("decided", { operation: "CLICK", target: 42 }))
    expect(none.target).toBeNull()
    expect(none.phase).toBe("planned")
  })

  test("observed reports the candidate count and returns to thinking after an action", () => {
    const acted = reduceCompanionEvent(planned(), progress("acted", { operation: "CLICK", outcome: "confirmed" }, { step: 1 }))
    expect(acted.phase).toBe("acted")
    const observed = reduceCompanionEvent(acted, progress("observed", { candidateCount: 37 }, { step: 2 }))
    expect(observed.phase).toBe("thinking")
    expect(observed.caption).toBe("已读取界面 · 37 个候选")
    expect(observed.target).toEqual(acted.target)
    expect(reduceCompanionEvent(planned(), progress("observed", {}, { step: 2 })).phase).toBe("planned")
  })

  test("confirming shows the summary and keeps the target", () => {
    const state = reduceCompanionEvent(planned(), progress("confirming", { summary: "点击「删除」 可能不可撤销，是否执行？", operation: "CLICK" }, { step: 1 }))
    expect(state.phase).toBe("confirming")
    expect(state.confirm).toEqual({ summary: "点击「删除」 可能不可撤销，是否执行？" })
    expect(state.caption).toBe("点击「删除」 可能不可撤销，是否执行？")
    expect(state.target?.frame).toEqual(FRAME)
    const bare = reduceCompanionEvent(planned(), progress("confirming", { target: { frame: FRAME, window: WINDOW } }))
    expect(bare.confirm).toEqual({ summary: "是否执行这一步？" })
    expect(bare.target).toEqual({ frame: FRAME, window: WINDOW, app: "", title: "" })
  })

  test("acted counts the action and names the outcome", () => {
    const state = reduceCompanionEvent(planned(), progress("acted", { operation: "CLICK", outcome: "confirmed" }, { step: 1 }))
    expect(state.phase).toBe("acted")
    expect(state.caption).toBe("已点击 · 已确认")
    expect(state.actions).toBe(1)
    expect(state.confirm).toBeNull()
    const unknown = reduceCompanionEvent(planned(), progress("acted", { operation: "SET_VALUE", outcome: "something_new" }))
    expect(unknown.caption).toBe("已写入 · something_new")
    expect(reduceCompanionEvent(planned(), progress("acted", { operation: "CLICK" })).caption).toBe("已点击 · 已交付")
    const pointed = reduceCompanionEvent(planned(), progress("acted", { operation: "CLICK", outcome: "guide_pointed" }))
    expect(pointed.caption).toBe("已点击 · 只是指了指，没有操作")
    expect(pointed.actions).toBe(0)
  })

  test("the final status record ends the run with the right phase and caption", () => {
    const done = reduceCompanionEvent(planned(), progress("status", { final: true, status: "done", actions: 3, decisions: 5, goalVerified: true }, { step: 5, status: "done" }))
    expect(done.phase).toBe("finished")
    expect(done.status).toBe("done")
    expect(done.caption).toBe("完成 · 3 个动作")
    expect(done.actions).toBe(3)
    expect(done.decisions).toBe(5)
    expect(done.confirm).toBeNull()
    expect(done.note).toBeNull()

    const aborted = reduceCompanionEvent(planned(), progress("status", { final: true, status: "aborted", note: "cancelled" }, { status: "aborted" }))
    expect(aborted.phase).toBe("stopped")
    expect(aborted.caption).toBe("已停止：cancelled")
    expect(aborted.note).toBe("cancelled")

    for (const status of ["blocked", "needs_review", "needs_text", "timeout", "max_actions", "max_decisions", "error"] as const) {
      const failed = reduceCompanionEvent(planned(), progress("status", { final: true, status }, { status }))
      expect(failed.phase).toBe("failed")
      expect(failed.status).toBe(status)
      expect(failed.caption.length).toBeGreaterThan(0)
    }
    const declined = reduceCompanionEvent(planned(), progress("status", { final: true, status: "needs_review", note: "用户拒绝" }, { status: "needs_review" }))
    expect(declined.caption).toBe("需要你处理：用户拒绝")
  })

  test("a non-final status record only updates the caption", () => {
    const state = reduceCompanionEvent(planned(), progress("status", { note: "bringing Demo to the front" }))
    expect(state.phase).toBe("planned")
    expect(state.caption).toBe("bringing Demo to the front")
    expect(reduceCompanionEvent(planned(), progress("status", {})).caption).toBe("准备点击")
  })

  test("a final record with an unknown status is ignored", () => {
    const before = planned()
    expect(reduceCompanionEvent(before, progress("status", { final: true, status: "Finished!" }))).toBe(before)
  })

  test("tool_execution_end closes the run from the result, or from isError", () => {
    const fromResult = reduceCompanionEvent(planned(), end("call-1", "blocked"))
    expect(fromResult.phase).toBe("failed")
    expect(fromResult.status).toBe("blocked")
    expect(fromResult.caption).toBe("无法继续")
    const errored = reduceCompanionEvent(planned(), end("call-1", undefined, true))
    expect(errored.phase).toBe("failed")
    expect(errored.status).toBe("error")
    const clean = reduceCompanionEvent(planned(), end("call-1"))
    expect(clean.phase).toBe("finished")
    expect(clean.status).toBe("done")
    const aborted = reduceCompanionEvent(planned(), end("call-1", "aborted", true))
    expect(aborted.phase).toBe("stopped")
  })

  test("nothing changes after the run is terminal", () => {
    const finished = reduceCompanionEvent(planned(), end("call-1", "done"))
    expect(reduceCompanionEvent(finished, progress("decided", { operation: "CLICK" }))).toBe(finished)
    expect(reduceCompanionEvent(finished, end("call-1", "error", true))).toBe(finished)
    expect(reduceCompanionEvent(finished, progress("status", { final: true, status: "error" }))).toBe(finished)
  })

  test("updates for another tool call are ignored while a run is tracked", () => {
    const before = planned()
    expect(reduceCompanionEvent(before, progress("decided", { operation: "CLICK" }, { id: "call-2" }))).toBe(before)
    expect(reduceCompanionEvent(before, end("call-2", "done"))).toBe(before)
    expect(reduceCompanionEvent(before, start("call-2"))).not.toBe(before)
  })

  test("a new start resets counters and the previous target", () => {
    let state = reduceCompanionEvent(planned(), progress("acted", { operation: "CLICK", outcome: "confirmed" }))
    state = reduceCompanionEvent(state, end("call-1", "done"))
    state = reduceCompanionEvent(state, start("call-2"))
    expect(state.phase).toBe("thinking")
    expect(state.target).toBeNull()
    expect(state.status).toBeNull()
    expect(state.actions).toBe(0)
    expect(state.toolCallId).toBe("call-2")
  })

  test("per-step timings are kept when the loop reports them and reset otherwise", () => {
    expect(initialCompanionState().timing).toEqual({ decisionMs: null, actionMs: null })
    const before = planned()
    expect(before.timing).toEqual({ decisionMs: null, actionMs: null })
    const decided = reduceCompanionEvent(before, progress("decided", { operation: "CLICK", decisionMs: 412.4 }, { step: 2 }))
    expect(decided.timing).toEqual({ decisionMs: 412, actionMs: null })
    const acted = reduceCompanionEvent(decided, progress("acted", { operation: "CLICK", outcome: "confirmed", actionMs: 88 }, { step: 2 }))
    expect(acted.timing).toEqual({ decisionMs: 412, actionMs: 88 })
    // Malformed values read as absent, never as zero or NaN.
    const bad = reduceCompanionEvent(before, progress("decided", { operation: "CLICK", decisionMs: Number.NaN }, { step: 2 }))
    expect(bad.timing.decisionMs).toBeNull()
    const negative = reduceCompanionEvent(before, progress("decided", { operation: "CLICK", decisionMs: -5 }, { step: 2 }))
    expect(negative.timing.decisionMs).toBeNull()
    // A new run starts with clean timings.
    const restarted = reduceCompanionEvent(acted, end("call-1", "done"))
    reduceCompanionEvent(restarted, start("call-2"))
    expect(reduceCompanionEvent(restarted, start("call-2")).timing).toEqual({ decisionMs: null, actionMs: null })
  })

  test("the sequence only advances when the state changes", () => {
    let state = initialCompanionState()
    const seq0 = state.seq
    state = reduceCompanionEvent(state, { type: "message_update" })
    expect(state.seq).toBe(seq0)
    state = reduceCompanionEvent(state, start())
    expect(state.seq).toBe(seq0 + 1)
    state = reduceCompanionEvent(state, progress("launching", { app: "Demo" }))
    expect(state.seq).toBe(seq0 + 2)
  })
})
