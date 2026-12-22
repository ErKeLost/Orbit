import { connectionSnapshot, request } from "../../lib/rpc";

/** `gui-extension` 发布的工具状态键（见 `src-tauri/resources/gui-extension.ts`）。 */
export const TOOLS_STATUS = "gui-tools";

/** 「全部工具」的会话里该有的基础工具。缺一个都算配置没落地，比如没有 bash 就没法跑 glab。 */
const CONFIGURED_TOOLS = ["read", "bash", "edit", "write", "grep", "find", "ls", "git_archaeology"] as const;

type ToolsStatus = { active?: string[]; tools?: { name: string }[] };

function parse(status: string | undefined): ToolsStatus | null {
  if (!status) return null;
  try {
    const value = JSON.parse(status) as ToolsStatus;
    return value && typeof value === "object" ? value : null;
  } catch {
    return null;
  }
}

/**
 * 把这一轮该有的工具加回会话，返回补上的名字。
 *
 * 群的会话是长期的：Pi 把每一轮的工具集写进会话文件（`toolsAdded`/`toolsRemoved`），
 * 恢复会话时照它来。所以「配置成全部工具」不等于「会话里有全部工具」——这个群早先按只读起草过
 * 一次，那份收窄就留在会话里了；guard 的 disarm 只恢复同一个进程内的记忆，进程重启即失效。
 * 每一轮非只读的起草都先把缺的补回去，旧会话会自愈，也不再依赖上一轮是什么权限。
 *
 * 只加不减：传回去的是当前激活集 + 缺的基础工具，用户或扩展已经打开的工具不会被关掉。
 * 拿不到工具状态（会话刚起、扩展还没发）时什么都不做——宁可不补，也不能把激活集写窄。
 */
export async function widenConfiguredTools(connectionId: string): Promise<string[]> {
  const status = parse(connectionSnapshot(connectionId)?.statuses?.[TOOLS_STATUS]);
  if (!status) return [];
  const active = Array.isArray(status.active) ? status.active : [];
  const available = new Set((Array.isArray(status.tools) ? status.tools : []).map((tool) => tool.name));
  const missing = CONFIGURED_TOOLS.filter((name) => available.has(name) && !active.includes(name));
  if (!missing.length) return [];
  await request({ type: "prompt", message: `/gui-tools-set ${JSON.stringify([...active, ...missing])}` }, 30_000, connectionId);
  return [...missing];
}
