/**
 * Deterministic fast router for Companion push-to-talk utterances.
 *
 * When a dangerous action is awaiting confirmation (`phase === "confirming"`),
 * clear spoken approvals or rejections answer the pending dialog immediately
 * instead of starting a new Pi turn. Unambiguous stop and mode-switch commands
 * also bypass the planner so they take effect in milliseconds. Everything else
 * goes straight to the bound Pi session.
 */
import type { CompanionMode } from "./bridge"
import type { CompanionPhase } from "./intents"

type CompanionUtteranceRoute =
  | { kind: "empty" }
  | { kind: "confirm"; accept: boolean }
  | { kind: "stop" }
  | { kind: "mode"; mode: CompanionMode }
  | { kind: "dispatch"; text: string }

const STRIP_PUNCT = /^[\s。，、！？!?,.;:：；"'“”‘’~～…·\-—]+|[\s。，、！？!?,.;:：；"'“”‘’~～…·\-—]+$/g

const APPROVE_EXACT = new Set([
  "可以", "好", "好的", "好吧", "行", "行的", "确认", "确定", "执行", "立即执行", "继续", "同意", "点吧", "点", "通过", "准许", "没错", "是", "是的", "嗯",
  "yes", "yeah", "yep", "ok", "okay", "sure", "confirm", "confirmed", "approve", "approved", "proceed", "go", "go ahead", "do it", "now", "continue",
])

const REJECT_EXACT = new Set([
  "不要", "不", "不用", "不用了", "取消", "别", "别点", "别执行", "算了", "拒绝", "不行", "停", "停止", "停下", "中止", "撤回",
  "no", "nope", "cancel", "stop", "abort", "reject", "deny", "don't", "do not", "never mind", "nevermind",
])

const STOP_EXACT = new Set([
  "停止", "停", "停下", "停下来", "别动", "别动了", "别做了", "终止", "中止", "取消任务", "停掉",
  "stop", "abort", "halt", "stop it", "stop everything",
])

const MODE_PATTERNS: ReadonlyArray<{ pattern: RegExp; mode: CompanionMode }> = [
  { pattern: /^(?:切到|切换到?|换成|进入|开启)?(?:只演示|演示|模拟|dry[\s-]?run)(?:模式)?$/i, mode: "dry-run" },
  { pattern: /^(?:切到|切换到?|换成|进入|开启)?(?:后台操作|后台|默认|background)(?:模式)?$/i, mode: "background" },
  { pattern: /^(?:切到|切换到?|换成|进入|开启)?(?:直接操作|直接|接管|驾驶|drive)(?:模式)?$/i, mode: "drive" },
  { pattern: /^(?:切到|切换到?|换成|进入|开启)?(?:只讲解|讲解|指引|教学|guide)(?:模式)?$/i, mode: "guide" },
]

function normalizeUtterance(raw: string): string {
  return raw.trim().replace(STRIP_PUNCT, "").replace(/\s+/g, " ").toLowerCase()
}

export function routeCompanionUtterance(raw: string, phase: CompanionPhase): CompanionUtteranceRoute {
  const text = raw.trim()
  const norm = normalizeUtterance(text)
  if (!norm) return { kind: "empty" }

  if (phase === "confirming") {
    if (APPROVE_EXACT.has(norm)) return { kind: "confirm", accept: true }
    if (REJECT_EXACT.has(norm)) return { kind: "confirm", accept: false }
  }

  if (STOP_EXACT.has(norm)) return { kind: "stop" }

  for (const entry of MODE_PATTERNS) {
    if (entry.pattern.test(norm)) return { kind: "mode", mode: entry.mode }
  }

  return { kind: "dispatch", text }
}
