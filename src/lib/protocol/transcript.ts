import { emptyTranscript } from './types'
import type { DisplayMessage, Event, Part, PendingModel, PiMessage, Tool, Transcript, WorkflowSnapshot } from './types'
import { toolImageInfo, toolResultImages, toolResultText } from './images'
import { copyStreamingMessages, isQueuedPreview, visibleTurnStart } from './grouping'
import { isStaleExtensionContextError } from '../extension-errors'

/** 会话切换期间先上骨架屏，别让上一个会话的消息停在原地再突然换掉。 */
export const transcriptLoading = (transcript: Transcript, loading: boolean): Transcript => transcript.loading === loading ? transcript : { ...transcript, loading }

/**
 * Whether a reconnect may keep the transcript that is already on screen.
 *
 * Both halves are load-bearing. `sameConnection` is what separates a recovery
 * from a switch: coming back to the app is the same project showing the same
 * session, while landing on another project must not leave the previous one's
 * messages under the new one's title. `hasMessages` separates that from a first
 * connect, where there is nothing to keep and the skeleton is the honest answer.
 *
 * The cost of getting this wrong is a skeleton on every return from another app,
 * which is exactly what the user sees most often and trusts least.
 */
export const reconnectKeepsTranscript = ({ recovery, sameConnection, hasMessages }: { recovery: boolean; sameConnection: boolean; hasMessages: boolean }): boolean =>
  recovery && sameConnection && hasMessages

export const sameModel = (left: PendingModel | undefined, right: { provider?: string; id?: string } | undefined) =>
  Boolean(left && right && left.provider === right.provider && left.id === right.id)

/**
 * 把「正在切换」的模型盖到一份会话状态上。
 *
 * 切换 provider 要重起 Pi 进程，那几秒里 `get_state` 回的是**重启后**的默认模型
 * （旧的那个）——直接把这份状态写进 store，就是“点了切换、回来还写着 deepseek，
 * 等十秒才自己变”。所以在 Pi 确认新模型之前，store 里显示的是用户要的那个。
 */
export function withPendingModel<T extends { model?: { provider?: string; id?: string } } | null>(state: T, pending?: PendingModel): T {
  if (!pending || !state?.model) return state
  if (sameModel(pending, state.model)) return state
  return { ...state, model: { ...state.model, provider: pending.provider, id: pending.id } } as T
}
const MAX_TOOL_PATCH_CHARS = 100_000
function sanitizeWorkflowSnapshot(raw: unknown): WorkflowSnapshot | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const wf = raw as Record<string, unknown>
  if (typeof wf.id !== 'string' || !Array.isArray(wf.phases)) return undefined
  const status = wf.status === 'running' || wf.status === 'completed' || wf.status === 'failed' ? wf.status : 'running'
  const phases: WorkflowSnapshot['phases'] = []
  for (const item of wf.phases) {
    if (!item || typeof item !== 'object') continue
    const phase = item as Record<string, unknown>
    if (typeof phase.name !== 'string' || !Array.isArray(phase.tasks)) continue
    const tasks: WorkflowSnapshot['phases'][number]['tasks'] = []
    for (const rawTask of phase.tasks) {
      if (!rawTask || typeof rawTask !== 'object') continue
      const t = rawTask as Record<string, unknown>
      if (typeof t.name !== 'string') continue
      const tStatus = t.status === 'pending' || t.status === 'running' || t.status === 'completed' || t.status === 'failed' ? t.status : 'pending'
      tasks.push({
        name: t.name,
        ...(typeof t.role === 'string' ? { role: t.role } : {}),
        ...(typeof t.model === 'string' ? { model: t.model } : {}),
        status: tStatus,
        ...(typeof t.agentId === 'string' ? { agentId: t.agentId } : {}),
        ...(typeof t.sessionPath === 'string' ? { sessionPath: t.sessionPath } : {}),
        ...(typeof t.cwd === 'string' ? { cwd: t.cwd } : {}),
        ...(typeof t.startedAt === 'number' ? { startedAt: t.startedAt } : {}),
        ...(typeof t.endedAt === 'number' ? { endedAt: t.endedAt } : {}),
        ...(typeof t.summary === 'string' ? { summary: t.summary } : {}),
        ...(typeof t.error === 'string' ? { error: t.error } : {}),
        ...(typeof t.worktreeBranch === 'string' ? { worktreeBranch: t.worktreeBranch } : {}),
      })
    }
    phases.push({
      name: phase.name,
      mode: phase.mode === 'sequential' ? 'sequential' : 'parallel',
      status: phase.status === 'pending' || phase.status === 'running' || phase.status === 'completed' || phase.status === 'failed' ? phase.status : 'pending',
      tasks,
    })
  }
  return {
    id: wf.id,
    title: typeof wf.title === 'string' && wf.title.trim() ? wf.title : 'Workflow',
    status,
    startedAt: typeof wf.startedAt === 'number' ? wf.startedAt : 0,
    ...(typeof wf.endedAt === 'number' ? { endedAt: wf.endedAt } : {}),
    phases,
  }
}

