import { useEffect, useState, type CSSProperties, type MouseEvent as ReactMouseEvent } from "react";
import { elapsedMs, formatAgentElapsed, hasRunningAgents, type AgentNode, type AgentSnapshot } from "../../lib/agents";
import { interruptSubagent, report } from "../../lib/rpc";
import { useWorkspace } from "../../lib/store";
import {
  copyText,
  isDesktopTauri,
  openContextMenu,
  REVEAL_IN_FILE_MANAGER,
  revealInFileManager,
  type ContextMenuEntry,
} from "../../shared/ui/contextMenu";
import { Copy, Eye, FolderOpen, GitBranch, Square } from "../../shared/ui/icons";
import { Icon } from "../Icon";
import { agentIcon, STATUS_LABELS } from "./agent-icon";
import "./agent-activity.css";

type AgentActivityFeedProps = {
  snapshot: AgentSnapshot;
  onOpenAgent?: (agent: AgentNode) => void;
};

function AgentAvatar({ agent }: { agent: AgentNode }) {
  const title = [agent.name, STATUS_LABELS[agent.status], agent.model].filter(Boolean).join(" · ");
  return (
    <span className={`agent-feed-avatar is-${agent.status}`} data-logo={agent.logo ?? undefined} title={title} aria-hidden="true">
      <Icon name={agentIcon(agent)} />
      <i className="agent-feed-badge" />
    </span>
  );
}

function statusText(agent: AgentNode) {
  if (agent.status === "running") return agent.summary || "正在处理";
  if (agent.status === "queued") return "等待启动";
  // Codex shows a short preview of the worker's answer on the status line rather
  // than its full output, which stays in the supervisor's context.
  if (agent.status === "completed") return agent.summary ? `已完成 — ${agent.summary}` : "已完成";
  if (agent.status === "aborted") return "已中止";
  if (agent.status === "failed") return agent.error || "执行失败";
  return agent.summary || "状态更新";
}

/**
 * Why a row is or is not clickable. A worker's session file exists from its first
 * entry on, so a running worker opens too — the tab is how a user follows what a
 * sub-agent is doing instead of waiting for its FINAL_ANSWER. A worker that died
 * before writing anything (bad model, no API key) has nothing to open, and saying
 * so is better than a row that silently ignores the click.
 */
function openHint(agent: AgentNode): string {
  if (agent.status === "running") return "打开子会话（实时流式监控与纠偏）";
  if (agent.sessionPath) return "打开子会话";
  if (agent.status === "queued") return "子会话尚未启动";
  return "子会话没有落盘（启动即失败），失败原因见上方";
}

function AgentLine({ agent, depth, now, onOpenAgent }: { agent: AgentNode; depth: number; now: number; onOpenAgent?: (agent: AgentNode) => void }) {
  const hint = openHint(agent);
  const interactive = Boolean(agent.sessionPath) || agent.status === "running";
  const content = <>
    <AgentAvatar agent={agent} />
    <span className="agent-feed-copy">
      <strong>
        {agent.name}
        {agent.role ? <span className="ml-1.5 rounded bg-fill px-1 py-0.5 font-mono text-[10px] font-normal text-ink-3">{agent.role}</span> : null}
        {agent.worktreeBranch ? <span className="ml-1 rounded bg-accent/15 px-1 py-0.5 font-mono text-[10px] font-normal text-accent-ink" title={agent.worktreePath}>⎇ {agent.worktreeBranch}</span> : null}
      </strong>
      <span className={agent.status === "running" ? "agent-feed-shimmer" : undefined}>{statusText(agent)}</span>
    </span>
    <time>{formatAgentElapsed(elapsedMs(agent, now))}</time>
  </>;
  const style = { "--agent-depth": depth } as CSSProperties;
  const onContextMenu = (event: ReactMouseEvent) => {
    const items: ContextMenuEntry[] = [];
    if (interactive && onOpenAgent) {
      items.push({
        label: agent.status === "running" ? "打开实时监控抽屉" : "查看子会话",
        icon: <Eye strokeWidth={1.75} />,
        onSelect: () => onOpenAgent(agent),
      });
    }
    if (agent.status === "running") {
      items.push({
        label: "中断子 Agent",
        icon: <Square strokeWidth={1.75} />,
        danger: true,
        onSelect: () => {
          const target = useWorkspace.getState().connectionId || useWorkspace.getState().cwd;
          void interruptSubagent(agent.id, target).catch(report);
        },
      });
    }
    items.push(
      { type: "separator" },
      {
        label: "复制名称",
        icon: <Copy strokeWidth={1.75} />,
        onSelect: () => copyText(agent.name, "已复制名称"),
      },
      {
        label: "复制 Agent ID",
        icon: <Copy strokeWidth={1.75} />,
        onSelect: () => copyText(agent.id, "已复制 ID"),
      },
    );
    if (agent.sessionPath) {
      items.push({
        label: "复制会话路径",
        icon: <Copy strokeWidth={1.75} />,
        onSelect: () => copyText(agent.sessionPath!, "已复制会话路径"),
      });
    }
    if (agent.worktreeBranch) {
      items.push({
        label: `复制分支名 (${agent.worktreeBranch})`,
        icon: <GitBranch strokeWidth={1.75} />,
        onSelect: () => copyText(agent.worktreeBranch!, "已复制分支名"),
      });
    }
    if (agent.worktreePath) {
      items.push({
        label: "复制 Worktree 路径",
        icon: <Copy strokeWidth={1.75} />,
        onSelect: () => copyText(agent.worktreePath!, "已复制 Worktree 路径"),
      });
      if (isDesktopTauri()) {
        items.push({
          label: REVEAL_IN_FILE_MANAGER,
          icon: <FolderOpen strokeWidth={1.75} />,
          onSelect: () => revealInFileManager(agent.worktreePath!),
        });
      }
    }
    openContextMenu(event, { label: "子 Agent 操作", width: 228, items });
  };
  return <>
    {interactive
      ? <button type="button" className={`agent-feed-line is-${agent.status}`} data-nested={depth > 0 || undefined} style={style} title={hint} onClick={() => onOpenAgent?.(agent)} onContextMenu={onContextMenu}>{content}</button>
      : <div className={`agent-feed-line is-${agent.status}`} data-nested={depth > 0 || undefined} style={style} title={hint} onContextMenu={onContextMenu}>{content}</div>}
    {agent.children.map(child => <AgentLine key={child.id} agent={child} depth={depth + 1} now={now} onOpenAgent={onOpenAgent} />)}
  </>;
}

export function AgentActivityFeed({ snapshot, onOpenAgent }: AgentActivityFeedProps) {
  const running = hasRunningAgents(snapshot);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [running]);
  const roots = [...snapshot.active, ...snapshot.recent];
  if (roots.length === 0) return null;
  return <div className="agent-feed" aria-label="子 agent 活动">
    {roots.map(agent => <AgentLine key={agent.id} agent={agent} depth={0} now={now} onOpenAgent={onOpenAgent} />)}
  </div>;
}
