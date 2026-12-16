import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent"

export const PLAN_STATUS_KEY = "gui-plan"

export interface ActivePlanState {
  id: string
  artifactId?: string
  task: string
  title?: string
  summary?: string
  files?: string[]
  checks?: string[]
  status: "exploring" | "awaiting_approval" | "approved" | "cancelled"
  feedback?: string
  updatedAt: number
}

const PLAN_ALLOWED_TOOLS = new Set([
  "read",
  "grep",
  "find",
  "ls",
  "git_archaeology",
  "question",
  "todowrite",
  "write_artifact",
  "submit_plan",
  "web_search",
])

export function registerPlanMode(pi: ExtensionAPI) {
  let plan: ActivePlanState | null = null

  const publish = (ctx: Pick<ExtensionContext, "ui">) => {
    try {
      ctx.ui.setStatus(PLAN_STATUS_KEY, plan ? JSON.stringify(plan) : "")
    } catch {
      // Ignore stale ctx.
    }
  }

  pi.registerTool({
    name: "submit_plan",
    label: "提交实现计划等待审批",
    description:
      "Save a structured Implementation Plan artifact and pause for user review/approval before editing files. Use during /plan mode once exploration and requirements discovery are complete.",
    defaultActive: true,
    parameters: {
      type: "object",
      properties: {
        title: { type: "string", description: "Concise plan title" },
        body: { type: "string", description: "Full Markdown implementation plan (goals, architecture, step-by-step file edits, risks, verification)" },
        files: { type: "array", items: { type: "string" }, description: "Key files expected to be created or modified" },
        checks: { type: "array", items: { type: "string" }, description: "Verification commands or acceptance checks to run after implementation" },
      },
      required: ["title", "body"],
      additionalProperties: false,
    },
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const input = params as { title: string; body: string; files?: string[]; checks?: string[] }
      const title = input.title.trim() || "实现计划"
      const body = input.body.trim()
      if (!body) throw new Error("计划正文不能为空")

      const artifactId = plan?.artifactId ?? `plan-${Date.now().toString(36)}`
      // Publish to Orbit's artifact store so the user can open/read it in ArtifactReader.
      ctx.ui.setStatus(
        "gui-artifact",
        JSON.stringify({ id: artifactId, kind: "document", title: `Plan: ${title}`, body }),
      )

      plan = {
        id: plan?.id ?? artifactId,
        artifactId,
        task: plan?.task ?? title,
        title,
        summary: body.split("\n").find((l) => l.trim() && !l.startsWith("#"))?.trim().slice(0, 180) ?? title,
        files: Array.isArray(input.files) ? input.files.map(String).filter(Boolean) : [],
        checks: Array.isArray(input.checks) ? input.checks.map(String).filter(Boolean) : [],
        status: "awaiting_approval",
        updatedAt: Date.now(),
      }
      publish(ctx)

      return {
        content: [
          {
            type: "text",
            text: `实现计划「${title}」已保存为产物（id: ${artifactId}）并进入审批等待状态。请现在结束本轮并等待用户点击「批准执行」或给出修改意见，切勿在批准前修改代码。`,
          },
        ],
        details: plan,
      }
    },
  })

  pi.registerCommand("plan", {
    description: "结构化只读规划模式：先探索代码并产出待审批实现计划，批准后再改代码（用法：/plan <需求> 或 /plan cancel）",
    handler: async (args, ctx) => {
      const text = args.trim()
      if (!text) {
        ctx.ui.notify(plan ? `当前计划状态：${plan.status} (${plan.title ?? plan.task})` : "用法：/plan <需求描述> 或 /plan cancel", "info")
        return
      }
      if (/^(cancel|stop|off|clear)$/i.test(text)) {
        plan = null
        publish(ctx)
        ctx.ui.notify("已退出规划模式", "info")
        return
      }
      plan = {
        id: `plan-${Date.now().toString(36)}`,
        task: text,
        status: "exploring",
        updatedAt: Date.now(),
      }
      publish(ctx)
      pi.sendMessage(
        {
          customType: "orbit-plan-start",
          content: [
            {
              type: "text",
              text: [
                `已进入 /plan 规划模式（当前为只读探索阶段，禁止修改文件或执行写命令）。`,
                `需求：${text}`,
                "请先阅读相关代码、梳理影响面；如有关键歧义可用 `question` 工具向用户澄清；最后调用 `submit_plan` 产出清晰的实现计划产物并等待用户审批。",
              ].join("\n"),
            },
          ],
          display: true,
        },
        { triggerTurn: true },
      )
    },
  })

  pi.registerCommand("gui-plan-approve", {
    description: "GUI: approve active implementation plan and proceed to execution",
    handler: async (_args, ctx) => {
      if (!plan) return
      const approved = { ...plan, status: "approved" as const, updatedAt: Date.now() }
      plan = approved
      publish(ctx)
      pi.sendMessage(
        {
          customType: "orbit-plan-approved",
          content: [
            {
              type: "text",
              text: `用户已批准实现计划「${approved.title ?? approved.task}」，只读限制已解除。请严格按照计划逐步实施，并在完成后运行计划中的全部核验检查。`,
            },
          ],
          display: true,
        },
        { triggerTurn: true },
      )
    },
  })

  pi.registerCommand("gui-plan-feedback", {
    description: "GUI: request revisions on the active plan with user feedback",
    handler: async (args, ctx) => {
      if (!plan) return
      const parsed = JSON.parse(args || "{}") as { feedback?: string }
      const feedback = (parsed.feedback ?? "").trim()
      if (!feedback) return
      plan = { ...plan, status: "exploring", feedback, updatedAt: Date.now() }
      publish(ctx)
      pi.sendMessage(
        {
          customType: "orbit-plan-feedback",
          content: [
            {
              type: "text",
              text: `用户对实现计划「${plan.title ?? plan.task}」提出修改意见：\n${feedback}\n\n请继续保持只读规划状态，更新计划并重新调用 submit_plan 等待确认。`,
            },
          ],
          display: true,
        },
        { triggerTurn: true },
      )
    },
  })

  pi.registerCommand("gui-plan-dismiss", {
    description: "GUI: dismiss plan banner and exit planning mode",
    handler: async (_args, ctx) => {
      plan = null
      publish(ctx)
    },
  })

  pi.on("tool_call", (event) => {
    if (!plan || (plan.status !== "exploring" && plan.status !== "awaiting_approval")) return undefined
    if (!PLAN_ALLOWED_TOOLS.has(event.toolName)) {
      return {
        block: true,
        reason: `当前处于 /plan 规划审批阶段，禁止执行写入/修改类工具 ${event.toolName}。请先完成只读探索并通过 submit_plan 提交计划，待用户点击「批准执行」后再修改代码。`,
      }
    }
    return undefined
  })

  pi.on("before_agent_start", (event) => {
    if (!plan || (plan.status !== "exploring" && plan.status !== "awaiting_approval")) {
      delete event.systemPromptOptions.sections.plan_mode
      return
    }
    event.systemPromptOptions.sections.plan_mode = [
      `Current plan status: ${plan.status}`,
      "You are in structured Planning Mode (/plan). File edits and mutating commands are blocked until the user approves your plan.",
      "Explore the codebase read-only, clarify open design questions if needed, and call `submit_plan` to present your plan for review.",
    ].join("\n")
  })

  return {
    getPlan: () => plan,
  }
}