function toolCodeDetails(toolName:string,value:unknown):Tool['details']|undefined {
  if(!value||typeof value!=='object'||Array.isArray(value))return undefined
  const record=value as Record<string,unknown>
  const details=record.details&&typeof record.details==='object'&&!Array.isArray(record.details)?record.details as Record<string,unknown>:record
  const kept:NonNullable<Tool['details']>={}
  // 编辑类工具的 diff：只有它们有意义，别的工具没有 patch 就不占字段。
  if(/(^|[_-])(edit|patch|apply)([_-]|$)|^(edit|patch|apply)/i.test(toolName)){
    const patch=details.patch
    if(typeof patch==='string'&&patch.length<=MAX_TOOL_PATCH_CHARS)kept.patch=patch
  }
  // 产物类工具回报的身份：卡片要凭 id 找到那一份，凭 kind 决定图标。
  if(typeof details.id==='string')kept.id=details.id
  if(typeof details.kind==='string')kept.kind=details.kind
  if(typeof details.title==='string')kept.title=details.title
  if(toolName==='question'&&Array.isArray(details.answers)){
    kept.answers=details.answers.map(row=>Array.isArray(row)?row.filter((item):item is string=>typeof item==='string'):[])
  }
  if(toolName==='run_workflow'){
    const workflow=sanitizeWorkflowSnapshot(details.workflow)
    if(workflow)kept.workflow=workflow
  }
  return Object.keys(kept).length?kept:undefined
}
export function formatTranscriptError(raw: string): string {
  const text = raw.trim()
  if (!text) return '会话异常'
  const effortError = (message: string, param?: unknown) =>
    param === 'reasoning.effort' || param === 'reasoning_effort' || /\breasoning[._]effort\b/i.test(message)
      ? `Effort 请求失败：${message}` : message
  const start = text.indexOf('{')
  if (start >= 0) {
    try {
      const parsed = JSON.parse(text.slice(start)) as { message?: unknown; error?: { message?: unknown; type?: unknown; param?: unknown } | string }
      if (typeof parsed.error === 'string' && parsed.error.trim()) return effortError(parsed.error.trim())
      if (parsed.error && typeof parsed.error === 'object') {
        if (typeof parsed.error.message === 'string' && parsed.error.message.trim()) return effortError(parsed.error.message.trim(), parsed.error.param)
      }
      if (typeof parsed.message === 'string' && parsed.message.trim()) return effortError(parsed.message.trim())
      const kind = parsed.error && typeof parsed.error === 'object' && typeof parsed.error.type === 'string' ? parsed.error.type : ''
      const prefix = text.slice(0, start).trim()
      const fallback = [prefix, kind].filter(Boolean).join(' · ')
      if (fallback) return fallback
    } catch {
      /* keep the original provider string */
    }
  }
  return effortError(text)
}
// 手动停止一轮时，Pi 给 assistant 消息标上 stopReason "aborted" 并附
// "This operation was aborted"。用户主动暂停不是故障：剥掉这段错误文本，
// 轮内错误行和 transcript.error 都不会再为它出现（历史重载 hydrate 同样生效）。
const isAbortedAssistant = (message: PiMessage) =>
  message.role === 'assistant' && (message.stopReason === 'aborted' || message.errorMessage?.trim().toLowerCase() === 'this operation was aborted')
