import { describe, expect, test } from 'bun:test'
import { automationScheduleLabel, formatOnceAt, nextAutomationRunAt } from '../src/lib/automations'
import { formatAutomationResult, parseAutomationAction, parseWhen, AUTOMATION_RESULT_COMMAND, AUTOMATION_STATUS, registerAutomations } from '../src-tauri/resources/automations'
import type { AutomationBridgeResult, AutomationRequest } from '../src-tauri/resources/automations'
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'

// 2026-12-08 是周二，09:00 之后开始算。
const TUESDAY = Date.parse('2026-12-08T10:00:00')

describe('nextAutomationRunAt for once and interval', () => {
  test('once runs at the given time, whatever the clock says', () => {
    expect(nextAutomationRunAt({ scheduleKind: 'once', minute: 0, time: '09:00', dayOfWeek: 1, runAt: TUESDAY + 3_600_000 }, TUESDAY)).toBe(TUESDAY + 3_600_000)
  })

  test('interval counts from its anchor and skips missed slots', () => {
    const schedule = { scheduleKind: 'interval' as const, minute: 0, time: '09:00', dayOfWeek: 1, intervalMinutes: 30 }
    const createdAt = TUESDAY - 3_600_000
    // 创建后 70 分钟：第一个槽位（+30）已经过了，下一个是 +90。
    expect(nextAutomationRunAt({ ...schedule, createdAt }, createdAt + 70 * 60_000)).toBe(createdAt + 90 * 60_000)
    // 正好落在槽位上：取下一个，不是当前这个。
    expect(nextAutomationRunAt({ ...schedule, createdAt }, createdAt + 30 * 60_000)).toBe(createdAt + 60 * 60_000)
    // 没有锚点（编辑器里的草稿）：从现在起算一个间隔。
    expect(nextAutomationRunAt(schedule, TUESDAY)).toBe(TUESDAY + 30 * 60_000)
  })

  test('an interval without a usable period falls back to an hour instead of looping', () => {
    expect(nextAutomationRunAt({ scheduleKind: 'interval', minute: 0, time: '09:00', dayOfWeek: 1, intervalMinutes: 0 }, TUESDAY)).toBe(TUESDAY + 3_600_000)
  })
})

describe('automationScheduleLabel', () => {
  test('describes the new kinds the way the list shows them', () => {
    const base = { minute: 0, time: '09:00', dayOfWeek: 1 }
    expect(automationScheduleLabel({ ...base, scheduleKind: 'interval', intervalMinutes: 90 })).toBe('每 90 分钟')
    expect(automationScheduleLabel({ ...base, scheduleKind: 'interval', intervalMinutes: 120 })).toBe('每 2 小时')
    expect(automationScheduleLabel({ ...base, scheduleKind: 'interval', intervalMinutes: 1_440 })).toBe('每 1 天')
    expect(automationScheduleLabel({ ...base, scheduleKind: 'once', nextRunAt: TUESDAY + 3_600_000 }, )).toBe(`单次 · ${formatOnceAt(TUESDAY + 3_600_000)}`)
    expect(automationScheduleLabel({ ...base, scheduleKind: 'once', enabled: false })).toBe('单次 · 已结束')
    expect(automationScheduleLabel({ ...base, scheduleKind: 'weekdays' })).toBe('工作日 09:00')
  })

  test('formatOnceAt prints month, day and time in the local zone', () => {
    const at = new Date(2026, 11, 8, 14, 5).getTime()
    expect(formatOnceAt(at, at)).toBe('12月8日 14:05')
    expect(formatOnceAt(at, at + 365 * 86_400_000)).toBe('2026年12月8日 14:05')
  })
})

describe('parseWhen', () => {
  test('relative, wall-clock and ISO forms resolve to epoch ms', () => {
    expect(parseWhen('in 10 minutes', TUESDAY)).toBe(TUESDAY + 600_000)
    expect(parseWhen('in 2 hours', TUESDAY)).toBe(TUESDAY + 7_200_000)
    expect(parseWhen('in1day', TUESDAY)).toBeUndefined()
    expect(parseWhen('2026-12-08 14:00', TUESDAY)).toBe(new Date(2026, 11, 8, 14, 0).getTime())
    expect(parseWhen('2026-12-08T14:00:00', TUESDAY)).toBe(new Date(2026, 11, 8, 14, 0).getTime())
    expect(parseWhen('2026-12-08T06:00:00Z', TUESDAY)).toBe(Date.parse('2026-12-08T06:00:00Z'))
    expect(parseWhen('明天下午', TUESDAY)).toBeUndefined()
  })
})

