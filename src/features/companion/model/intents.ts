/**
 * Companion intents: the pure half of the overlay.
 *
 * The desktop agent (`gui_task`) already reports every step on Pi's tool
 * progress stream as `{ kind: "gui_task_progress", event }`. This module folds
 * that stream into the one state object the overlay webview renders: where on
 * screen the step is about to act, what it is, whether it is waiting for the
 * person, and how the run ended. Nothing here touches React, Tauri or the
 * network, so every branch is a plain unit test.
 *
 * Every input is validated: a malformed rectangle, a non-object payload or an
 * unknown event type leaves the state untouched rather than putting a wrong
 * ring on someone's screen.
 */
import type { Event } from "@/lib/protocol"

export type Rect = { x: number; y: number; w: number; h: number }

/**
 * `idle`     nothing is happening, the overlay may be hidden
 * `listening` the microphone is open and no run is in progress
 * `thinking`  a run started and the loop has not resolved a target yet
 * `planned`   a target was chosen; the overlay flies to it
 * `confirming` a step is waiting for the person
 * `acting`    the step was approved (or never needed approval) and is being delivered
 * `acted`     the step was delivered; the ring stays until the next step
 * `finished`  the run ended with the goal satisfied
 * `failed`    the run ended any other way (blocked, error, timeout, budget, review)
 * `stopped`   the run was aborted (kill switch, stop button, Pi abort)
 */
export type CompanionPhase =
  | "idle"
  | "listening"
  | "thinking"
  | "planned"
  | "confirming"
  | "acting"
  | "acted"
  | "finished"
  | "failed"
  | "stopped"

/** Mirrors `GuiTaskStatus` from the extension contract, kept as strings on purpose. */
export type CompanionStatus =
  | "done"
  | "blocked"
  | "needs_review"
  | "needs_text"
  | "timeout"
  | "aborted"
  | "max_actions"
  | "max_decisions"
  | "error"

/** Where a step acts, in screen points. Either rectangle may be absent. */
export type CompanionTarget = {
  frame?: Rect
  window?: Rect
  app: string
  title: string
}

export type GuideInk = {
  label: string
  target: CompanionTarget
}

export type CompanionState = {
  phase: CompanionPhase
  target: CompanionTarget | null
  /** One line for the person: what the step is or how the run ended. */
  caption: string
  /** Present while a confirmation is being asked. */
  confirm: { summary: string } | null
  /** Active Guide-mode ink annotation when pointing without clicking. */
  guideInk?: GuideInk | null
  /** The run's terminal status, when it has one. */
  status: CompanionStatus | null
  note: string | null
  step: number
  actions: number
  decisions: number
  toolCallId: string | null
  /** The current step's wall times, when the loop reported them (Freefall's clocks, lightly). */
  timing: { decisionMs: number | null; actionMs: number | null }
  /** Monotonic on every change, so the overlay can drop an out-of-order frame. */
  seq: number
}

export const COMPANION_TOOL = "gui_task"
export const PROGRESS_KIND = "gui_task_progress"

const STATUSES: readonly CompanionStatus[] = ["done", "blocked", "needs_review", "needs_text", "timeout", "aborted", "max_actions", "max_decisions", "error"]

const STATUS_LABEL: Record<CompanionStatus, string> = {
  done: "完成",
  blocked: "无法继续",
  needs_review: "需要你处理",
  needs_text: "缺少要输入的文字",
  timeout: "超时",
  aborted: "已停止",
  max_actions: "动作次数用完",
  max_decisions: "决策次数用完",
  error: "出错",
}

const OPERATION_LABEL: Record<string, string> = {
  ACTIVATE: "激活",
  FOCUS: "聚焦",
  CLICK: "点击",
  DOUBLE_CLICK: "双击",
  SET_VALUE: "写入",
  TYPE_TEXT: "输入",
  CHECK: "勾选",
  UNCHECK: "取消勾选",
  EXPAND: "展开",
  COLLAPSE: "收起",
  SCROLL_DOWN: "向下滚动",
  SCROLL_UP: "向上滚动",
  SCROLL_TO: "滚动到目标",
  PRESS_ENTER: "回车",
  DRILL: "读取局部",
  WIDEN: "返回全窗",
  WAIT: "等待",
  DONE: "完成",
  BLOCKED: "停止",
}

const OUTCOME_LABEL: Record<string, string> = {
  confirmed: "已确认",
  unverifiable: "已交付，无法核对",
  suspected_noop: "似乎没有生效",
  partial: "部分生效",
  refused: "被拒绝",
  delivered: "已交付",
  guide_pointed: "只是指了指，没有操作",
}

