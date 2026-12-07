import { dingtalkStatus, type DingtalkEmployeeScope, type DingtalkRecord } from "../../lib/dingtalk";

/** 流程任务的每一步都按记录上的账号重新核对：账号或群绑定变了就不能推进。 */
export async function employeeScope(record: DingtalkRecord): Promise<DingtalkEmployeeScope> {
  const status = await dingtalkStatus();
  const owner = status.auth.ownerProfile;
  const binding = status.config.bindings.find((item) => item.id === record.bindingId);
  if (!owner || owner !== record.ownerProfile || !binding || binding.conversationId !== record.conversationId || binding.cwd !== record.cwd) {
    throw new Error("钉钉账号或群绑定已变更，不能继续这件任务");
  }
  return { owner, bindingId: binding.id, conversationId: binding.conversationId, cwd: binding.cwd };
}
