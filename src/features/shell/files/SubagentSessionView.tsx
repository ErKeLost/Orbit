import { memo, useEffect, useMemo, useRef, useState } from "react";
import { parseAgentLiveStream, type AgentNode, type AgentSnapshot } from "../../../lib/agents";
import { normalizeProjectPath } from "../../../lib/projects";
import { hydrate, transcriptLayout, type Transcript, type WorkflowSnapshot } from "../../../lib/protocol";
import { inspectSubagent, interruptSubagent, messageSubagent, report, sessionProject, sessionStamp } from "../../../lib/rpc";
import { useWorkspace } from "../../../lib/store";
import { Markdown } from "../../../components/Markdown";
import { useLockOverscroll } from "../../../shared/hooks/useLockOverscroll";
import { Shimmer } from "../../../shared/ui/Shimmer";
import { ArrowUp, Bot, Check, ExternalLink, GitBranch, Loader, Square, X } from "../../../shared/ui/icons";
import { TranscriptGroupView } from "../../chat/Transcript";
import { transcriptGroup } from "../../chat/transcript-group";
import type { SubagentTabInfo } from "../shellModel";
import { workspaceTabs } from "../use-workspace-tabs";

type WorkflowTaskSnapshot = WorkflowSnapshot["phases"][number]["tasks"][number];

const EMPTY_DURATIONS: Record<string, number> = {};

function samePath(left: string | undefined, right: string | undefined): boolean {
  return Boolean(left && right) && normalizeProjectPath(left!) === normalizeProjectPath(right!);
}

function findAgentNode(snapshot: AgentSnapshot | null, agentId?: string, sessionPath?: string): AgentNode | null {
  if (!snapshot) return null;
  const walk = (nodes: AgentNode[]): AgentNode | null => {
    for (const node of nodes) {
      if (agentId && node.id === agentId) return node;
      if (sessionPath && samePath(node.sessionPath, sessionPath)) return node;
      const nested = walk(node.children);
      if (nested) return nested;
    }
    return null;
  };
  return walk([...snapshot.active, ...snapshot.recent]);
}

function parseWorkflowSnapshot(raw: string | undefined): WorkflowSnapshot | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<WorkflowSnapshot>;
    if (typeof parsed.id !== "string" || !Array.isArray(parsed.phases)) return null;
    return parsed as WorkflowSnapshot;
  } catch {
    return null;
  }
}

function findWorkflowTask(wf: WorkflowSnapshot | null | undefined, info: SubagentTabInfo): WorkflowTaskSnapshot | null {
  if (!wf) return null;
  if (info.workflowId && wf.id !== info.workflowId) return null;
  if (typeof info.phaseIndex === "number") {
    const phase = wf.phases[info.phaseIndex];
    const direct = phase?.tasks.find((t) => (info.agentId && t.agentId === info.agentId) || t.name === info.name);
    if (direct) return direct;
  }
  for (const phase of wf.phases) {
    for (const task of phase.tasks) {
      if (info.agentId && task.agentId === info.agentId) return task;
      if (info.sessionPath && samePath(task.sessionPath, info.sessionPath)) return task;
      if (info.workflowId && task.name === info.name) return task;
    }
  }
  return null;
}