export function initialCompanionState(): CompanionState {
  return { phase: "idle", target: null, caption: "", confirm: null, status: null, note: null, step: 0, actions: 0, decisions: 0, toolCallId: null, timing: { decisionMs: null, actionMs: null }, seq: 0 }
}

export type TerminalPhase = "finished" | "failed" | "stopped"

export function isTerminal(phase: CompanionPhase): phase is TerminalPhase {
  return phase === "finished" || phase === "failed" || phase === "stopped"
}

/** How a run's terminal status reads on the overlay. */
export function terminalPhaseFor(status: CompanionStatus): CompanionPhase {
  if (status === "done") return "finished"
  if (status === "aborted") return "stopped"
  return "failed"
}

export function isCompanionStatus(value: unknown): value is CompanionStatus {
  return typeof value === "string" && (STATUSES as readonly string[]).includes(value)
}

/** A finite, positive rectangle or `null`. Zero and negative sides are not a target. */
export function rect(value: unknown): Rect | null {
  if (!value || typeof value !== "object") return null
  const { x, y, w, h } = value as Record<string, unknown>
  if (![x, y, w, h].every(item => typeof item === "number" && Number.isFinite(item))) return null
  if (!((w as number) > 0) || !((h as number) > 0)) return null
  return { x: x as number, y: y as number, w: w as number, h: h as number }
}

export function targetFromPayload(payload: Record<string, unknown>): CompanionTarget | null {
  const raw = payload.target
  if (!raw || typeof raw !== "object") return null
  const record = raw as Record<string, unknown>
  const frame = rect(record.frame)
  const window = rect(record.window)
  if (!frame && !window) return null
  return {
    ...(frame ? { frame } : {}),
    ...(window ? { window } : {}),
    app: typeof record.app === "string" ? record.app : "",
    title: typeof record.title === "string" ? record.title : "",
  }
}

function finite(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0
}

/** A finite, non-negative number from the wire, or the fallback. */
function finiteOr(value: unknown, fallback: number | null): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : fallback
}

function text(value: unknown): string {
  return typeof value === "string" ? value : ""
}

/**
 * Which reserved candidate a `decided` record names, if any. The loop
 * reports the legacy operation name (`DONE`, `WAIT`, `BLOCKED`); the
 * lowercase operation is accepted too so the reader does not depend on which
 * spelling a future engine picks.
 */
export function reservedOperation(value: unknown): "done" | "reobserve" | "abstain" | null {
  const key = text(value).toLowerCase()
  if (key === "done") return "done"
  if (key === "reobserve" || key === "wait") return "reobserve"
  if (key === "abstain" || key === "blocked") return "abstain"
  return null
}

export function operationLabel(value: unknown): string {
  return OPERATION_LABEL[String(value)] ?? "操作"
}

/** The progress record inside a `tool_execution_update`, or null when it is not one. */
export function progressEvent(event: Event): { type: string; step: number; status: string; payload: Record<string, unknown> } | null {
  if (event.type !== "tool_execution_update" || event.toolName !== COMPANION_TOOL) return null
  const partial = event.partialResult
  if (!partial || typeof partial !== "object") return null
  const details = (partial as { details?: unknown }).details
  if (!details || typeof details !== "object") return null
  const record = details as { kind?: unknown; event?: unknown }
  if (record.kind !== PROGRESS_KIND) return null
  const inner = record.event
  if (!inner || typeof inner !== "object") return null
  const { type, step, status, payload } = inner as { type?: unknown; step?: unknown; status?: unknown; payload?: unknown }
  if (typeof type !== "string") return null
  return { type, step: finite(step), status: text(status), payload: payload && typeof payload === "object" && !Array.isArray(payload) ? (payload as Record<string, unknown>) : {} }
}

/** The terminal status inside a `tool_execution_end`, or null when there is none. */
export function endedStatus(event: Event): CompanionStatus | null {
  if (event.type !== "tool_execution_end" || event.toolName !== COMPANION_TOOL) return null
  const result = event.result
  if (!result || typeof result !== "object") return null
  const details = (result as { details?: unknown }).details
  if (!details || typeof details !== "object") return null
  const status = (details as { status?: unknown }).status
  return isCompanionStatus(status) ? status : null
}

function next(state: CompanionState, patch: Partial<CompanionState>): CompanionState {
  return { ...state, ...patch, seq: state.seq + 1 }
}

