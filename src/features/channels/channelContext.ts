import { connectionSnapshot, request } from "../../lib/rpc";

/** `/gui-channel-context` 发布的状态键（见 `src-tauri/resources/channel-context.ts`）。 */
export const CONTEXT_STATUS = "gui-channel-context";

/**
 * 把这一回合的稳定层（回复规范、判断标准、技能里的角色与判断、输出格式）装进会话的系统提示。
 * 这样用户消息只剩这一条来话的数据，规范不随每条消息重复。
 *
 * 返回它有没有真的生效：没生效就不能提交回合——没有规范的起草等于让模型自己决定怎么回群。
 */
export async function armContext(connectionId: string, text: string, options?: { dingtalkReply?: boolean }): Promise<boolean> {
  try {
    const payload = options?.dingtalkReply ? { text, dingtalkReply: true } : { text };
    await request({ type: "prompt", message: `/gui-channel-context ${JSON.stringify(payload)}` }, 30_000, connectionId);
    const status = connectionSnapshot(connectionId)?.statuses?.[CONTEXT_STATUS];
    const context = status ? JSON.parse(status) : null;
    return context?.armed === true;
  } catch (error) {
    console.warn("channel: context not armed", error);
    return false;
  }
}
