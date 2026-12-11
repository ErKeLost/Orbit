import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from '@earendil-works/pi-coding-agent'

export const TEAM_CONTEXT_COMMAND = 'gui-team-context'
export const TEAM_CONTEXT_STATUS = 'gui-team-context'
export const TEAM_EVENT_STATUS = 'gui-team-event'
export const TEAM_STEPS_STATUS = 'gui-team-steps'

export const TEAM_CHAT_TOOL_NAMES = [
  'team_mention',
  'team_info',
  'team_history',
  'draft_task',
  'create_task',
  'report_steps',
] as const

export const TEAM_TASK_TOOL_NAMES = [
  'team_info',
  'report_steps',
  'wait_external',
  'finish_task',
] as const

export const TEAM_TOOL_NAMES = [
  'team_mention',
  'team_info',
  'team_history',
  'draft_task',
  'create_task',
  'report_steps',
  'wait_external',
  'finish_task',
] as const

export type TeamLane = 'chat' | 'task'

export type TeamContextPayload = {
  lane: TeamLane
  roomId?: string
  roomName?: string
  memberId: string
  memberName: string
  isSteward?: boolean
  systemPrompt: string
  rosterSummary: string
  historySnapshot?: string
  taskId?: string
  taskNumber?: number
}

export type TeamStepItem = {
  id: string
  title: string
  status: 'pending' | 'in_progress' | 'completed'
}

const VALID_STEP_STATUS = new Set(['pending', 'in_progress', 'completed'])

function normalizeSteps(raw: unknown): TeamStepItem[] {
  const list = Array.isArray((raw as { steps?: unknown })?.steps)
    ? ((raw as { steps: unknown[] }).steps)
    : []
  return list.flatMap((entry, idx) => {
    if (!entry || typeof entry !== 'object') return []
    const item = entry as { title?: unknown; status?: unknown }
    const title = typeof item.title === 'string' ? item.title.trim() : ''
    if (!title) return []
    const status =
      typeof item.status === 'string' && VALID_STEP_STATUS.has(item.status)
        ? (item.status as TeamStepItem['status'])
        : 'pending'
    return [{ id: `step-${idx + 1}`, title, status }]
  })
}

function parseTeamContextArgs(raw: string): { off: true } | TeamContextPayload {
  let value: Record<string, unknown>
  try {
    value = JSON.parse(raw || '{}') as Record<string, unknown>
  } catch {
    throw new Error('Expected JSON arguments for /gui-team-context')
  }
  if (value.off === true) return { off: true }
  const lane = value.lane === 'task' ? 'task' : value.lane === 'chat' ? 'chat' : null
  if (!lane) throw new Error('Expected lane ("chat" | "task")')
  const memberId = typeof value.memberId === 'string' ? value.memberId.trim() : ''
  const memberName = typeof value.memberName === 'string' ? value.memberName.trim() : ''
  const systemPrompt = typeof value.systemPrompt === 'string' ? value.systemPrompt.trim() : ''
  if (!memberId || !memberName || !systemPrompt) {
    throw new Error('Expected memberId, memberName, and systemPrompt')
  }
  return {
    lane,
    roomId: typeof value.roomId === 'string' ? value.roomId : undefined,
    roomName: typeof value.roomName === 'string' ? value.roomName : undefined,
    memberId,
    memberName,
    isSteward: value.isSteward === true,
    systemPrompt,
    rosterSummary: typeof value.rosterSummary === 'string' ? value.rosterSummary : '',
    historySnapshot: typeof value.historySnapshot === 'string' ? value.historySnapshot : '',
    taskId: typeof value.taskId === 'string' ? value.taskId : undefined,
    taskNumber: typeof value.taskNumber === 'number' ? value.taskNumber : undefined,
  }
}