/** The final `status` record the loop emits before returning. */
function finalFromPayload(payload: Record<string, unknown>, fallback: CompanionState): CompanionState {
  const status = payload.status
  if (!isCompanionStatus(status)) return fallback
  const phase = terminalPhaseFor(status)
  const note = text(payload.note)
  const caption = status === "done" ? `完成 · ${finite(payload.actions)} 个动作` : `${STATUS_LABEL[status]}${note ? `：${note}` : ""}`
  return next(fallback, { phase, status, note: note || null, caption, confirm: null, actions: finite(payload.actions), decisions: finite(payload.decisions) })
}

/**
 * Folds one session event into the overlay state.
 *
 * A run is tracked by tool call id: a `tool_execution_start` for `gui_task`
 * opens it, progress updates move it, `tool_execution_end` closes it. Events
 * for any other tool, or for a call that is not the one being tracked, are
 * ignored. The same state object is returned when nothing changed, so callers
 * can skip publishing.
 */
export function reduceCompanionEvent(state: CompanionState, event: Event): CompanionState {
  if (event.type === "tool_execution_start") {
    if (event.toolName !== COMPANION_TOOL) return state
    const toolCallId = text(event.toolCallId) || null
    return next(state, { phase: "thinking", target: null, caption: "正在准备", confirm: null, status: null, note: null, step: 0, actions: 0, decisions: 0, toolCallId, timing: { decisionMs: null, actionMs: null } })
  }
  if (event.type === "tool_execution_end") {
    if (event.toolName !== COMPANION_TOOL) return state
    const id = text(event.toolCallId) || null
    if (state.toolCallId && id && state.toolCallId !== id) return state
    if (isTerminal(state.phase)) return state
    const status = endedStatus(event)
    if (status) {
      return next(state, { phase: terminalPhaseFor(status), status, caption: STATUS_LABEL[status], confirm: null })
    }
    return next(state, { phase: event.isError ? "failed" : "finished", status: event.isError ? "error" : "done", caption: event.isError ? STATUS_LABEL.error : STATUS_LABEL.done, confirm: null })
  }
  const progress = progressEvent(event)
  if (!progress) return state
  const id = text(event.toolCallId) || null
  if (state.toolCallId && id && state.toolCallId !== id) return state
  if (isTerminal(state.phase)) return state

  const { type, step, payload } = progress
  const base = { step, toolCallId: state.toolCallId ?? id }
  switch (type) {
    case "launching": {
      const app = text(payload.app)
      return next(state, { ...base, phase: "thinking", caption: `正在连接 ${app || "桌面应用"}` })
    }
    case "observed": {
      const count = finite(payload.candidateCount)
      return next(state, { ...base, phase: state.phase === "thinking" || state.phase === "acted" ? "thinking" : state.phase, caption: `已读取界面 · ${count} 个候选` })
    }
    case "decided": {
      const target = targetFromPayload(payload) ?? state.target
      const risky = payload.risky === true
      const reserved = reservedOperation(payload.operation)
      const caption = reserved === null ? `准备${operationLabel(payload.operation)}${risky ? "（需要你确认）" : ""}` : reserved === "done" ? "判断是否完成" : reserved === "reobserve" ? "等待界面变化" : "找不到可执行的操作"
      return next(state, { ...base, phase: reserved === null ? "planned" : "thinking", target, caption, confirm: null, timing: { decisionMs: finiteOr(payload.decisionMs, null), actionMs: null } })
    }
    case "confirming": {
      const target = targetFromPayload(payload) ?? state.target
      const summary = text(payload.summary)
      return next(state, { ...base, phase: "confirming", target, caption: summary || "需要你确认", confirm: { summary: summary || "是否执行这一步？" } })
    }
    case "acted": {
      const target = targetFromPayload(payload) ?? state.target
      const outcome = text(payload.outcome)
      const isGuide = outcome === "guide_pointed" || payload.guide === true
      const guideLabel = text(payload.label) || text(payload.candidate).split(";")[0] || "这里"
      const caption = `已${operationLabel(payload.operation)} · ${OUTCOME_LABEL[outcome] ?? (outcome || "已交付")}`
      return next(state, {
        ...base,
        phase: "acted",
        target,
        caption,
        confirm: null,
        ...(isGuide && target ? { guideInk: { label: guideLabel, target } } : { guideInk: undefined }),
        actions: state.actions + (isGuide ? 0 : 1),
        timing: { ...state.timing, actionMs: finiteOr(payload.actionMs, null) },
      })
    }
    case "status": {
      if (payload.final === true) return finalFromPayload(payload, state)
      const note = text(payload.note)
      return next(state, { ...base, caption: note || state.caption })
    }
    default:
      return state
  }
}
