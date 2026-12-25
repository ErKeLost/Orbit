import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent"

/**
 * 频道回合（钉钉的 @、抖音的评论）的「稳定层」。
 *
 * 回复规范、聊天 / 需求 / 要本人决定的判断标准、群勾选的技能里的角色与判断、输出格式——这些
 * 每条消息都一样，以前塞在每条用户消息里，既重复又挤占上下文。现在 Orbit 在提交回合前用
 * `/gui-channel-context` 把它们装进系统提示：用户消息只剩这一条来话的数据（原文、引用链、
 * 本群最近的工作、群聊片段、历史问答）。
 *
 * 状态是会话里的运行时值，会话被替换后自动清掉；下一回合由 Orbit 重新装。模型不能执行扩展命令，
 * 所以系统提示只能由 Orbit 改。
 */
export const CONTEXT_COMMAND = "gui-channel-context"
export const CONTEXT_STATUS = "gui-channel-context"

/** 上限只是防呆：稳定层超过这个数，说明把数据写进规范里了。 */
export const MAX_CONTEXT_CHARS = 24_000

export type ContextArgs = { off: true } | { text: string; dingtalkReply?: boolean }

export function parseContextArgs(raw: string): ContextArgs {
  let value: { text?: unknown; off?: unknown; dingtalkReply?: unknown }
  try {
    value = JSON.parse(raw || "{}")
  } catch {
    throw new Error("Expected JSON arguments")
  }
  if (value.off === true) return { off: true }
  if (typeof value.text !== "string" || !value.text.trim()) throw new Error("Expected a non-empty text")
  if (value.text.length > MAX_CONTEXT_CHARS) throw new Error(`Context is too long (${value.text.length} > ${MAX_CONTEXT_CHARS} chars)`)
  return { text: value.text, ...(value.dingtalkReply === true && { dingtalkReply: true }) }
}

export type ChannelContextHandle = {
  /** 装上或换掉稳定层；`undefined` 等于卸下。 */
  set(text: string | undefined, ctx: Pick<ExtensionCommandContext, "ui">): void
  isActive(): boolean
}

export function registerChannelContext(pi: ExtensionAPI): ChannelContextHandle {
  let text: string | undefined

  const publish = (ctx: Pick<ExtensionCommandContext, "ui">) => {
    ctx.ui.setStatus(CONTEXT_STATUS, JSON.stringify(text ? { armed: true, chars: text.length } : { armed: false }))
  }
  const set = (next: string | undefined, ctx: Pick<ExtensionCommandContext, "ui">, dingtalkReply = false) => {
    text = next
    if (dingtalkReply) {
      const available = pi.getAllTools().some((tool) => tool.name === "dingtalk_reply")
      const active = pi.getActiveTools()
      const withoutLocalModal = active.filter((tool) => tool !== "question")
      const next = available && !withoutLocalModal.includes("dingtalk_reply")
        ? [...withoutLocalModal, "dingtalk_reply"]
        : withoutLocalModal
      if (next.length !== active.length || next.some((tool, idx) => tool !== active[idx])) {
        pi.setActiveTools(next)
      }
    }
    publish(ctx)
  }

  pi.registerCommand(CONTEXT_COMMAND, {
    description: "GUI: set the stable system-prompt section for a channel (DingTalk) turn",
    handler: async (args, ctx) => {
      await ctx.waitForIdle()
      const input = parseContextArgs(args)
      set("off" in input ? undefined : input.text, ctx, "dingtalkReply" in input && input.dingtalkReply === true)
    },
  })

  pi.on("before_agent_start", (event) => {
    if (!text) {
      delete event.systemPromptOptions.sections.channel_context
      return
    }
    event.systemPromptOptions.sections.channel_context = text
  })

  pi.on("session_start", (_event, ctx) => set(undefined, ctx))
  return { set, isActive: () => Boolean(text) }
}