describe('parseAutomationAction', () => {
  test('create defaults cwd to the session and fills the schedule', () => {
    const request = parseAutomationAction({ action: 'create', name: '每日巡检', prompt: '看看 CI', schedule: { kind: 'daily', time: '09:30' } }, TUESDAY, '/work/project')
    expect(request).toEqual({ action: 'create', name: '每日巡检', prompt: '看看 CI', schedule: { kind: 'daily', time: '09:30' }, cwd: '/work/project' })
  })

  test('once resolves relative times and refuses the past', () => {
    const request = parseAutomationAction({ action: 'create', name: '提醒', prompt: '喝口水', schedule: { kind: 'once', at: 'in 10 minutes' } }, TUESDAY, '/w')
    expect(request).toMatchObject({ schedule: { kind: 'once', at: TUESDAY + 600_000 } })
    expect(() => parseAutomationAction({ action: 'create', name: '提醒', prompt: 'x', schedule: { kind: 'once', at: '2020-01-01 09:00' } }, TUESDAY, '/w')).toThrow('已经过去')
    expect(() => parseAutomationAction({ action: 'create', name: '提醒', prompt: 'x', schedule: { kind: 'once' } }, TUESDAY, '/w')).toThrow('schedule.at')
  })

  test('each kind validates the fields it reads', () => {
    expect(() => parseAutomationAction({ action: 'create', name: 'n', prompt: 'p', schedule: { kind: 'weekly' } }, TUESDAY, '/w')).toThrow('dayOfWeek')
    expect(parseAutomationAction({ action: 'create', name: 'n', prompt: 'p', schedule: { kind: 'weekly', dayOfWeek: 0 } }, TUESDAY, '/w')).toMatchObject({ schedule: { kind: 'weekly', time: '09:00', dayOfWeek: 0 } })
    expect(() => parseAutomationAction({ action: 'create', name: 'n', prompt: 'p', schedule: { kind: 'interval', intervalMinutes: 0 } }, TUESDAY, '/w')).toThrow('intervalMinutes')
    expect(() => parseAutomationAction({ action: 'create', name: 'n', prompt: 'p', schedule: { kind: 'daily', time: '9:00' } }, TUESDAY, '/w')).toThrow('HH:MM')
    expect(() => parseAutomationAction({ action: 'create', name: 'n', prompt: 'p', schedule: { kind: 'sometimes' } }, TUESDAY, '/w')).toThrow('schedule.kind')
    expect(() => parseAutomationAction({ action: 'create', name: 'n', prompt: 'p', schedule: { kind: 'hourly', minute: 60 } }, TUESDAY, '/w')).toThrow('minute')
    expect(() => parseAutomationAction({ action: 'create', name: 'n', prompt: 'p', runtimeMode: 'yolo' }, TUESDAY, '/w')).toThrow('runtimeMode')
  })

  test('update needs an id and at least one change; run and delete need an id', () => {
    expect(() => parseAutomationAction({ action: 'update', id: 'a' }, TUESDAY, '/w')).toThrow('至少一项')
    expect(() => parseAutomationAction({ action: 'update', enabled: false }, TUESDAY, '/w')).toThrow('需要 id')
    expect(() => parseAutomationAction({ action: 'run' }, TUESDAY, '/w')).toThrow('需要 id')
    expect(parseAutomationAction({ action: 'update', id: 'a', enabled: false }, TUESDAY, '/w')).toEqual({ action: 'update', id: 'a', enabled: false })
    expect(parseAutomationAction({ action: 'delete', id: 'a' }, TUESDAY, '/w')).toEqual({ action: 'delete', id: 'a' })
    expect(parseAutomationAction({ action: 'list' }, TUESDAY, '/w')).toEqual({ action: 'list' })
    expect(() => parseAutomationAction({ action: 'pause' }, TUESDAY, '/w')).toThrow('action')
    expect(() => parseAutomationAction({}, TUESDAY, '/w')).toThrow('action')
  })
})

describe('formatAutomationResult', () => {
  const item = { id: 'aut_1', name: '巡检', scheduleLabel: '每天 09:00', enabled: true, nextRun: '12月9日 09:00', nextRunIn: 'in 23 hours', cwd: '/w', runtimeMode: 'supervised' as const }

  test('tells the model what to tell the user', () => {
    expect(formatAutomationResult({ ok: true, automation: item }, 'create')).toContain('已创建自动化「巡检」（id aut_1）：每天 09:00，下次运行 12月9日 09:00（in 23 hours）')
    expect(formatAutomationResult({ ok: true }, 'delete')).toContain('已删除')
    expect(formatAutomationResult({ ok: true, automation: item }, 'run')).toContain('已立即运行「巡检」')
    expect(formatAutomationResult({ ok: true, automations: [item, { ...item, id: 'aut_2', enabled: false }] }, 'list')).toBe('- aut_1 「巡检」每天 09:00，下次 12月9日 09:00（in 23 hours），目录 /w\n- aut_2 「巡检」每天 09:00，已暂停，目录 /w')
    expect(formatAutomationResult({ ok: true, automations: [] }, 'list')).toBe('还没有自动化。')
    expect(formatAutomationResult({ ok: false, error: '找不到自动化 aut_9' }, 'delete')).toBe('没有完成：找不到自动化 aut_9')
  })
})

