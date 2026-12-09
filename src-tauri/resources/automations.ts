import { randomUUID } from "node:crypto"
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent"

/**
 * The `automation` tool: the model creates and manages Orbit's Automations in
 * conversation. The store itself is the app's (`automations.rs`); this file only
 * shapes the request and waits for the answer.
 *
 * Channel: the request is published on the `gui-automation` status, the app runs
 * the store command and answers through the `gui-automation-result` command on
 * the same connection. The names mirror `src/features/automations/automationBridge.ts`;
 * the two bundles cannot share code.
 */
export const AUTOMATION_STATUS = "gui-automation"
export const AUTOMATION_RESULT_COMMAND = "gui-automation-result"
export const AUTOMATION_TOOL = "automation"

export const AUTOMATION_DESCRIPTION = `创建和管理 Orbit 的定时自动化：到点时在后台开一个新会话执行一段指令，在应用的「自动化」页面可见、可暂停。用户说「每天 / 工作日 / 每周一 / 每隔两小时帮我…」「十分钟后提醒我…」「帮我开一个定时任务」时用它，不要 sleep 或轮询。

- create：需要 name、prompt、schedule。prompt 是那个新会话收到的第一条消息，必须自带全部上下文（在哪个项目、要做什么、什么算完成），因为那里看不到这段对话。
- schedule.kind：hourly（minute = 每小时第几分钟）；daily / weekdays / weekly（time = "HH:MM"，weekly 另给 dayOfWeek，0 是周日）；interval（intervalMinutes）；once（at：ISO 时间、"2026-12-08 14:00" 这样的本地时间，或 "in 10 minutes"）。时间都按用户本地时区。
- list：查看全部。update：按 id 改 name / prompt / schedule / enabled（false 暂停，true 恢复）。run：立即跑一次，不改计划。delete：删除。
- id 从 list 或 create 的返回里拿。cwd 默认当前会话目录；runtimeMode 默认 supervised。
- 创建后把 id、下次运行时间告诉用户，并说明可以在「自动化」页面管理。`

export const AUTOMATION_GUIDELINES = [
  "用户要定时、周期性或延后执行一段任务（包括提醒）时，用 automation 工具创建自动化，不要 sleep、轮询或让用户自己记着。",
  "自动化的 prompt 是新会话的第一条消息，要写全上下文；创建后把 id 和下次运行时间告诉用户。",
]

export type AutomationAction = "create" | "list" | "update" | "delete" | "run"
export type ScheduleKind = "hourly" | "daily" | "weekdays" | "weekly" | "interval" | "once"
export type RuntimeMode = "supervised" | "auto-accept-edits" | "auto" | "full-access"

