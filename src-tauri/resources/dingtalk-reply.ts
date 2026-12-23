import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent"

/**
 * 钉钉运行中会话的「中途回复」工具。
 *
 * 当新到达的钉钉消息被路由模型判定与当前正在运行的会话最相关并以 `steer` 插入时，
 * 模型可以在不中止手头开发/分析循环的前提下调用 `dingtalk_reply` 立即给对方回一条中途回复
 * （例如汇报当前改到哪一步、确认收到追加要求并继续修改、或说明无法中途处理）。
 *
 * 安全边界完全在 Orbit 宿主与 Rust 侧强制执行：
 * - 工具本身默认不激活（普通非钉钉会话不可见），仅在钉钉频道回合装入 `/gui-channel-context`
 *   时随会话启用；
 * - 工具通过受控的内部 `orbit:dingtalk-reply` UI 请求通道把 `{ recordId, text, confidence }`
 *   交给 Orbit，由 Orbit 核对 `recordId` 是否属于本会话的合法被引导消息白名单，并走 Rust 的
 *   脱敏过滤、群回复模式（自动/草稿）、把握阈值与频率限制后返回真实投递结果。
 */
export const DINGTALK_REPLY_TOOL = "dingtalk_reply"
export const DINGTALK_REPLY_DIALOG_TITLE = "orbit:dingtalk-reply"

type ReplyInput = {
  recordId?: unknown
  text?: unknown
  confidence?: unknown
}

type HostReceipt = {
  ok?: boolean
  delivered?: "sent" | "drafted"
  group?: string
  reason?: string
  error?: string
}

export function registerDingtalkReply(pi: ExtensionAPI): void {
  pi.registerTool({
    name: DINGTALK_REPLY_TOOL,
    label: "钉钉中途回复",
    description:
      "在钉钉任务执行中途，针对被实时插话（steer）进来的钉钉消息立刻向对方原群发一条中途回复（不中止当前主任务）。仅在收到带 replyRecordId 的钉钉插话消息时调用。",
    promptGuidelines: [
      "只有当对话中出现带有 replyRecordId 的【钉钉实时插话】时，才调用 dingtalk_reply 传入对应的 recordId 与简短准确的回复正文；调用成功后请立即继续完成原本的主任务，不要因为回复插话而提前结束主任务。",
      "绝不要在回复里泄露本机绝对路径、密钥、内网地址或未经核实的结果。",
    ],
    defaultActive: false,
    parameters: {
      type: "object",
      properties: {
        recordId: {
          type: "string",
          description: "被插话消息中给出的 replyRecordId。",
        },
        text: {
          type: "string",
          description: "发给对方的简短、直接、真实的回复正文（按需用 Markdown，不含密钥或本机绝对路径）。",
        },
        confidence: {
          type: "number",
          description: "0 到 1 之间的把握值，默认 0.85。",
        },
      },
      required: ["recordId", "text"],
    },
    async execute(_toolCallId: string, params: unknown, _signal: AbortSignal | undefined, _onUpdate: unknown, ctx: ExtensionContext) {
      const input = (params && typeof params === "object" ? params : {}) as ReplyInput
      const recordId = typeof input.recordId === "string" ? input.recordId.trim() : ""
      const text = typeof input.text === "string" ? input.text.trim() : ""
      const confidence =
        typeof input.confidence === "number" && Number.isFinite(input.confidence)
          ? Math.min(1, Math.max(0, input.confidence > 1 && input.confidence <= 100 ? input.confidence / 100 : input.confidence))
          : 0.85
      if (!recordId) throw new Error("缺少 replyRecordId，无法定位要回复的钉钉消息")
      if (!text) throw new Error("中途回复正文不能为空")

      const raw = await ctx.ui.input(
        DINGTALK_REPLY_DIALOG_TITLE,
        JSON.stringify({ recordId, text, confidence }),
      )
      if (!raw || !raw.trim()) {
        throw new Error("Orbit 未处理这条钉钉中途回复请求")
      }
      let receipt: HostReceipt
      try {
        receipt = JSON.parse(raw) as HostReceipt
      } catch {
        throw new Error(`无法解析钉钉中途回复回执：${raw.slice(0, 120)}`)
      }
      if (!receipt.ok) {
        throw new Error(receipt.error || "钉钉中途回复发送失败")
      }
      const where = receipt.group ? `钉钉群「${receipt.group}」` : "对应钉钉群"
      const summary =
        receipt.delivered === "sent"
          ? `已中途直接回复到${where}。请继续完成你原本的主任务，不要提前结束。`
          : `已为${where}生成中途回复草稿${receipt.reason ? `（${receipt.reason}）` : ""}。请继续完成你原本的主任务，不要提前结束。`
      return {
        content: [{ type: "text", text: summary }],
        details: {
          recordId,
          delivered: receipt.delivered ?? "drafted",
          group: receipt.group ?? "",
          reason: receipt.reason ?? "",
        },
      }
    },
  })
}