describe('the status/command bridge', () => {
  type Tool = { name: string; parameters: { properties: Record<string, unknown> }; execute: (id: string, params: unknown, signal: unknown, onUpdate: unknown, ctx: ExtensionContext) => Promise<{ content: { type: string; text: string }[]; details: unknown }> }
  type Command = { description: string; handler: (args: string, ctx: unknown) => Promise<unknown> }

  function harness(app: (request: AutomationRequest) => AutomationBridgeResult | Promise<AutomationBridgeResult>, options: { timeoutMs?: number; now?: () => number } = {}) {
    let tool: Tool | undefined
    const commands = new Map<string, Command>()
    const published: { key: string; text: string }[] = []
    const notices: string[] = []
    const pi = {
      registerTool: (value: Tool) => { tool = value },
      registerCommand: (name: string, value: Command) => { commands.set(name, value) },
    } as unknown as ExtensionAPI
    registerAutomations(pi, options)
    const ctx = {
      hasUI: true,
      cwd: '/work/project',
      ui: {
        setStatus: (key: string, text: string) => {
          published.push({ key, text })
          // The app half: run the store command, answer through the command on the same connection.
          const request = JSON.parse(text) as AutomationRequest
          void Promise.resolve(app(request)).then((result) => commands.get(AUTOMATION_RESULT_COMMAND)!.handler(JSON.stringify({ requestId: request.requestId, ...result }), ctx))
        },
        notify: (message: string) => { notices.push(message) },
      },
    } as unknown as ExtensionContext
    return { tool: () => tool!, commands, published, notices, ctx }
  }

  test('publishes the request on the status and resolves the answer from the command', async () => {
    const created = { id: 'aut_1', name: '巡检', scheduleLabel: '每天 09:00', enabled: true, nextRun: '12月9日 09:00', nextRunIn: 'in 23 hours', cwd: '/work/project', runtimeMode: 'supervised' }
    const seen: AutomationRequest[] = []
    const { tool, published, notices, ctx, commands } = harness((request) => { seen.push(request); return { ok: true, automation: created } }, { now: () => TUESDAY })
    expect([...commands.keys()]).toEqual([AUTOMATION_RESULT_COMMAND])
    const result = await tool().execute('call-1', { action: 'create', name: '巡检', prompt: '看看 CI', schedule: { kind: 'daily', time: '09:00' } }, undefined, undefined, ctx)
    expect(seen).toEqual([{ requestId: expect.any(String), action: 'create', name: '巡检', prompt: '看看 CI', schedule: { kind: 'daily', time: '09:00' }, cwd: '/work/project' }])
    expect(published).toHaveLength(1)
    expect(published[0].key).toBe(AUTOMATION_STATUS)
    expect(JSON.parse(published[0].text)).toMatchObject({ action: 'create', name: '巡检' })
    expect(result.content[0].text).toContain('已创建自动化「巡检」')
    expect(result.details).toEqual({ ok: true, automation: created })
    expect(notices).toEqual(['已创建自动化「巡检」（id aut_1）：每天 09:00，下次运行 12月9日 09:00（in 23 hours）'])
  })

  test('an app-side failure comes back as text the model can read, not a thrown error', async () => {
    const { tool, ctx, notices } = harness(() => ({ ok: false, error: '这个时间已经过去了，请给一个未来的时间' }))
    const result = await tool().execute('call-2', { action: 'create', name: 'n', prompt: 'p', schedule: { kind: 'once', at: 'in 5 minutes' } }, undefined, undefined, ctx)
    expect(result.content[0].text).toBe('没有完成：这个时间已经过去了，请给一个未来的时间')
    expect(notices).toEqual([])
  })

  test('a malformed call fails before anything is published', async () => {
    const { tool, published, ctx } = harness(() => ({ ok: true }))
    await expect(tool().execute('call-3', { action: 'create', name: 'n' }, undefined, undefined, ctx)).rejects.toThrow('prompt')
    expect(published).toEqual([])
  })

  test('a silent app times out instead of hanging the turn', async () => {
    let tool!: Tool
    const pi = { registerTool: (value: Tool) => { tool = value }, registerCommand: () => {} } as unknown as ExtensionAPI
    registerAutomations(pi, { timeoutMs: 20 })
    const ctx = { hasUI: true, cwd: '/w', ui: { setStatus: () => {}, notify: () => {} } } as unknown as ExtensionContext
    await expect(tool.execute('call-4', { action: 'list' }, undefined, undefined, ctx)).rejects.toThrow('没有响应')
  })

  test('refuses to run without a UI', async () => {
    let tool!: Tool
    registerAutomations({ registerTool: (value: Tool) => { tool = value }, registerCommand: () => {} } as unknown as ExtensionAPI)
    await expect(tool.execute('call-5', { action: 'list' }, undefined, undefined, { hasUI: false } as unknown as ExtensionContext)).rejects.toThrow('桌面端')
  })
})