export type AutomationScheduleInput = {
  kind: ScheduleKind
  time?: string
  minute?: number
  dayOfWeek?: number
  intervalMinutes?: number
  /** Epoch ms; `parseWhen` resolves what the model wrote. */
  at?: number
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never

/** Exactly what the app bridge receives. */
export type AutomationRequest =
  | { requestId: string; action: "create"; name: string; prompt: string; schedule: AutomationScheduleInput; cwd: string; runtimeMode?: RuntimeMode }
  | { requestId: string; action: "list" }
  | { requestId: string; action: "update"; id: string; name?: string; prompt?: string; schedule?: AutomationScheduleInput; enabled?: boolean; runtimeMode?: RuntimeMode }
  | { requestId: string; action: "delete" | "run"; id: string }

export type AutomationSummary = {
  id: string
  name: string
  scheduleLabel: string
  enabled: boolean
  nextRun?: string
  nextRunIn?: string
  lastRunStatus?: string
  lastRunError?: string
  cwd: string
  runtimeMode: RuntimeMode
}

export type AutomationBridgeResult =
  | { ok: true; automation?: AutomationSummary; automations?: AutomationSummary[] }
  | { ok: false; error: string }

type Pending = { resolve: (result: AutomationBridgeResult) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }

const ACTIONS: readonly AutomationAction[] = ["create", "list", "update", "delete", "run"]
const SCHEDULE_KINDS: readonly ScheduleKind[] = ["hourly", "daily", "weekdays", "weekly", "interval", "once"]
const RUNTIME_MODES: readonly RuntimeMode[] = ["supervised", "auto-accept-edits", "auto", "full-access"]
const MAX_NAME = 200
const MAX_PROMPT = 32_000

const RELATIVE = /^in\s+(\d+)\s*(second|minute|hour|day)s?$/i
const WALL_CLOCK = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(?::\d{2})?$/
const UNIT_MS: Record<string, number> = { second: 1_000, minute: 60_000, hour: 3_600_000, day: 86_400_000 }

/** "in 10 minutes", an ISO instant, or a local wall-clock time such as "2026-12-08 14:00" → epoch ms. */
export function parseWhen(raw: string, now: number): number | undefined {
  const input = raw.trim()
  const relative = RELATIVE.exec(input)
  if (relative) {
    const ms = Number(relative[1]) * UNIT_MS[relative[2].toLowerCase()]
    return Number.isFinite(ms) ? now + ms : undefined
  }
  const wall = WALL_CLOCK.exec(input)
  const at = Date.parse(wall ? `${wall[1]}T${wall[2]}:00` : input)
  return Number.isFinite(at) ? at : undefined
}

const text = (value: unknown): string | undefined => (typeof value === "string" && value.trim() ? value.trim() : undefined)
const oneOf = <T extends string>(value: unknown, allowed: readonly T[], label: string): T | undefined => {
  if (value === undefined) return undefined
  if (typeof value !== "string" || !allowed.includes(value as T)) throw new Error(`${label} 必须是 ${allowed.join(" / ")}`)
  return value as T
}

function parseSchedule(value: unknown, now: number): AutomationScheduleInput {
  if (!value || typeof value !== "object") throw new Error("需要 schedule，例如 { kind: \"daily\", time: \"09:00\" }")
  const raw = value as Record<string, unknown>
  const kind = oneOf(raw.kind, SCHEDULE_KINDS, "schedule.kind")
  if (!kind) throw new Error(`schedule.kind 必须是 ${SCHEDULE_KINDS.join(" / ")}`)
  if (kind === "once") {
    const atRaw = text(raw.at)
    if (!atRaw) throw new Error("单次运行需要 schedule.at：ISO 时间、\"2026-12-08 14:00\" 或 \"in 10 minutes\"")
    const at = parseWhen(atRaw, now)
    if (at === undefined) throw new Error(`看不懂时间「${atRaw}」；请用 ISO 时间、"2026-12-08 14:00" 或 "in 10 minutes"`)
    if (at <= now) throw new Error("这个时间已经过去了，请给一个未来的时间")
    return { kind, at }
  }
  if (kind === "interval") {
    const intervalMinutes = raw.intervalMinutes
    if (typeof intervalMinutes !== "number" || !Number.isFinite(intervalMinutes) || intervalMinutes < 1 || intervalMinutes > 7 * 24 * 60) {
      throw new Error("interval 需要 schedule.intervalMinutes，范围 1 到 10080（一周）")
    }
    return { kind, intervalMinutes: Math.floor(intervalMinutes) }
  }
  if (kind === "hourly") {
    const minute = raw.minute ?? 0
    if (typeof minute !== "number" || !Number.isInteger(minute) || minute < 0 || minute > 59) throw new Error("hourly 需要 schedule.minute，0 到 59")
    return { kind, minute }
  }
  const timeRaw = text(raw.time) ?? "09:00"
  if (!/^\d{2}:\d{2}$/.test(timeRaw) || Number(timeRaw.slice(0, 2)) > 23 || Number(timeRaw.slice(3)) > 59) throw new Error("time 需要 \"HH:MM\" 格式")
  if (kind !== "weekly") return { kind, time: timeRaw }
  const dayOfWeek = raw.dayOfWeek
  if (typeof dayOfWeek !== "number" || !Number.isInteger(dayOfWeek) || dayOfWeek < 0 || dayOfWeek > 6) throw new Error("weekly 需要 schedule.dayOfWeek，0（周日）到 6")
  return { kind, time: timeRaw, dayOfWeek }
}

/** A request before the bridge stamps its id. */
export type AutomationAsk = DistributiveOmit<AutomationRequest, "requestId">

/** Validate the tool call into the request the app receives; every failure is a message the model can act on. */
export function parseAutomationAction(params: unknown, now: number, cwd: string): AutomationAsk {
  const raw = (params && typeof params === "object" ? params : {}) as Record<string, unknown>
  const action = oneOf(raw.action, ACTIONS, "action")
  if (!action) throw new Error(`action 必须是 ${ACTIONS.join(" / ")}`)
  if (action === "list") return { action }
  const id = text(raw.id)
  if (action !== "create" && !id) throw new Error(`${action} 需要 id；先用 action: "list" 查看`)
  switch (action) {
    case "create": {
      const name = text(raw.name)
      const prompt = text(raw.prompt)
      if (!name) throw new Error("自动化需要一个简短的 name")
      if (name.length > MAX_NAME) throw new Error(`name 不能超过 ${MAX_NAME} 个字符`)
      if (!prompt) throw new Error("自动化需要 prompt：到点时新会话收到的完整指令")
      if (prompt.length > MAX_PROMPT) throw new Error(`prompt 不能超过 ${MAX_PROMPT} 个字符`)
      const runtimeMode = oneOf(raw.runtimeMode, RUNTIME_MODES, "runtimeMode")
      return {
        action,
        name,
        prompt,
        schedule: parseSchedule(raw.schedule, now),
        cwd: text(raw.cwd) ?? cwd,
        ...(runtimeMode ? { runtimeMode } : {}),
      }
    }
    case "update": {
      const enabled = raw.enabled === undefined ? undefined : raw.enabled
      if (enabled !== undefined && typeof enabled !== "boolean") throw new Error("enabled 需要是 true 或 false")
      const schedule = raw.schedule === undefined ? undefined : parseSchedule(raw.schedule, now)
      const runtimeMode = oneOf(raw.runtimeMode, RUNTIME_MODES, "runtimeMode")
      const name = text(raw.name)
      const prompt = text(raw.prompt)
      if (enabled === undefined && !schedule && !runtimeMode && !name && !prompt) throw new Error("update 需要至少一项改动：name、prompt、schedule、enabled 或 runtimeMode")
      return { action, id: id!, ...(name ? { name } : {}), ...(prompt ? { prompt } : {}), ...(schedule ? { schedule } : {}), ...(enabled !== undefined ? { enabled } : {}), ...(runtimeMode ? { runtimeMode } : {}) }
    }
    default:
      return { action, id: id! }
  }
}

function describe(item: AutomationSummary): string {
  const status = item.enabled ? (item.nextRun ? `下次 ${item.nextRun}（${item.nextRunIn ?? ""}）` : "等待运行") : "已暂停"
  const last = item.lastRunStatus ? `，上次 ${item.lastRunStatus}${item.lastRunError ? `：${item.lastRunError}` : ""}` : ""
  return `- ${item.id} 「${item.name}」${item.scheduleLabel}，${status}${last}，目录 ${item.cwd}`
}

/** The model-facing reply. One line of outcome, then what it needs to tell the user. */
export function formatAutomationResult(result: AutomationBridgeResult, action: AutomationAction): string {
  if (!result.ok) return `没有完成：${result.error}`
  const item = result.automation
  switch (action) {
    case "create":
      return item ? `已创建自动化「${item.name}」（id ${item.id}）：${item.scheduleLabel}，${item.nextRun ? `下次运行 ${item.nextRun}（${item.nextRunIn ?? ""}）` : "等待运行"}。用户可以在应用的「自动化」页面查看、暂停或删除它。` : "已创建自动化。"
    case "update":
      return item ? `已更新自动化「${item.name}」（id ${item.id}）：${item.scheduleLabel}，${item.enabled ? (item.nextRun ? `下次运行 ${item.nextRun}（${item.nextRunIn ?? ""}）` : "等待运行") : "已暂停"}。` : "已更新。"
    case "delete":
      return "已删除这个自动化，运行历史一并删除；已经启动的会话不受影响。"
    case "run":
      return item ? `已立即运行「${item.name}」，它会在后台会话里执行；计划不变，${item.nextRun ? `下次仍是 ${item.nextRun}` : "目前没有下一次"}。` : "已立即运行。"
    case "list":
      return result.automations && result.automations.length ? result.automations.map(describe).join("\n") : "还没有自动化。"
  }
}

export type AutomationToolOptions = { now?: () => number; timeoutMs?: number }

export function registerAutomations(pi: ExtensionAPI, options: AutomationToolOptions = {}): void {
  const now = options.now ?? (() => Date.now())
  const timeoutMs = options.timeoutMs ?? 15_000
  const pending = new Map<string, Pending>()

  const settle = (value: unknown) => {
    const reply = (value && typeof value === "object" ? value : {}) as { requestId?: unknown; ok?: unknown; error?: unknown } & Record<string, unknown>
    const entry = typeof reply.requestId === "string" ? pending.get(reply.requestId) : undefined
    if (!entry) return
    pending.delete(reply.requestId as string)
    clearTimeout(entry.timer)
    if (reply.ok === true) {
      // The app echoes the id so the reply can be matched; the model does not need it.
      const { requestId: _requestId, ...result } = reply
      entry.resolve(result as AutomationBridgeResult)
    } else if (typeof reply.error === "string" && reply.error) {
      // A refused request is an answer too: the model reads why and tries again.
      entry.resolve({ ok: false, error: reply.error })
    } else {
      entry.reject(new Error("Orbit 没有完成这次自动化操作"))
    }
  }

  pi.registerCommand(AUTOMATION_RESULT_COMMAND, {
    description: "GUI: automation store result",
    handler: async (args: string) => settle(JSON.parse(args || "{}")),
  })

  /** Publish the request and wait for the app's answer on this connection. */
  const bridge = (ctx: ExtensionContext, request: AutomationAsk): Promise<AutomationBridgeResult> => {
    const requestId = randomUUID()
    return new Promise<AutomationBridgeResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(requestId)
        reject(new Error("Orbit 没有响应这次自动化操作；请确认是在 Orbit 桌面端里运行"))
      }, timeoutMs)
      pending.set(requestId, { resolve, reject, timer })
      ctx.ui.setStatus(AUTOMATION_STATUS, JSON.stringify({ requestId, ...request }))
    })
  }

  pi.registerTool({
    name: AUTOMATION_TOOL,
    label: "自动化",
    description: AUTOMATION_DESCRIPTION,
    promptSnippet: "创建和管理定时自动化",
    promptGuidelines: AUTOMATION_GUIDELINES,
    defaultActive: true,
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: [...ACTIONS], description: "create 创建；list 查看；update 修改或暂停/恢复；run 立即跑一次；delete 删除。" },
        id: { type: "string", description: "update / run / delete 的自动化 id。" },
        name: { type: "string", description: "简短名称，列表里显示。" },
        prompt: { type: "string", description: "到点时新会话收到的第一条消息，写全上下文。" },
        schedule: {
          type: "object",
          description: "什么时候跑。kind：hourly / daily / weekdays / weekly / interval / once。",
          properties: {
            kind: { type: "string", enum: [...SCHEDULE_KINDS] },
            time: { type: "string", description: "daily / weekdays / weekly 的 \"HH:MM\"，本地时间。" },
            minute: { type: "number", description: "hourly：每小时的第几分钟。" },
            dayOfWeek: { type: "number", description: "weekly：0（周日）到 6。" },
            intervalMinutes: { type: "number", description: "interval：每隔多少分钟。" },
            at: { type: "string", description: "once：ISO 时间、\"2026-12-08 14:00\"（本地）或 \"in 10 minutes\"。" },
          },
          required: ["kind"],
        },
        cwd: { type: "string", description: "运行目录，默认当前会话目录。" },
        runtimeMode: { type: "string", enum: [...RUNTIME_MODES], description: "权限模式，默认 supervised。" },
        enabled: { type: "boolean", description: "update：false 暂停，true 恢复。" },
      },
      required: ["action"],
      additionalProperties: false,
    },
    async execute(_toolCallId: string, params: unknown, _signal: AbortSignal | undefined, _onUpdate: unknown, ctx: ExtensionContext) {
      if (!ctx.hasUI) throw new Error("自动化工具需要 Orbit 桌面端")
      const request = parseAutomationAction(params, now(), ctx.cwd)
      const result = await bridge(ctx, request)
      const text = formatAutomationResult(result, request.action)
      if (result.ok && request.action !== "list") ctx.ui.notify(text.split("。")[0], "info")
      return { content: [{ type: "text" as const, text }], details: result }
    },
  })
}
