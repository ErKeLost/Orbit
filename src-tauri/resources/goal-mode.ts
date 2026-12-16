import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent"

export const GOAL_STATUS_KEY = "gui-goal"

export interface ActiveGoal {
  id: string
  objective: string
  startedAt: number
  continuations: number
  status: "active" | "completed" | "cancelled"
  summary?: string
  evidence?: string[]
  endedAt?: number
}

export interface GoalModeOptions {
  /** Skip forcing continuation while child subagents are still running. */
  hasRunningSubagents?: () => boolean
}

function formatElapsed(ms: number): string {
  const secs = Math.max(0, Math.floor(ms / 1000))
  if (secs < 60) return `${secs}s`
  const mins = Math.floor(secs / 60)
  const rem = secs % 60
  return rem ? `${mins}m ${rem}s` : `${mins}m`
}

export function goalInstructions(goal: ActiveGoal): string {
  return [
    "<active_goal>",
    `You are in autonomous Goal Mode (/goal). Objective: ${goal.objective}`,
    "- Keep working, verifying, and fixing until every deliverable in the objective is confirmed with real evidence (test runs, build output, file inspection).",
    "- Do not yield early with partial progress. Stopping before calling `complete_goal` will automatically trigger an audit reminder.",
    "- Only call `complete_goal` after every requirement is verified against actual output.",
    "</active_goal>",
  ].join("\n")
}

export function goalAuditReminder(goal: ActiveGoal, now = Date.now()): string {
  const elapsed = formatElapsed(now - goal.startedAt)
  return [
    `<goal_continuation count="${goal.continuations}" elapsed="${elapsed}">`,
    `Goal Mode is still ACTIVE for objective: ${goal.objective}`,
    "You attempted to stop before calling `complete_goal`.",
    "Audit your work strictly against every deliverable in the original objective:",
    "1. Build a checklist of all requirements and verify each item against real command/file evidence (do not assume effort equals completion).",
    "2. If anything is missing, failing, or unverified, keep working until it passes.",
    "3. Only when every requirement is verified, call `complete_goal(summary, evidence)` and then give your concise final report.",
    "</goal_continuation>",
  ].join("\n")
}

export function registerGoalMode(pi: ExtensionAPI, options: GoalModeOptions = {}) {
  let goal: ActiveGoal | null = null

  const publish = (ctx: Pick<ExtensionContext, "ui">) => {
    try {
      ctx.ui.setStatus(GOAL_STATUS_KEY, goal ? JSON.stringify(goal) : "")
    } catch {
      // Ignore stale ctx.
    }
  }

  pi.registerTool({
    name: "complete_goal",
    label: "完成目标",
    description:
      "Signal that the active /goal objective has been fully achieved and verified with concrete evidence. Call this only after verifying every deliverable.",
    defaultActive: true,
    parameters: {
      type: "object",
      properties: {
        summary: { type: "string", description: "Concise summary of what was accomplished" },
        evidence: {
          type: "array",
          items: { type: "string" },
          description: "Concrete verification evidence (e.g. test command results, changed files, build status)",
        },
      },
      required: ["summary", "evidence"],
      additionalProperties: false,
    },
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const input = params as { summary?: string; evidence?: string[] }
      const summary = (input.summary ?? "").trim()
      const evidence = Array.isArray(input.evidence) ? input.evidence.map(String).filter(Boolean) : []
      if (!goal || goal.status !== "active") {
        return {
          content: [{ type: "text", text: "当前没有进行中的 /goal 目标。" }],
          details: { active: false },
        }
      }
      goal = {
        ...goal,
        status: "completed",
        summary,
        evidence,
        endedAt: Date.now(),
      }
      publish(ctx)
      return {
        content: [{ type: "text", text: `目标已核验完成（续跑 ${goal.continuations} 次，共提供 ${evidence.length} 条验证证据）。现在可以向用户做最终汇报。` }],
        details: goal,
      }
    },
  })

  pi.registerCommand("goal", {
    description: "自主长任务模式：持续验证并自动续跑直到目标达标（用法：/goal <目标> 或 /goal cancel）",
    handler: async (args, ctx) => {
      const text = args.trim()
      if (!text) {
        ctx.ui.notify(goal?.status === "active" ? `进行中的目标：${goal.objective}` : "用法：/goal <明确可验证的目标> 或 /goal cancel", "info")
        return
      }
      if (/^(cancel|stop|off|clear)$/i.test(text)) {
        if (goal && goal.status === "active") {
          goal = { ...goal, status: "cancelled", endedAt: Date.now() }
          publish(ctx)
          ctx.ui.notify("已取消当前 Goal 模式", "info")
        } else {
          goal = null
          publish(ctx)
        }
        return
      }
      goal = {
        id: `goal-${Date.now().toString(36)}`,
        objective: text,
        startedAt: Date.now(),
        continuations: 0,
        status: "active",
      }
      publish(ctx)
      pi.sendMessage(
        {
          customType: "orbit-goal-start",
          content: [{ type: "text", text: `Goal Mode 已开启。\n目标：${text}\n\n请持续推进、验证每一项交付物，全部验证通过后再调用 complete_goal。` }],
          display: true,
        },
        { triggerTurn: true },
      )
    },
  })

  pi.registerCommand("gui-goal-cancel", {
    description: "GUI: cancel active goal mode",
    handler: async (_args, ctx) => {
      if (goal && goal.status === "active") {
        goal = { ...goal, status: "cancelled", endedAt: Date.now() }
      } else {
        goal = null
      }
      publish(ctx)
    },
  })

  pi.on("before_agent_start", (event) => {
    if (!goal || goal.status !== "active") {
      delete event.systemPromptOptions.sections.goal_mode
      return
    }
    event.systemPromptOptions.sections.goal_mode = goalInstructions(goal)
  })

  pi.on("agent_before_settle", (event, ctx) => {
    if (!goal || goal.status !== "active") return undefined
    if (event.outcome === "aborted") {
      goal = { ...goal, status: "cancelled", endedAt: Date.now() }
      publish(ctx)
      return undefined
    }
    // Wait gracefully if delegated subagents are still working.
    if (options.hasRunningSubagents?.()) return undefined

    goal = { ...goal, continuations: goal.continuations + 1 }
    publish(ctx)
    return {
      continue: true,
      entries: [
        ...event.entries,
        {
          type: "custom_message",
          customType: "orbit-goal-audit",
          content: [{ type: "text", text: goalAuditReminder(goal) }],
          display: false,
        },
      ],
    }
  })

  return {
    getGoal: () => goal,
    setGoalForTest: (next: ActiveGoal | null) => { goal = next },
  }
}