export function normalizeMessage(message: PiMessage): PiMessage {
  // 会话替换后旧扩展 ctx 作废的报错不是这一轮的回答出错（见 extension-errors.ts）：
  // 它挂在某条 assistant 消息上时同样剥掉，历史重载和实时都走这里。
  if (message.errorMessage && (isAbortedAssistant(message) || isStaleExtensionContextError(message.errorMessage))) return { ...message, errorMessage: undefined }
  if(message.content !== undefined)return message
  if(message.role==='bashExecution')return {...message,content:`Bash: ${message.command ?? ''}\n\n${message.output ?? ''}`}
  return {...message,content:message.summary ?? ''}
}
export function messagePlainText(message: PiMessage | undefined): string {
  if (!message) return ''
  if (typeof message.content === 'string') return message.content
  if (!Array.isArray(message.content)) return ''
  return message.content.flatMap(part => part.type === 'text' && part.text ? [part.text] : []).join('\n')
}
// 前端乐观预览与后端 queued_preview 事件会先后到达：内容一致且时间接近时视为同一条回声。
const previewEcho = (existing: DisplayMessage, incoming: PiMessage) => {
  if (!isQueuedPreview(existing) || existing.message.role !== 'user') return false
  const fingerprint = (message: PiMessage) => {
    const parts = Array.isArray(message.content) ? message.content : (typeof message.content === 'string' && message.content ? [{ type: 'text', text: message.content }] : [])
    return JSON.stringify(parts.map(part => ({ type: part.type, text: (part as { text?: string }).text })))
  }
  if (fingerprint(existing.message) !== fingerprint(incoming)) return false
  const a = existing.message.timestamp ?? 0, b = incoming.timestamp ?? 0
  return !a || !b || Math.abs(a - b) < 5000
}
const queuedStillPending = (item: DisplayMessage, queue: Transcript['queue']) => {
  if (!isQueuedPreview(item)) return true
  const text = messagePlainText(item.message)
  return queue.steering.includes(text) || queue.followUp.includes(text)
}
/**
 * 会话里已经画成气泡、但 pi 还没确认的排队消息。
 *
 * 拼成一条字符串是为了能当选择器的原始值用：数组每次都新建，会让 composer 在
 * 每个流式事件上重渲；没有排队预览时它一直是空字符串。
 *
 * 只有图、没有正文的那条在 pi 的队列里也是空字符串，所以这里占一个空格：
 * 分隔之后它仍然是一个“空文字”的位置，排队条知道该少画哪一行。
 */
export function queuedPreviewTexts(transcript: Pick<Transcript, 'messages'>): string {
  const texts: string[] = []
  for (const item of transcript.messages) {
    if (!isQueuedPreview(item)) continue
    texts.push(messagePlainText(item.message).trim() || ' ')
  }
  return texts.join('\u0000')
}
// Removing a queued row can move the assistant that still owns incoming deltas.
function keepMessages(state: Transcript, keep: (item: DisplayMessage, index: number) => boolean): Transcript {
  const messages = state.messages.filter(keep)
  if (messages.length === state.messages.length) return state
  const active = state.active < 0 ? -1 : messages.indexOf(state.messages[state.active])
  return { ...state, messages, active }
}

function toolFromMessage(message: PiMessage, previous?: Tool): Tool {
  const name = message.toolName ?? previous?.name ?? 'tool'
  return {
    ...previous, name, running: false, isError: message.isError, usage: message.usage,
    result: toolResultText(message.content), details: toolCodeDetails(name, message.details) ?? previous?.details,
    images: toolResultImages(message.content), image: toolImageInfo(name, message),
  }
}

export function hydrate(messages: PiMessage[]): Transcript {
  const state = emptyTranscript()
  for (const raw of messages) {
    if(raw.role==='custom' && raw.display===false)continue
    const message=normalizeMessage(raw)
    if (message.role === 'toolResult' && message.toolCallId) state.tools[message.toolCallId] = toolFromMessage(message)
    else state.messages.push({ id: `history-${state.messages.length}-${message.timestamp ?? 0}`, message, settled: message.role === 'assistant' })
  }
  return state
}
type MessageDelta = NonNullable<Event['assistantMessageEvent']>

