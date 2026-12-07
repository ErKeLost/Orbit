import type { DisplayMessage, TurnClock } from './types'

/** 排队中尚未被 pi 确认的乐观预览（见 `reduceEvent` 的 `queued_preview`）。 */
export const isQueuedPreview = (item: DisplayMessage) => item.id.startsWith('queued-')
export type GroupRange = { start: number; end: number }
type TranscriptLayout = {
  groups: GroupRange[]
  userTurns: number
  lastUser: number
  lastResponse: number
}
const layouts = new WeakMap<DisplayMessage[], TranscriptLayout>()

/** Content deltas preserve message identity, role, position and turn timestamps. */
export function copyStreamingMessages(messages: DisplayMessage[]): DisplayMessage[] {
  const next = messages.slice()
  const layout = layouts.get(messages)
  if (layout) layouts.set(next, layout)
  return next
}

/** Ranges do not retain message bodies. Project only the rows the pane mounts. */
export function transcriptLayout(messages: DisplayMessage[]): TranscriptLayout {
  const cached = layouts.get(messages)
  if (cached) return cached
  const groups: GroupRange[] = []
  let userTurns = 0, lastUser = -1, lastResponse = -1
  let previousInRun = false
  for (let i = 0; i < messages.length; i++) {
    const item = messages[i]
    const role = item.message.role
    const inRun = role === 'assistant' || role === 'custom'
    if (!previousInRun || !inRun) {
      groups.push({ start: i, end: i + 1 })
      if (role === 'user') {
        userTurns++
        lastUser = groups.length - 1
      } else {
        lastResponse = groups.length - 1
      }
    }
    const group = groups[groups.length - 1]
    group.end = i + 1
    previousInRun = inRun
  }
  const layout = { groups, userTurns, lastUser, lastResponse }
  layouts.set(messages, layout)
  return layout
}

/**
 * 一个可见的轮（`transcriptLayout` 那一组）是从哪条 assistant 开始计时的。
 *
 * 一组里可能有**多次** agent 运行：worker 的结果是 `custom` 消息，会被并进同一组
 * （见 `transcriptLayout`），所以从末尾往回走，跳过 assistant / custom，停在
 * 最后一条用户消息之后，取那一组的首条 assistant 作为整组的起跑线。
 */
export function visibleTurnStart(messages: DisplayMessage[]): DisplayMessage | undefined {
  let start = messages.length
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const item = messages[index]
    const role = item.message.role
    // 排队中的乐观预览（user 角色）是下一轮的事，不是这一轮的分界线：它还没被 pi 确认。
    if (role !== 'assistant' && role !== 'custom' && !isQueuedPreview(item)) break
    start = index
  }
  return messages.slice(start).find(item => item.message.role === 'assistant' && item.startedAt !== undefined)
}
/**
 * steer / follow-up 会把一轮拆成共享同一个 startedAt 的多段。一次 turn 只在**最上面**
 * 那段计时：运行时显示「正在处理 Xs」，结束后显示「用时 Xs」；下面被 steer 拆出来的段
 * 只返回 ``hidden``，无论是否正在流式输出都不再重复「正在处理」，避免一轮里两个闪烁的
 * 处理面板。
 */
export function assignTurnClocks(
  groups: readonly { startedAt?: number }[],
  turn: { running: boolean; turnStartedAt: number | null },
): TurnClock[] {
  const runningTurn = turn.running ? turn.turnStartedAt : null
  const seenTurns = new Set<number>()
  return groups.map(group => {
    if (group.startedAt === undefined) return undefined
    if (seenTurns.has(group.startedAt)) return 'hidden'
    seenTurns.add(group.startedAt)
    return runningTurn !== null && group.startedAt === runningTurn ? 'live' : undefined
  })
}
