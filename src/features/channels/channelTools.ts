import { connectionSnapshot, request } from "../../lib/rpc";

/** `gui-extension` 发布的工具状态键（见 `src-tauri/resources/gui-extension.ts`）。 */
export const TOOLS_STATUS = "gui-tools";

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
 * 把「全部工具」群的会话工具集恢复完整，返回补回的工具名列表。
 *
 * 群的会话是长期的：Pi 会把每一轮的工具集写进会话文件，若这个群早先按只读起草过，
 * 旧会话恢复后会继续只剩只读工具。这里在非只读起草前主动检查 `gui-tools`（若快照
 * 尚未上报则先触发一次 `/gui-tools`），把当前全部可用工具（含 bash、edit、write、
 * git_archaeology、联网搜索、子 agent、MCP 等）一并补回，只加不减。
 */
export async function widenConfiguredTools(connectionId: string): Promise<string[]> {
  let status = parse(connectionSnapshot(connectionId)?.statuses?.[TOOLS_STATUS]);
  if (!status) {
    await request({ type: "prompt", message: "/gui-tools" }, 10_000, connectionId).catch(() => undefined);
    status = parse(connectionSnapshot(connectionId)?.statuses?.[TOOLS_STATUS]);
  }
  if (!status) return [];
  const active = Array.isArray(status.active) ? status.active : [];
  const available = Array.isArray(status.tools)
    ? status.tools.map((tool) => tool.name).filter((name): name is string => typeof name === "string" && name.length > 0)
    : [];
  const missing = available.filter((name) => !active.includes(name));
  if (!missing.length) return [];
  await request({ type: "prompt", message: `/gui-tools-set ${JSON.stringify([...active, ...missing])}` }, 30_000, connectionId);
  return [...missing];
}