function nextMessagePart(content: Part[], delta: MessageDelta): Part | undefined {
  const index = delta.contentIndex
  // Ignore lifecycle and out-of-order events before allocating a new snapshot.
  if (!Number.isInteger(index) || index < 0 || index > content.length) return
  const part = content[index]
  switch (delta.type) {
    case 'text_start': return {type: 'text', text: ''}
    case 'text_delta': return {...part, type: 'text', text: (part?.text ?? '') + (delta.delta ?? '')}
    case 'text_end': return delta.content === undefined || (part?.type === 'text' && part.text === delta.content)
      ? undefined : {...part, type: 'text', text: delta.content}
    case 'thinking_start': return {type: 'thinking', thinking: ''}
    case 'thinking_delta': return {...part, type: 'thinking', thinking: (part?.thinking ?? '') + (delta.delta ?? '')}
    case 'thinking_end': return {...part, type: 'thinking', thinking: delta.content ?? part?.thinking, thinkingComplete: true}
    case 'toolcall_start': return {type: 'toolCall', id: delta.id, name: delta.toolName, argsText: ''}
    case 'toolcall_delta': return {...part, type: 'toolCall', argsText: (part?.argsText ?? '') + (delta.delta ?? '')}
    case 'toolcall_end': return delta.toolCall
  }
}

function copyTools(tools: Transcript['tools']): Transcript['tools'] {
  return Object.assign(Object.create(null), tools)
}

/** `tools` is owned by this call or its batch. Each updated Tool is a new object. */
function applyToolExecution(state: Transcript, event: Event, id: string, tools: Transcript['tools']): Transcript {
  const tool = tools[id]
  const name = event.toolName ?? tool?.name ?? 'tool'
  const ended = event.type === 'tool_execution_end'
  const result = event.result !== undefined ? toolResultText(event.result)
    : event.partialResult !== undefined ? toolResultText(event.partialResult) : tool?.result
  tools[id] = {
    ...tool, name, args: event.args ?? tool?.args, result,
    details: event.result !== undefined
      ? toolCodeDetails(name, event.result) ?? tool?.details
      : event.partialResult !== undefined
        ? toolCodeDetails(name, event.partialResult) ?? tool?.details
        : tool?.details,
    images: event.result !== undefined ? toolResultImages(event.result) : tool?.images,
    image: event.result !== undefined ? toolImageInfo(name, event.result) : tool?.image,
    durationMs: ended && typeof event.durationMs === 'number' ? event.durationMs : tool?.durationMs,
    running: !ended, isError: event.isError,
  }
  return { ...state, phase: ended ? '正在运行' : `执行 ${name}`, tools }
}

/** Fold streaming updates into privately owned message and tool drafts for this frame. */
export function reduceEventBatch(previous: Transcript, events: readonly Event[]): Transcript {
  if (events.length === 1) return reduceEvent(previous, events[0])
  let state = previous
  let content: Part[] | undefined
  let tools: Transcript['tools'] | undefined
  for (const event of events) {
    if (event.type === 'tool_execution_update') {
      if (event.toolCallId) {
        tools ??= copyTools(state.tools)
        state = applyToolExecution(state, event, event.toolCallId, tools)
      }
      continue
    }
    if (event.type !== 'message_update') {
      content = undefined
      tools = undefined
      state = reduceEvent(state, event)
      continue
    }
    const delta = event.assistantMessageEvent
    const active = state.messages[state.active]
    if (!delta || active?.message.role !== 'assistant') continue
    const current = Array.isArray(active.message.content) ? active.message.content : []
    const next = nextMessagePart(current, delta)
    if (!next) continue
    if (!content) {
      content = current.slice()
      const messages = copyStreamingMessages(state.messages)
      messages[state.active] = { ...active, message: { ...active.message, content } }
      state = { ...state, messages }
    }
    content[delta.contentIndex] = next
  }
  return state
}

