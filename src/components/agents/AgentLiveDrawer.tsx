import { useEffect, useRef, useState } from "react";
import { parseAgentLiveStream, type AgentNode } from "../../lib/agents";
import { inspectSubagent, interruptSubagent, messageSubagent, report } from "../../lib/rpc";
import { useWorkspace } from "../../lib/store";
import { STATUS_LABELS } from "./agent-icon";
import { ArrowUp, Check, GitBranch, Loader, Square, X } from "../../shared/ui/icons";

type Props = {
  agent: AgentNode;
  connectionId: string;
  onClose: () => void;
  onOpenSession?: (sessionPath: string) => void;
};

/**
 * 实时子 Agent 监控与直接接管面板：
 * 直接挂载到父进程维护的活子进程事件流（`gui-agent-stream`），
 * 不另起冲突 Pi 进程，支持实时查看思考/工具调用、随时插话纠偏/唤醒和一键中止。
 */
export function AgentLiveDrawer({ agent, connectionId, onClose, onOpenSession }: Props) {
  const rawStream = useWorkspace((state) => state.statuses["gui-agent-stream"]);
  const stream = parseAgentLiveStream(rawStream);
  const activeStream = stream?.agentId === agent.id ? stream : null;
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const scrollerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!connectionId) return;
    void inspectSubagent(agent.id, connectionId).catch(() => undefined);
    return () => {
      void inspectSubagent(null, connectionId).catch(() => undefined);
    };
  }, [agent.id, connectionId]);

  const entryCount = activeStream?.entries.length ?? 0;
  const streamingLen = (activeStream?.streamingText?.length ?? 0) + (activeStream?.streamingThinking?.length ?? 0);
  useEffect(() => {
    const el = scrollerRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [entryCount, streamingLen]);

  const status = activeStream?.status ?? agent.status;
  const running = status === "running" || status === "queued";
  const worktreeBranch = activeStream?.worktreeBranch ?? agent.worktreeBranch;
  const worktreePath = activeStream?.worktreePath ?? agent.worktreePath;
  const role = activeStream?.role ?? agent.role;
  const model = activeStream?.model ?? agent.model;

  const handleSend = async () => {
    const text = input.trim();
    if (!text || sending || !connectionId) return;
    setSending(true);
    try {
      await messageSubagent(agent.id, text, running ? "steer" : "followUp", connectionId);
      setInput("");
    } catch (error) {
      report(error);
    } finally {
      setSending(false);
    }
  };

  const handleInterrupt = async () => {
    if (!connectionId) return;
    try {
      await interruptSubagent(agent.id, connectionId);
    } catch (error) {
      report(error);
    }
  };

  return (
    <div className="mx-auto w-full max-w-4xl px-1.5 pb-1.5">
      <div
        className="flex flex-col overflow-hidden rounded-lg border border-line bg-fill-weak font-sans text-ui backdrop-blur-sm"
        role="region"
        aria-label={`子 agent ${agent.name} 实时视图`}
      >
        <div className="flex min-h-9 items-center justify-between gap-2 border-b border-stroke px-3 py-1.5">
          <div className="flex min-w-0 items-center gap-2">
            {running ? (
              <Loader aria-hidden className="size-3.5 shrink-0 animate-spin text-accent" strokeWidth={1.75} />
            ) : status === "completed" ? (
              <Check aria-hidden className="size-3.5 shrink-0 text-positive" strokeWidth={2} />
            ) : status === "failed" ? (
              <X aria-hidden className="size-3.5 shrink-0 text-negative" strokeWidth={2} />
            ) : (
              <span className="inline-block size-2 shrink-0 rounded-full bg-ink-3" />
            )}
            <span className="truncate text-ui font-medium text-ink-1">
              {activeStream?.path ?? agent.path ?? agent.name}
            </span>
            {role ? <span className="shrink-0 font-mono text-2xs text-ink-3">{role}</span> : null}
            <span className="shrink-0 text-2xs text-ink-3">· {STATUS_LABELS[status] ?? status}</span>
            {model ? <span className="hidden truncate font-mono text-2xs text-ink-3 sm:inline">· {model}</span> : null}
            {worktreeBranch ? (
              <span className="inline-flex shrink-0 items-center gap-0.5 font-mono text-2xs text-accent-ink" title={worktreePath}>
                <GitBranch aria-hidden className="size-3" strokeWidth={1.75} />
                {worktreeBranch}
              </span>
            ) : null}
          </div>
          <div className="flex shrink-0 items-center gap-1">
            {agent.sessionPath && onOpenSession ? (
              <button
                type="button"
                onClick={() => onOpenSession(agent.sessionPath!)}
                className="h-6 rounded-md px-2 text-2xs text-ink-2 transition-colors hover:bg-fill-strong hover:text-ink-1"
              >
                打开完整会话
              </button>
            ) : null}
            {running ? (
              <button
                type="button"
                onClick={() => void handleInterrupt()}
                className="inline-flex h-6 items-center gap-1 rounded-md px-2 text-2xs text-negative transition-colors hover:bg-negative/10"
                title="中止该子 agent"
              >
                <Square aria-hidden className="size-2.5" />
                中止
              </button>
            ) : null}
            <button
              type="button"
              onClick={onClose}
              aria-label="关闭子 agent 实时视图"
              className="grid size-6 shrink-0 place-items-center rounded-md text-ink-3 transition-colors hover:bg-fill-strong hover:text-ink-1"
            >
              <X aria-hidden className="size-3.5" strokeWidth={1.75} />
            </button>
          </div>
        </div>

        <div ref={scrollerRef} className="max-h-64 space-y-1.5 overflow-y-auto px-3 py-2 font-mono text-xs leading-5">
          {activeStream && activeStream.entries.length > 0 ? (
            activeStream.entries.map((entry, idx) => (
              <div
                key={`${entry.timestamp}-${idx}`}
                className={
                  entry.kind === "user"
                    ? "rounded-md bg-fill px-2.5 py-1.5 font-sans text-ink-1"
                    : entry.kind === "tool_start" || entry.kind === "tool_end"
                      ? `text-2xs ${entry.isError ? "text-negative" : "text-ink-3"}`
                      : "whitespace-pre-wrap text-ink-2"
                }
              >
                {entry.kind === "user" ? <span className="mr-1.5 text-2xs text-accent-ink">指令</span> : null}
                {entry.kind === "tool_start" ? <span className="mr-1 text-ink-3">▸</span> : null}
                {entry.kind === "tool_end" ? <span className="mr-1">{entry.isError ? "✗" : "✓"}</span> : null}
                {entry.text}
              </div>
            ))
          ) : (
            <div className="font-sans text-2xs text-ink-3">{agent.summary || agent.task}</div>
          )}
          {activeStream?.streamingThinking ? (
            <div className="whitespace-pre-wrap border-l border-stroke pl-2.5 text-2xs text-ink-3">
              {activeStream.streamingThinking.slice(-600)}
            </div>
          ) : null}
          {activeStream?.streamingText ? (
            <div className="whitespace-pre-wrap text-ink-1">{activeStream.streamingText}</div>
          ) : null}
        </div>

        <div className="flex items-center gap-2 border-t border-stroke px-3 py-1.5">
          <input
            type="text"
            value={input}
            onChange={(event) => setInput(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey) {
                event.preventDefault();
                void handleSend();
              }
            }}
            placeholder={running ? `直接向 ${agent.name} 插话纠偏…` : `向空闲的 ${agent.name} 追加任务并唤醒…`}
            disabled={sending}
            className="min-w-0 flex-1 bg-transparent py-1 font-sans text-xs text-ink-1 placeholder:text-ink-3 focus:outline-none"
          />
          <button
            type="button"
            disabled={!input.trim() || sending}
            onClick={() => void handleSend()}
            aria-label={running ? "发送纠偏" : "发送任务"}
            className="composer-send primary-action grid size-6.5 shrink-0 place-items-center rounded-md disabled:cursor-default disabled:opacity-40"
          >
            <ArrowUp aria-hidden className="size-3.5" strokeWidth={2.25} />
          </button>
        </div>
      </div>
    </div>
  );
}