export function registerTeamExtension(pi: ExtensionAPI): void {
  let activeConfig: TeamContextPayload | undefined
  let eventSeq = 0

  const syncToolSet = (lane: TeamLane | null) => {
    const current = new Set(pi.getActiveTools())
    for (const toolName of TEAM_TOOL_NAMES) current.delete(toolName)
    if (lane === 'chat') {
      for (const toolName of TEAM_CHAT_TOOL_NAMES) current.add(toolName)
    } else if (lane === 'task') {
      for (const toolName of TEAM_TASK_TOOL_NAMES) current.add(toolName)
    }
    pi.setActiveTools([...current])
  }

  const emitEvent = (ctx: Pick<ExtensionContext, 'ui'>, payload: Record<string, unknown>) => {
    eventSeq += 1
    ctx.ui.setStatus(
      TEAM_EVENT_STATUS,
      JSON.stringify({
        seq: eventSeq,
        at: Date.now(),
        roomId: activeConfig?.roomId,
        memberId: activeConfig?.memberId,
        taskId: activeConfig?.taskId,
        ...payload,
      }),
    )
  }

  pi.registerCommand(TEAM_CONTEXT_COMMAND, {
    description: 'GUI: configure team member persona, roster, and lane tools for this session',
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      await ctx.waitForIdle()
      const parsed = parseTeamContextArgs(args)
      if ('off' in parsed) {
        activeConfig = undefined
        syncToolSet(null)
        ctx.ui.setStatus(TEAM_CONTEXT_STATUS, JSON.stringify({ armed: false }))
        return
      }
      activeConfig = parsed
      syncToolSet(parsed.lane)
      ctx.ui.setStatus(
        TEAM_CONTEXT_STATUS,
        JSON.stringify({
          armed: true,
          lane: parsed.lane,
          roomId: parsed.roomId ?? null,
          memberId: parsed.memberId,
          taskId: parsed.taskId ?? null,
        }),
      )
    },
  })

  pi.on('before_agent_start', (event) => {
    if (!activeConfig) return
    return {
      systemPrompt: `${event.systemPrompt}\n\n${activeConfig.systemPrompt}`,
    }
  })

  pi.on('session_start', (_event, ctx) => {
    activeConfig = undefined
    ctx.ui.setStatus(TEAM_CONTEXT_STATUS, JSON.stringify({ armed: false }))
  })

  pi.registerTool({
    name: 'team_mention',
    label: '呼叫成员',
    description:
      '在当前团队群聊中 @ 点名唤醒其他成员接力工作或同步信息。非阻塞调用：对方会在自己的会话中看到群聊动态并在群内直接回复，你无需原地死等。注意群内单轮自动互 @ 次数有限，仅在确需队友介入或表态时调用。',
    promptSnippet: '在群聊中 @ 唤醒指定团队成员协作',
    defaultActive: false,
    parameters: {
      type: 'object',
      properties: {
        members: {
          type: 'array',
          minItems: 1,
          items: { type: 'string' },
          description: '要唤醒的成员名称或 ID 列表（如 ["Hydrogen"]）',
        },
        message: {
          type: 'string',
          description: '交代给对方处理或知晓的具体内容',
        },
      },
      required: ['members', 'message'],
    },
    async execute(_id: string, params: unknown, _signal: AbortSignal | undefined, _onUpdate: unknown, ctx: ExtensionContext) {
      const input = params as { members?: unknown; message?: unknown }
      const members = Array.isArray(input?.members)
        ? input.members.filter((m): m is string => typeof m === 'string' && m.trim().length > 0).map((m) => m.trim().replace(/^@/, ''))
        : []
      const message = typeof input?.message === 'string' ? input.message.trim() : ''
      if (!members.length || !message) {
        throw new Error('team_mention 需要提供非空的 members 列表和 message 内容')
      }
      emitEvent(ctx, { type: 'mention', members, message })
      return {
        content: [{ type: 'text' as const, text: `已在群内 @${members.join(' @')} 发送协同消息，对方将随后在群聊回复。` }],
        details: { type: 'mention', members, message },
      }
    },
  })

  pi.registerTool({
    name: 'team_info',
    label: '团队名册',
    description: '查看当前团队群聊的成员列表、谁担任群主理人、各成员专长职责与当前活跃任务。',
    promptSnippet: '查询当前团队群成员与活跃任务',
    defaultActive: false,
    parameters: {
      type: 'object',
      properties: {},
    },
    async execute() {
      const info = activeConfig?.rosterSummary?.trim() || '当前会话尚未绑定团队群聊名册。'
      return {
        content: [{ type: 'text' as const, text: info }],
        details: { roomId: activeConfig?.roomId ?? null },
      }
    },
  })

  pi.registerTool({
    name: 'team_history',
    label: '群聊历史',
    description: '查阅当前团队群聊中更早的完整发言历史（当增量简报提示省略了较早消息时调用）。',
    promptSnippet: '读取群聊较早的完整对话记录',
    defaultActive: false,
    parameters: {
      type: 'object',
      properties: {
        limit: {
          type: 'number',
          description: '最多读取的条数（默认 50）',
        },
      },
    },
    async execute(_id: string, params: unknown) {
      const rawLimit = (params as { limit?: unknown })?.limit
      const limit = typeof rawLimit === 'number' && rawLimit > 0 ? Math.min(200, Math.floor(rawLimit)) : 50
      const snapshot = activeConfig?.historySnapshot?.trim()
      if (!snapshot) {
        return {
          content: [{ type: 'text' as const, text: '所有群聊历史均已包含在你的简报上下文中，无更早省略记录。' }],
          details: { limit },
        }
      }
      const lines = snapshot.split('\n')
      const sliced = lines.slice(-limit).join('\n')
      return {
        content: [{ type: 'text' as const, text: sliced }],
        details: { limit, returnedLines: Math.min(lines.length, limit) },
      }
    },
  })

  const taskProperties = {
    title: {
      type: 'string',
      description: '简明清晰的任务标题（如 "解冲突并合并 stacked PR #1322 与 #1323"）',
    },
    goal: {
      type: 'string',
      description: '自包含的完整任务说明（因为后台执行器运行在全新独立会话中，无法直接翻阅群聊闲聊，请写清背景、已定方案与边界）',
    },
    acceptanceCriteria: {
      type: 'array',
      items: { type: 'string' },
      description: '可逐项核对的验收标准清单',
    },
    assignee: {
      type: 'string',
      description: '指派给哪位群内成员执行（填成员名称或 ID，如 "Hydrogen"；不填默认由你自己执行，不可指派给 Captain）',
    },
    workspace: {
      type: 'string',
      enum: ['worktree', 'local'],
      description: '默认 "worktree"（自动签出隔离的 orbit/task-N 工作树，互不污染主目录）；非 Git 项目用 "local"',
    },
    baseBranch: {
      type: 'string',
      description: '可选。worktree 签出的起始分支或提交（默认 HEAD 或 main）',
    },
  }

  pi.registerTool({
    name: 'draft_task',
    label: '起草任务',
    description:
      '自检触发器：凡涉及修改仓库代码、解 Git 冲突、运行编译或测试套件、或预计需要多轮工具调用的工程改动，不要直接在主群聊会话里埋头改文件，应调用 draft_task 起草任务提案卡！用户点击卡片「确认」后，系统会自动在独立 Git worktree 中拉起指派成员的后台执行器并行完成。主群聊保持轻量阅读、查验、讨论与拆单。',
    promptSnippet: '起草待用户确认的独立 Worktree 团队任务提案卡',
    defaultActive: false,
    parameters: {
      type: 'object',
      properties: taskProperties,
      required: ['title', 'goal'],
    },
    async execute(_id: string, params: unknown, _signal: AbortSignal | undefined, _onUpdate: unknown, ctx: ExtensionContext) {
      const p = params as {
        title?: unknown
        goal?: unknown
        acceptanceCriteria?: unknown
        assignee?: unknown
        workspace?: unknown
        baseBranch?: unknown
      }
      const title = typeof p?.title === 'string' ? p.title.trim() : ''
      const goal = typeof p?.goal === 'string' ? p.goal.trim() : ''
      if (!title || !goal) throw new Error('draft_task 需要提供 title 和 goal')
      const acceptanceCriteria = Array.isArray(p?.acceptanceCriteria)
        ? p.acceptanceCriteria.filter((c): c is string => typeof c === 'string' && c.trim().length > 0).map((c) => c.trim())
        : []
      const assignee = typeof p?.assignee === 'string' && p.assignee.trim() ? p.assignee.trim().replace(/^@/, '') : activeConfig?.memberName || ''
      const workspace = p?.workspace === 'local' ? 'local' : 'worktree'
      const baseBranch = typeof p?.baseBranch === 'string' && p.baseBranch.trim() ? p.baseBranch.trim() : undefined

      const draft = { title, description: goal, acceptanceCriteria, assignee, workspace, baseBranch }
      emitEvent(ctx, { type: 'draft_task', draft })
      return {
        content: [
          {
            type: 'text' as const,
            text: `已向群聊提交任务草案「${title}」（拟指派：${assignee || '当前成员'} · ${workspace}），等待用户点击确认后自动进入后台执行。`,
          },
        ],
        details: { type: 'draft_task', ...draft },
      }
    },
  })

  pi.registerTool({
    name: 'create_task',
    label: '直接派发任务',
    description:
      '当且仅当用户在指令中已经明确授权立即开工（无需先走待确认草案）时调用：直接创建团队任务并在独立 Git worktree 中启动指派成员的后台执行会话。其余需用户拍板的情况请优先使用 draft_task。',
    promptSnippet: '用户已明确授权时直接创建并启动后台 Worktree 任务',
    defaultActive: false,
    parameters: {
      type: 'object',
      properties: taskProperties,
      required: ['title', 'goal'],
    },
    async execute(_id: string, params: unknown, _signal: AbortSignal | undefined, _onUpdate: unknown, ctx: ExtensionContext) {
      const p = params as {
        title?: unknown
        goal?: unknown
        acceptanceCriteria?: unknown
        assignee?: unknown
        workspace?: unknown
        baseBranch?: unknown
      }
      const title = typeof p?.title === 'string' ? p.title.trim() : ''
      const goal = typeof p?.goal === 'string' ? p.goal.trim() : ''
      if (!title || !goal) throw new Error('create_task 需要提供 title 和 goal')
      const acceptanceCriteria = Array.isArray(p?.acceptanceCriteria)
        ? p.acceptanceCriteria.filter((c): c is string => typeof c === 'string' && c.trim().length > 0).map((c) => c.trim())
        : []
      const assignee = typeof p?.assignee === 'string' && p.assignee.trim() ? p.assignee.trim().replace(/^@/, '') : activeConfig?.memberName || ''
      const workspace = p?.workspace === 'local' ? 'local' : 'worktree'
      const baseBranch = typeof p?.baseBranch === 'string' && p.baseBranch.trim() ? p.baseBranch.trim() : undefined

      const task = { title, description: goal, acceptanceCriteria, assignee, workspace, baseBranch }
      emitEvent(ctx, { type: 'create_task', task })
      return {
        content: [
          {
            type: 'text' as const,
            text: `已创建并启动后台任务「${title}」（执行人：${assignee || '当前成员'} · ${workspace}）。`,
          },
        ],
        details: { type: 'create_task', ...task },
      }
    },
  })

  pi.registerTool({
    name: 'report_steps',
    label: '上报步骤进度',
    description:
      '实时更新你在右侧成员面板上的分段步骤进度条（如 "步骤 2/3"）。执行包含 2~5 个明确阶段的工作时，在开始时和每推进一阶段时调用一次，传完整步骤列表。',
    promptSnippet: '更新成员卡片上的实时步骤进度条',
    defaultActive: false,
    parameters: {
      type: 'object',
      properties: {
        steps: {
          type: 'array',
          minItems: 1,
          maxItems: 8,
          items: {
            type: 'object',
            properties: {
              title: { type: 'string', description: '简短步骤名（2~10 字）' },
              status: { type: 'string', enum: ['pending', 'in_progress', 'completed'] },
            },
            required: ['title', 'status'],
          },
        },
      },
      required: ['steps'],
    },
    async execute(_id: string, params: unknown, _signal: AbortSignal | undefined, _onUpdate: unknown, ctx: ExtensionContext) {
      const steps = normalizeSteps(params)
      if (!steps.length) throw new Error('report_steps 至少需要 1 个有效步骤')
      const completed = steps.filter((s) => s.status === 'completed').length
      ctx.ui.setStatus(
        TEAM_STEPS_STATUS,
        JSON.stringify({
          roomId: activeConfig?.roomId ?? null,
          memberId: activeConfig?.memberId ?? null,
          taskId: activeConfig?.taskId ?? null,
          steps,
          updatedAt: Date.now(),
        }),
      )
      return {
        content: [{ type: 'text' as const, text: `已同步步骤进度：${completed}/${steps.length} 完成。` }],
        details: { steps },
      }
    },
  })

  pi.registerTool({
    name: 'wait_external',
    label: '等待外部条件',
    description:
      '当后台任务已完成本地准备工作，但必须等待外部条件（如上游仓库 PR 合并、远端 CI 完成、第三方服务就绪）才能继续时调用。任务卡片将标记为橙色「等待外部」。',
    promptSnippet: '将后台任务挂起为「等待外部」并注明原因',
    defaultActive: false,
    parameters: {
      type: 'object',
      properties: {
        summary: {
          type: 'string',
          description: '等待的具体外部事项说明（如 "等待 harmonyos PR #79 合并"）',
        },
      },
      required: ['summary'],
    },
    async execute(_id: string, params: unknown, _signal: AbortSignal | undefined, _onUpdate: unknown, ctx: ExtensionContext) {
      const summary = typeof (params as { summary?: unknown })?.summary === 'string'
        ? (params as { summary: string }).summary.trim()
        : ''
      if (!summary) throw new Error('wait_external 需要提供 summary 说明')
      emitEvent(ctx, { type: 'wait_external', summary })
      return {
        content: [{ type: 'text' as const, text: `任务已标记为「等待外部」：${summary}` }],
        details: { type: 'wait_external', summary },
      }
    },
  })

  pi.registerTool({
    name: 'finish_task',
    label: '交付后台任务',
    description:
      '后台 Worktree 任务完工或遇到需人类拍板的阻塞时必须调用此工具收尾！调用后任务状态转为「待审（in_review）」或「阻塞（blocked）」，你的总结与验收证据会自动同步回主群聊并通知群主理人验收。Worktree 分支会完整保留供审查合并。',
    promptSnippet: '结束后台任务并向团队群聊提交验收汇报',
    defaultActive: false,
    parameters: {
      type: 'object',
      properties: {
        outcome: {
          type: 'string',
          enum: ['in_review', 'blocked'],
          description: '"in_review" 表示开发与自测完成，提交待审；"blocked" 表示遇到权限/需求分歧需人工介入',
        },
        summary: {
          type: 'string',
          description: '按验收标准组织的交付摘要（做了什么改动、跑了哪些验证命令及结果、分支状态）',
        },
        notify: {
          type: 'array',
          items: { type: 'string' },
          description: '可选。完成后在群聊额外 @ 通知验收的成员名（如群主理人名称）',
        },
      },
      required: ['outcome', 'summary'],
    },
    async execute(_id: string, params: unknown, _signal: AbortSignal | undefined, _onUpdate: unknown, ctx: ExtensionContext) {
      const p = params as { outcome?: unknown; summary?: unknown; notify?: unknown }
      const outcome = p?.outcome === 'blocked' ? 'blocked' : 'in_review'
      const summary = typeof p?.summary === 'string' ? p.summary.trim() : ''
      if (!summary) throw new Error('finish_task 需要提供非空的 summary 交付摘要')
      const notify = Array.isArray(p?.notify)
        ? p.notify.filter((n): n is string => typeof n === 'string' && n.trim().length > 0).map((n) => n.trim().replace(/^@/, ''))
        : []
      emitEvent(ctx, { type: 'finish_task', outcome, summary, notify })
      return {
        content: [
          {
            type: 'text' as const,
            text: `任务交付已登记（状态：${outcome === 'in_review' ? '待审' : '阻塞'}），汇报已同步至团队群聊。`,
          },
        ],
        details: { type: 'finish_task', outcome, summary, notify },
      }
    },
  })
}