// Pi 0.85.1 RPC intentionally has delta-only updates. The end snapshot is authoritative.
export function reduceEvent(state: Transcript, event: Event): Transcript {
  switch (event.type) {
    case 'prompt_submitted': {
      // 空闲提交才占等待位：流式中提交（steer）本来就有「正在处理」的面板，
      // 再补一个指示就是一轮两个（0.3.43 的回归）。
      return {
        ...state,
        ...(state.running ? {} : { submitted: true, phase: '正在思考', turnStartedAt: state.turnStartedAt ?? Date.now() }),
        error: null,
        messages: state.messages.map(item => item.message.errorMessage ? {...item,message:{...item.message,errorMessage:undefined}} : item),
      }
    }
    // Pi 没有真的开一轮：被扩展命令接管（disposition "handled"）、排队（"queued"）
    // 或直接发送失败。撤掉等待位，否则会留下一个永远转圈的「正在思考」。
    case 'prompt_settled': return state.submitted
      ? { ...state, submitted: false, ...(state.running ? {} : { phase: '就绪', turnStartedAt: null }) }
      : state
    case 'bash_execution_update': return { ...state, bash: { id: typeof event.id === 'string' ? event.id : undefined, command: typeof event.command === 'string' ? event.command : state.bash?.command, output: `${state.bash?.output ?? ''}${String(event.delta ?? '')}`, running: true } }
    case 'agent_start': return { ...state, active: -1, running: true, submitted: false, phase: '正在思考', error: null, aborted: false, turnStartedAt: state.turnStartedAt ?? Date.now() }
    case 'agent_settled': {
      // 一次可见的轮里可能有多次运行（worker 的 `custom` 结果并入同一组，见
      // `transcriptLayout`）。耗时写在**这一组**的首条 assistant 上、从这一组的
      // 第一次运行起算，并覆盖上一次 settle 写下的值：写“本次运行自己的耗时”会让
      // 整轮只剩最后一小段（真实遇到过 11m45s 的一轮被写成 2s），累加则会把历史
      // 算出来的墙钟时间换算成另一个数。这样实时和重载都按同一个口径：从提问到
      // 最后一个回答。
      const owner = visibleTurnStart(state.messages)
      const elapsedMs = owner?.startedAt == null ? undefined : Math.max(0, Date.now() - owner.startedAt)
      const pruned = keepMessages(state, item => queuedStillPending(item, state.queue))
      return {
        ...pruned,
        running: false,
        submitted: false,
        // Pi 1.1.0 起 agent_settled 带 aborted：这是「这一轮是被中止的」唯一权威信号。
        // 只靠 error 字段判断会把取消记成成功（自动化回写就踩这个坑）。
        aborted: event.aborted === true,
        phase: '就绪',
        bash: state.bash ? { ...state.bash, running: false } : null,
        turnStartedAt: null,
        messages: elapsedMs === undefined ? pruned.messages : pruned.messages.map(item => item === owner ? { ...item, elapsedMs } : item),
      }
    }
    case 'agent_end': return state
    case 'compaction_start': return { ...state, compacting: true, phase: '正在压缩上下文' }
    case 'compaction_end': return { ...state, compacting: false, phase: state.running ? '正在运行' : '就绪' }
    case 'auto_retry_start': return { ...state, running: true, phase: '正在重试' }
    case 'extension_error':
      // 同一个守卫从扩展 runner 出来时走这条路（pi 的 `extension_error` 事件）。
      // 手机端换会话是原地做的，一条迟到的 status/会话名写入就会撞上它；把这种噪声
      // 画成会话级错误，用户看到的就是一条他无从处理的英文报错。
      return isStaleExtensionContextError(event.error ?? event.errorMessage)
        ? state
        : { ...state, error: String(event.error ?? event.errorMessage ?? '扩展执行失败') }
    case 'queue_update': return { ...state, queue: { steering: event.steering ?? [], followUp: event.followUp ?? [] } }
    case 'queued_preview': {
      if (!event.message || event.message.role !== 'user') return state
      const message = normalizeMessage(event.message)
      const last = state.messages[state.messages.length - 1]
      if (last && previewEcho(last, message)) return state
      const id = typeof event.id === 'string' ? event.id : `queued-${state.messages.length}`
      return { ...state, messages: [...state.messages, { id, message }] }
    }
    case 'queued_preview_revert': {
      const id = typeof event.id === 'string' ? event.id : ''
      return id ? keepMessages(state, item => item.id !== id) : state
    }
    case 'queued_preview_clear': return keepMessages(state, item => !isQueuedPreview(item))
    case 'message_start': {
      if (!event.message || event.message.role === 'toolResult' || (event.message.role==='custom'&&event.message.display===false)) return state
      const message = normalizeMessage(event.message)
      const entry: DisplayMessage = {
        id: `live-${state.messages.length}-${event.message.timestamp ?? 0}`,
        message,
        ...(message.role === 'assistant' ? { startedAt: state.turnStartedAt ?? Date.now() } : {}),
      }
      // 投递时把预览移到末尾：预览可能早于后续 assistant 的 message_start 插入，
      // 原位替换会让用户消息不在末尾，随后的 message_end（写最后一条）就会覆盖掉 assistant 回复。
      const preview = message.role === 'user' ? state.messages.findIndex(isQueuedPreview) : -1
      const base = preview >= 0 ? keepMessages(state, (_, index) => index !== preview) : state
      const messages = [...base.messages, entry]
      // A delivered user message must also leave Pi's pending queue row even if
      // `queue_update` is delayed or lost; otherwise the composer keeps showing
      // the already-sent text as still queued.
      let queue = base.queue
      if (message.role === 'user' && (queue.steering.length || queue.followUp.length)) {
        const sent = messagePlainText(message).trim()
        const removeSent = (items: readonly string[]) => {
          const index = items.findIndex(text => text.trim() === sent)
          return index < 0 ? items : [...items.slice(0, index), ...items.slice(index + 1)]
        }
        const steering = removeSent(queue.steering)
        const followUp = removeSent(queue.followUp)
        if (steering !== queue.steering || followUp !== queue.followUp) queue = { steering: [...steering], followUp: [...followUp] }
      }
      return { ...base, messages, queue, active: message.role === 'assistant' ? messages.length - 1 : base.active }
    }
    case 'message_update': {
      const delta = event.assistantMessageEvent
      const original = state.messages[state.active]
      if (!delta || !original || original.message.role !== 'assistant') return state
      const current = Array.isArray(original.message.content) ? original.message.content : []
      const next = nextMessagePart(current, delta)
      if (!next) return state
      const content = current.slice()
      content[delta.contentIndex] = next
      const messages = copyStreamingMessages(state.messages)
      messages[state.active] = { ...original, message: { ...original.message, content } }
      return { ...state, messages }
    }
    case 'message_end': {
      if (!event.message || (event.message.role==='custom'&&event.message.display===false)) return state
      const message = { ...normalizeMessage(event.message) }
      if (message.role === 'assistant' && Array.isArray(message.content)) {
        message.content = message.content.map(part => part.type === 'thinking' ? {...part,thinkingComplete:true} : part)
      }
      if (message.role === 'toolResult' && message.toolCallId) {
        const tools = copyTools(state.tools)
        tools[message.toolCallId] = toolFromMessage(message, tools[message.toolCallId])
        return { ...state, tools }
      }
      let index = message.role === 'assistant' ? state.active : -1
      if (message.role !== 'assistant') {
        for (let i = state.messages.length - 1; i >= 0; i--) {
          const candidate = state.messages[i].message
          if (candidate.role === message.role && !isQueuedPreview(state.messages[i]) && (candidate.timestamp === undefined || message.timestamp === undefined || candidate.timestamp === message.timestamp)) { index = i; break }
        }
      }
      let messages = state.messages
      if (index >= 0 && index < messages.length) {
        messages = [...messages]
        // settled = 这条消息已经收到 message_end。流式中的 tail 是否是最终总结只能
        // 在消息结束后判定（toolcall 紧跟最后一个 text token，间隔毫秒级），
        // 提前提升会让正文先全尺寸渲染、工具调用一到又掉回折叠区 —— 就是那个闪烁。
        messages[index] = { ...messages[index], message, settled: messages[index].settled || message.role === 'assistant' }
      }
      return { ...state, messages, error: message.errorMessage || state.error }
    }
    case 'tool_execution_start':
    case 'tool_execution_update':
    case 'tool_execution_end':
      return event.toolCallId ? applyToolExecution(state, event, event.toolCallId, copyTools(state.tools)) : state
    default: return state
  }
}