function formatDurationMs(ms: number | undefined): string {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return "";
  const totalSec = Math.max(1, Math.round(ms / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return secs ? `${mins}m ${secs}s` : `${mins}m`;
}

/**
 * 判断某个子 Agent 标签页此刻是否仍在运行（供 `SurfaceTabs` 标签图标显示旋转指示）。
 */
export function isSubagentTabRunning(
  info: SubagentTabInfo,
  agents: AgentSnapshot | null,
  liveWorkflowRaw: string | undefined,
): boolean {
  const node = findAgentNode(agents, info.agentId, info.sessionPath);
  if (node) return node.status === "running" || node.status === "queued";
  const liveWf = parseWorkflowSnapshot(liveWorkflowRaw);
  const task = findWorkflowTask(liveWf, info);
  if (task) return task.status === "running";
  return info.status === "running" || info.status === "queued";
}

/**
 * 右侧面板里的子 Agent 独立会话视图：
 * - 实时订阅父会话转发的 `gui-agent-stream`（思考、流式正文、工具调用）与 `gui-workflow` / `gui-agents` 状态；
 * - 直接经 Rust `session_project` 零开销读取真实 `.jsonl` 历史并用 Orbit 原生 `TranscriptGroupView` 渲染，不另起冲突 Pi 进程、不切走当前主会话；
 * - 运行中自动增量刷新与计时，支持直接插话纠偏与中止；也可以随时按需一键在顶栏打开为独立主会话。
 */
export const SubagentSessionView = memo(function SubagentSessionView({ info }: { info: SubagentTabInfo }) {
  const activeConnectionId = useWorkspace((state) => state.connectionId);
  const workspaceCwd = useWorkspace((state) => state.cwd);
  const liveAgent = useWorkspace((state) => findAgentNode(state.agents, info.agentId, info.sessionPath));
  const liveWorkflowRaw = useWorkspace((state) => state.statuses["gui-workflow"]);
  const liveStreamRaw = useWorkspace((state) => state.statuses["gui-agent-stream"]);
  const persistedWorkflowTask = useWorkspace((state) => {
    for (const tool of Object.values(state.transcript.tools)) {
      if (!tool?.details?.workflow) continue;
      const found = findWorkflowTask(tool.details.workflow, info);
      if (found) return found;
    }
    return null;
  });

  const liveWorkflowTask = useMemo(() => {
    const liveWf = parseWorkflowSnapshot(liveWorkflowRaw);
    const fromLive = findWorkflowTask(liveWf, info);
    return fromLive ?? persistedWorkflowTask;
  }, [liveWorkflowRaw, persistedWorkflowTask, info]);

  const effectiveAgentId = liveAgent?.id ?? liveWorkflowTask?.agentId ?? info.agentId;
  const effectiveSessionPath = liveAgent?.sessionPath ?? liveWorkflowTask?.sessionPath ?? info.sessionPath;
  const effectiveCwd = liveAgent?.worktreePath ?? liveWorkflowTask?.cwd ?? info.cwd ?? workspaceCwd;
  const targetConnection = info.connectionId || activeConnectionId;

  const parsedStream = useMemo(() => parseAgentLiveStream(liveStreamRaw), [liveStreamRaw]);
  const activeStream = effectiveAgentId && parsedStream?.agentId === effectiveAgentId ? parsedStream : null;

  const status = activeStream?.status ?? liveAgent?.status ?? liveWorkflowTask?.status ?? info.status ?? "unknown";
  const running = status === "running" || status === "queued";
  const role = activeStream?.role ?? liveAgent?.role ?? liveWorkflowTask?.role ?? info.role;
  const model = activeStream?.model ?? liveAgent?.model ?? liveWorkflowTask?.model ?? info.model;
  const worktreeBranch = activeStream?.worktreeBranch ?? liveAgent?.worktreeBranch ?? liveWorkflowTask?.worktreeBranch ?? info.worktreeBranch;
  const worktreePath = activeStream?.worktreePath ?? liveAgent?.worktreePath ?? info.worktreePath;
  const summary = liveAgent?.summary ?? liveWorkflowTask?.summary ?? info.summary;
  const errorText = liveAgent?.error ?? liveWorkflowTask?.error ?? info.error;
  const startedAt = liveAgent?.startedAt ?? liveWorkflowTask?.startedAt ?? info.startedAt;
  const endedAt = liveAgent?.endedAt ?? liveWorkflowTask?.endedAt ?? info.endedAt;

  // 正在运行或仍在父进程活跃表里时，允许直接观察实时事件流并发送插话/中止。
  const liveOwned = Boolean(effectiveAgentId && targetConnection && (running || Boolean(liveAgent)));

  useEffect(() => {
    if (!liveOwned || !effectiveAgentId || !targetConnection) return;
    void inspectSubagent(effectiveAgentId, targetConnection).catch(() => undefined);
    return () => {
      void inspectSubagent(null, targetConnection).catch(() => undefined);
    };
  }, [liveOwned, effectiveAgentId, targetConnection]);

  // 1 秒跳动计时器（运行中实时显示已耗时）。
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running || !startedAt) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [running, startedAt]);
  const elapsedLabel = startedAt
    ? formatDurationMs((running ? now : (endedAt ?? now)) - startedAt)
    : "";

  // 直接经 Rust `session_project` 读真实 `.jsonl` 历史；运行中按 mtime/size 变更轻量轮询。
  const [projected, setProjected] = useState<{ path: string; transcript: Transcript } | null>(null);
  const [loadingHistory, setLoadingHistory] = useState(false);
  const loadedKeyRef = useRef<string>("");
  const wasRunningRef = useRef(running);

  useEffect(() => {
    const justSettled = wasRunningRef.current && !running;
    wasRunningRef.current = running;
    if (!effectiveSessionPath) return;
    let cancelled = false;

    const load = async (initial: boolean) => {
      try {
        const stamp = await sessionStamp(effectiveSessionPath).catch(() => undefined);
        const stampKey = stamp ? `${effectiveSessionPath}:${stamp.mtimeMs}:${stamp.size}` : "";
        if (stampKey && stampKey === loadedKeyRef.current) return;
        if (initial && !loadedKeyRef.current) setLoadingHistory(true);
        const result = await sessionProject(effectiveSessionPath).catch(() => undefined);
        if (cancelled) return;
        if (result && Array.isArray(result.messages)) {
          const contentKey = stampKey || `${effectiveSessionPath}:count:${result.count}:${result.leaf ?? ""}`;
          if (contentKey === loadedKeyRef.current) return;
          loadedKeyRef.current = contentKey;
          setProjected({ path: effectiveSessionPath, transcript: hydrate(result.messages) });
        }
      } finally {
        if (initial && !cancelled) setLoadingHistory(false);
      }
    };

    void load(true);
    if (!running) {
      if (!justSettled) {
        return () => {
          cancelled = true;
        };
      }
      // 刚完成时 Pi 可能还有尾部一行落盘延迟，300ms 后补拉一次确保不丢尾。
      const tail = window.setTimeout(() => void load(false), 300);
      return () => {
        cancelled = true;
        window.clearTimeout(tail);
      };
    }
    const timer = window.setInterval(() => void load(false), 1200);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [effectiveSessionPath, running]);

  const transcript = projected && projected.path === effectiveSessionPath ? projected.transcript : null;
  const layout = useMemo(
    () => (transcript ? transcriptLayout(transcript.messages) : null),
    [transcript],
  );
  const committedCount = transcript?.messages.length ?? 0;
  const lastCommittedTs = useMemo(() => {
    if (!transcript?.messages.length) return 0;
    let maxTs = 0;
    for (const item of transcript.messages) {
      if (typeof item.message.timestamp === "number" && item.message.timestamp > maxTs) {
        maxTs = item.message.timestamp;
      }
    }
    return maxTs;
  }, [transcript]);

  // 实时流里还没落盘进 JSONL 的最新工具/文本条目。
  const pendingLiveEntries = useMemo(() => {
    if (!activeStream?.entries.length) return [];
    if (committedCount === 0) return activeStream.entries;
    return activeStream.entries.filter((entry) => entry.kind !== "user" && entry.timestamp > lastCommittedTs);
  }, [activeStream, committedCount, lastCommittedTs]);

  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const lockOverscroll = useLockOverscroll<HTMLDivElement>();
  const attachScroller = (el: HTMLDivElement | null) => {
    scrollerRef.current = el;
    lockOverscroll(el);
  };

  // 自动跟随底部（用户手动往上翻阅时不强拉）。
  const stickyRef = useRef(true);
  const streamingSignature = `${committedCount}:${pendingLiveEntries.length}:${activeStream?.streamingText?.length ?? 0}:${activeStream?.streamingThinking?.length ?? 0}:${status}`;
  useEffect(() => {
    const el = scrollerRef.current;
    if (el && stickyRef.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [streamingSignature]);

  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);

  const handleSend = async () => {
    const text = input.trim();
    if (!text || sending || !effectiveAgentId || !targetConnection) return;
    setSending(true);
    try {
      await messageSubagent(effectiveAgentId, text, running ? "steer" : "followUp", targetConnection);
      setInput("");
    } catch (err) {
      report(err);
    } finally {
      setSending(false);
    }
  };

  const handleInterrupt = async () => {
    if (!effectiveAgentId || !targetConnection) return;
    try {
      await interruptSubagent(effectiveAgentId, targetConnection);
    } catch (err) {
      report(err);
    }
  };

  const openAsStandaloneSession = () => {
    if (!effectiveSessionPath) return;
    void workspaceTabs.openSession({ path: effectiveSessionPath, cwd: effectiveCwd }).catch(report);
  };

  const hasLiveTail =
    running ||
    pendingLiveEntries.length > 0 ||
    Boolean(activeStream?.streamingThinking) ||
    Boolean(activeStream?.streamingText);
  const hasAnyContent = committedCount > 0 || hasLiveTail;

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-surface-canvas font-sans" data-subagent-panel={info.name}>
      <div className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-stroke px-3">
        <div className="flex min-w-0 items-center gap-2">
          {running ? (
            <Loader aria-hidden className="size-3.5 shrink-0 animate-spin text-accent" strokeWidth={1.75} />
          ) : status === "completed" ? (
            <Check aria-hidden className="size-3.5 shrink-0 text-positive" strokeWidth={2} />
          ) : status === "failed" ? (
            <X aria-hidden className="size-3.5 shrink-0 text-negative" strokeWidth={2} />
          ) : (
            <Bot aria-hidden className="size-3.5 shrink-0 text-ink-3" strokeWidth={1.75} />
          )}
          <span className="truncate text-xs font-medium text-ink-1">{info.name}</span>
          {role ? <span className="shrink-0 font-mono text-2xs text-ink-3">{role}</span> : null}
          {model ? <span className="hidden truncate font-mono text-2xs text-ink-3 sm:inline">· {model}</span> : null}
          {worktreeBranch ? (
            <span className="inline-flex shrink-0 items-center gap-0.5 font-mono text-2xs text-accent-ink" title={worktreePath}>
              <GitBranch aria-hidden className="size-3" strokeWidth={1.75} />
              {worktreeBranch}
            </span>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {running ? (
            <span className="text-2xs tabular-nums text-accent">
              运行中{elapsedLabel ? ` · ${elapsedLabel}` : ""}
            </span>
          ) : elapsedLabel ? (
            <span className="text-2xs tabular-nums text-ink-3">{elapsedLabel}</span>
          ) : null}
          {running && effectiveAgentId && targetConnection ? (
            <button
              type="button"
              onClick={() => void handleInterrupt()}
              className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-2xs text-negative transition-colors hover:bg-negative/10"
              title="中止该子 Agent"
            >
              <Square aria-hidden className="size-2.5" />
              中止
            </button>
          ) : null}
          {effectiveSessionPath ? (
            <button
              type="button"
              onClick={openAsStandaloneSession}
              className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-2xs text-ink-3 transition-colors hover:bg-fill-strong hover:text-ink-1"
              title="在顶栏作为独立会话打开"
            >
              <ExternalLink aria-hidden className="size-3" strokeWidth={1.75} />
              独立会话
            </button>
          ) : null}
        </div>
      </div>

      <div
        ref={attachScroller}
        onScroll={(event) => {
          const el = event.currentTarget;
          stickyRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
        }}
        className="agent-transcript min-h-0 flex-1 overflow-y-auto overscroll-contain font-mono text-ui leading-5"
      >
        <div className="mx-auto flex w-full min-w-0 max-w-3xl flex-col gap-1 pb-6 pt-2">
          {transcript && layout && layout.groups.length > 0
            ? layout.groups.map((range) => {
                const group = transcriptGroup(transcript.messages, range, EMPTY_DURATIONS);
                return (
                  <TranscriptGroupView
                    key={group.id}
                    group={group}
                    tools={transcript.tools}
                    streaming={false}
                  />
                );
              })
            : null}

          {hasLiveTail ? (
            <div className="flex min-w-0 flex-col gap-2 px-4 pt-2">
              {pendingLiveEntries.map((entry, idx) => (
                <div
                  key={`${entry.timestamp}-${idx}`}
                  className={
                    entry.kind === "user"
                      ? "self-end rounded-xl bg-fill-strong px-3 py-2 font-sans text-ui text-ink-1"
                      : entry.kind === "tool_start" || entry.kind === "tool_end"
                        ? `font-mono text-2xs ${entry.isError ? "text-negative" : "text-ink-3"}`
                        : "min-w-0 text-ink-1"
                  }
                >
                  {entry.kind === "tool_start" ? (
                    <>
                      <span className="mr-1 text-ink-3">▸</span>
                      {entry.text}
                    </>
                  ) : entry.kind === "tool_end" ? (
                    <>
                      <span className="mr-1">{entry.isError ? "✗" : "✓"}</span>
                      {entry.text}
                    </>
                  ) : entry.kind === "user" ? (
                    <span className="whitespace-pre-wrap">{entry.text}</span>
                  ) : (
                    <Markdown content={entry.text} links="panel" />
                  )}
                </div>
              ))}

              {activeStream?.streamingThinking ? (
                <div className="whitespace-pre-wrap border-l border-stroke pl-2.5 font-sans text-2xs text-ink-3">
                  {activeStream.streamingThinking.slice(-800)}
                </div>
              ) : null}

              {activeStream?.streamingText ? (
                <div className="min-w-0 text-ink-1">
                  <Markdown content={activeStream.streamingText} animated links="panel" />
                </div>
              ) : null}

              {running ? (
                <div className="flex items-center gap-1.5 py-1 font-sans text-sm" role="status">
                  <Shimmer className="min-w-0 truncate" duration={1.6}>
                    {summary && summary !== activeStream?.streamingText
                      ? summary
                      : elapsedLabel
                        ? `Working for ${elapsedLabel}`
                        : "Working…"}
                  </Shimmer>
                </div>
              ) : null}
            </div>
          ) : null}

          {!hasAnyContent ? (
            <div className="px-4 py-6 font-sans text-xs text-ink-2">
              {loadingHistory ? (
                <div className="flex items-center justify-center py-8 text-ink-3">
                  <Loader className="size-4 animate-spin" />
                </div>
              ) : errorText ? (
                <div className="rounded-lg border border-negative/25 bg-negative/8 px-3 py-2 text-negative">
                  {errorText}
                </div>
              ) : info.output || summary ? (
                <Markdown content={info.output || summary!} links="panel" />
              ) : status === "pending" ? (
                <p className="py-6 text-center text-ink-3">等待前置阶段完成后启动…</p>
              ) : (
                <p className="py-6 text-center text-ink-3">该子会话暂无可显示的对话记录</p>
              )}
            </div>
          ) : errorText && !running && committedCount === 0 ? (
            <div className="mx-4 rounded-lg border border-negative/25 bg-negative/8 px-3 py-2 font-sans text-xs text-negative">
              {errorText}
            </div>
          ) : null}
        </div>
      </div>

      {liveOwned ? (
        <div className="flex shrink-0 items-center gap-2 border-t border-stroke bg-fill-weak px-3 py-1.5 backdrop-blur-sm">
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
            placeholder={running ? `向 ${info.name} 插话纠偏…` : `向 ${info.name} 追加指令并唤醒…`}
            disabled={sending}
            className="min-w-0 flex-1 bg-transparent py-1 font-sans text-xs text-ink-1 placeholder:text-ink-3 focus:outline-none"
          />
          <button
            type="button"
            disabled={!input.trim() || sending}
            onClick={() => void handleSend()}
            aria-label={running ? "发送纠偏" : "发送指令"}
            className="composer-send primary-action grid size-6.5 shrink-0 place-items-center rounded-md disabled:cursor-default disabled:opacity-40"
          >
            <ArrowUp aria-hidden className="size-3.5" strokeWidth={2.25} />
          </button>
        </div>
      ) : null}
    </div>
  );
});
