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
  action?: unknown
  text?: unknown
  reason?: unknown
  confidence?: unknown
  files?: unknown
  evolveLesson?: unknown
}

type HostReceipt = {
  ok?: boolean
  delivered?: "sent" | "drafted"
  handedOff?: boolean
  evolved?: boolean
  sentFiles?: number
  group?: string
  reason?: string
  error?: string
}

export function registerDingtalkReply(pi: ExtensionAPI): void {
  pi.registerTool({
    name: DINGTALK_REPLY_TOOL,
    label: "钉钉中途回复",
    description:
      "在钉钉任务执行中途，处理被实时插话（steer）进来的钉钉消息：若确实属于当前正在做的同一件事，可立即向对方原群发中途回复（action=\"reply\"，支持通过 files 附带发截图、视频录屏、音频或文件）；若插话其实是另一件独立事项或需要另开开发单/分支，可立即交回 Orbit 新开独立会话受理（action=\"handoff\"），不中止当前主任务。仅在收到带 replyRecordId 的钉钉插话消息时调用。",
    promptGuidelines: [
      "只有当对话中出现带有 replyRecordId 的【钉钉实时插话】时，才调用 dingtalk_reply。",
      "若插话确实针对当前正在进行的同一件事（追问本任务进度、补充本任务细节、要求先发截图/录屏、修改当前方向），调用 dingtalk_reply({ recordId, action: \"reply\", text, files?, evolveLesson?, confidence }) 中途回复并把变化融入当前工作；text 要像真同事聊天一样说大白话（照顾产品/测试/业务等非技术群友，不提「会话」「工作树」「steer」「钩子」等内部黑话）；若对方在批评本次失误、要求反思复盘、吸取教训或定下以后都要遵守的规矩，必须一并填写 evolveLesson（提炼『失误根因 + 未来所有会话通用的硬性规避步骤与止损规则』），Orbit 会自动触发自进化引擎升级长期 Skill，让未来所有新会话永久规避同类问题；如需附带发截图（png/jpg/webp/gif）、录屏视频（mp4/mov/webm）、音频或文件，传入 files 路径数组（最多 5 份，单文件 ≤ 50MB，须在工作区或临时目录内）。",
      "若插话其实是另一件独立话题（例如引用更早的历史回复要求开单修改、或需要另开独立分支/开发单），绝不要在回复里空口承诺「我接了/查完再开单」，必须立刻调用 dingtalk_reply({ recordId, action: \"handoff\", reason }) 退回 Orbit 新开独立会话真实受理。",
      "调用成功后请立即继续完成原本的主任务，不要因为处理插话而提前结束主任务，也不要在正文里泄露本机绝对路径、密钥或未经核实的结果。",
    ],
    defaultActive: false,
    parameters: {
      type: "object",
      properties: {
        recordId: {
          type: "string",
          description: "被插话消息中给出的 replyRecordId。",
        },
        action: {
          type: "string",
          enum: ["reply", "handoff"],
          description: "处理方式：\"reply\"（默认）由当前会话承接并中途回复原群；\"handoff\" 判定与当前会话主任务无关或需另开独立开发单，立即移交 Orbit 新开独立会话处理（不发送空头承诺）。",
        },
        text: {
          type: "string",
          description: "action=\"reply\" 时必填：发给对方的简短、自然、说大白话的真人同事口吻回复正文（按需用 Markdown，不含密钥、本机绝对路径或会话/工作树等系统黑话）。",
        },
        files: {
          type: "array",
          items: { type: "string" },
          description: "可选（仅 action=\"reply\"）：随正文一并发到钉钉群的本机图片（原生内联预览）、视频（mp4/mov/webm）、音频或文件路径，最多 5 份，单文件 ≤ 50MB。",
        },
        evolveLesson: {
          type: "string",
          description: "可选（仅 action=\"reply\"）：当对方批评失误、要求反思复盘、吸取教训或沉淀长期规矩时必填——用 1~3 句话提炼『失误根因 + 未来所有新会话通用的硬性规避步骤与止损规则』，触发 Orbit 自进化引擎升级长期 Skill。",
        },
        reason: {
          type: "string",
          description: "action=\"handoff\" 时填写：简短说明为何应交由独立新会话处理。",
        },
        confidence: {
          type: "number",
          description: "action=\"reply\" 时 0 到 1 之间的把握值，默认 0.85。",
        },
      },
      required: ["recordId"],
    },
    async execute(_toolCallId: string, params: unknown, _signal: AbortSignal | undefined, _onUpdate: unknown, ctx: ExtensionContext) {
      const input = (params && typeof params === "object" ? params : {}) as ReplyInput
      const recordId = typeof input.recordId === "string" ? input.recordId.trim() : ""
      const action = typeof input.action === "string" && input.action.trim().toLowerCase() === "handoff" ? "handoff" : "reply"
      const text = typeof input.text === "string" ? input.text.trim() : ""
      const reason = typeof input.reason === "string" ? input.reason.trim() : ""
      const evolveLesson = typeof input.evolveLesson === "string" ? input.evolveLesson.trim().slice(0, 1200) : ""
      const files = Array.isArray(input.files)
        ? input.files.filter((item): item is string => typeof item === "string" && item.trim().length > 0).map((item) => item.trim()).slice(0, 5)
        : []
      const confidence =
        typeof input.confidence === "number" && Number.isFinite(input.confidence)
          ? Math.min(1, Math.max(0, input.confidence > 1 && input.confidence <= 100 ? input.confidence / 100 : input.confidence))
          : 0.85
      if (!recordId) throw new Error("缺少 replyRecordId，无法定位要回复的钉钉消息")
      if (action === "reply" && !text) throw new Error("中途回复正文不能为空")

      const payload =
        action === "handoff"
          ? { recordId, action: "handoff", reason: reason || text || "与当前会话主任务不同，需独立会话受理" }
          : { recordId, action: "reply", text, confidence, ...(files.length > 0 && { files }), ...(evolveLesson && { evolveLesson }) }

      const raw = await ctx.ui.input(
        DINGTALK_REPLY_DIALOG_TITLE,
        JSON.stringify(payload),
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
        throw new Error(receipt.error || (action === "handoff" ? "移交独立会话失败" : "钉钉中途回复发送失败"))
      }
      if (action === "handoff" || receipt.handedOff) {
        return {
          content: [{
            type: "text",
            text: "已将该插话移交 Orbit 立即新开独立会话受理。请勿在当前回复里承诺替它开单或代为处理，立刻继续完成你原本的主任务。",
          }],
          details: {
            recordId,
            handedOff: true,
            group: receipt.group ?? "",
            reason: receipt.reason ?? reason,
          },
        }
      }
      const where = receipt.group ? `钉钉群「${receipt.group}」` : "对应钉钉群"
      const mediaNote = receipt.sentFiles ? `（并附带发出 ${receipt.sentFiles} 份媒体/文件）` : ""
      const evolveNote = receipt.evolved ? "；同时已触发 Orbit 自进化引擎把本次教训沉淀进长期 Skill，后续新会话将自动规避" : ""
      const summary =
        receipt.delivered === "sent"
          ? `已中途直接回复到${where}${mediaNote}${receipt.reason ? `（${receipt.reason}）` : ""}${evolveNote}。请继续完成你原本的主任务，不要提前结束。`
          : `已为${where}生成中途回复草稿${files.length ? `（含 ${files.length} 份待发附件）` : ""}${receipt.reason ? `（${receipt.reason}）` : ""}${evolveNote}。请继续完成你原本的主任务，不要提前结束。`
      return {
        content: [{ type: "text", text: summary }],
        details: {
          recordId,
          delivered: receipt.delivered ?? "drafted",
          sentFiles: receipt.sentFiles ?? 0,
          group: receipt.group ?? "",
          reason: receipt.reason ?? "",
        },
      }
    },
  })
}
