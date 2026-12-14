import { normalizeProjectPath } from "../../lib/projects";
import { useShell, type SubagentTabInfo } from "../shell/shellStore";

/**
 * 在当前会话右侧的编辑/检视面板中打开一个子 Agent 标签页，不切走当前主会话。
 *
 * 多次点击同一个子 Agent（无论是还在启动、运行中还是已结束）会复用同一个右侧标签，
 * 并把最新拿到的 `agentId`、`sessionPath`、状态合并进去；点击多个不同子 Agent 会在
 * 右侧面板并排开出多个可切换标签页。
 */
export function openSubagentTab(info: SubagentTabInfo): string {
  const path = info.workflowId
    ? `subagent:wf:${info.workflowId}:${info.phaseIndex ?? 0}:${info.name}`
    : info.agentId
      ? `subagent:agent:${info.agentId}`
      : info.sessionPath
        ? `subagent:session:${normalizeProjectPath(info.sessionPath)}`
        : `subagent:task:${info.name}`;
  useShell.getState().openFile(path, {
    pin: true,
    name: info.name,
    subagent: info,
  });
  return path;
}
