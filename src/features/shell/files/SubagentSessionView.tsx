import { memo, useEffect, useMemo, useRef, useState } from "react";
import { parseAgentLiveStream, type AgentLiveEntry, type AgentLiveStream, type AgentNode, type AgentSnapshot } from "../../../lib/agents";
import { modelLabel } from "../../../lib/model-meta";
import { normalizeProjectPath } from "../../../lib/projects";
import {
  hydrate,
  transcriptLayout,
  type DisplayMessage,
  type Json,
  type Part,
  type Tool,
  type Transcript,
  type WorkflowSnapshot,
} from "../../../lib/protocol";
import { inspectSubagent, interruptSubagent, messageSubagent, report, sessionProject, sessionStamp } from "../../../lib/rpc";
import { useWorkspace } from "../../../lib/store";
import { Markdown } from "../../../components/Markdown";
import { ModelLogo } from "../../../components/ModelMeta";
import { useLockOverscroll } from "../../../shared/hooks/useLockOverscroll";
import { ArrowUp, Bot, Check, ExternalLink, GitBranch, Loader, Square, X } from "../../../shared/ui/icons";
import { ComposerBox } from "../../chat/ComposerPrimitives";
import { InitialWorking, TranscriptGroupView } from "../../chat/Transcript";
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

/** 从 `toolName(target)` 实时摘要里还原结构化参数，供主会话 `TranscriptGroupView` / `toolLabel` 统一渲染。 */
function parseLiveToolArgs(toolName: string, rawText: string): Record<string, Json> | undefined {
  const prefix = `${toolName}(`;
  const inner = rawText.startsWith(prefix) && rawText.endsWith(")")
    ? rawText.slice(prefix.length, -1).trim()
    : rawText !== toolName
      ? rawText.trim()
      : "";
  if (!inner) return undefined;
  const lower = toolName.toLowerCase();
  if (lower === "bash" || lower === "shell" || lower === "terminal") return { command: inner };
  if (lower === "read" || lower === "edit" || lower === "write" || lower === "ls" || lower === "find") return { path: inner };
  if (lower === "grep" || lower === "search") return { pattern: inner };
  if (lower === "web_search") return { query: inner };
  if (lower.startsWith("browser_")) return { url: inner };
  return { task: inner };
}

/**
 * 把父会话推送的 `gui-agent-stream` 增量流合并进真实 `.jsonl` 投影出的 `Transcript`，
 * 让子 Agent 的运行中画面与已落盘历史 100% 复用主 Agent 的 `TranscriptGroupView`（折叠思考、
 * 工具阶段分组、流式 Markdown、Working 计时），不再出现两套割裂样式或重复文本。
 */
function mergeLiveStream(
  committed: Transcript | null,
  stream: AgentLiveStream | null,
  pendingEntries: readonly AgentLiveEntry[],
  running: boolean,
  startedAt: number | undefined,
): { messages: DisplayMessage[]; tools: Record<string, Tool>; hasLiveAssistant: boolean } {
  const messages: DisplayMessage[] = committed ? [...committed.messages] : [];
  const tools: Record<string, Tool> = committed ? { ...committed.tools } : Object.create(null);

  const liveParts: Part[] = [];
  const runningToolIds: { id: string; name: string }[] = [];
  let liveStartedAt = startedAt;
  let toolSeq = 0;

  // 若最近落盘的 assistant 消息里已有尚未拿到 toolResult 的 toolCall，直接标记为 running 并纳入匹配，
  // 避免实时流里的 tool_start 再造出一条重复工具行。
  const unresolvedCommittedNames = new Map<string, number>();
  if (running && messages.length > 0) {
    const tailMsg = messages[messages.length - 1]!.message;
    if (tailMsg.role === "assistant" && Array.isArray(tailMsg.content)) {
      for (const part of tailMsg.content) {
        if (part.type === "toolCall" && part.id && !tools[part.id]) {
          const name = part.name ?? "tool";
          tools[part.id] = { name, ...(part.arguments ? { args: part.arguments } : {}), running: true };
          runningToolIds.push({ id: part.id, name });
          unresolvedCommittedNames.set(name, (unresolvedCommittedNames.get(name) ?? 0) + 1);
        }
      }
    }
  }

  // 最近落盘的 assistant 正文文本，用于在 JSONL 刚落盘而实时流条目仍保留的窗口期去重。
  const lastCommittedAssistantText = (() => {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const msg = messages[i]!.message;
      if (msg.role === "user") break;
      if (msg.role !== "assistant") continue;
      if (typeof msg.content === "string") return msg.content.trim();
      if (Array.isArray(msg.content)) {
        const texts = msg.content.flatMap((p) => (p.type === "text" && p.text ? [p.text] : []));
        if (texts.length) return texts.join("\n").trim();
      }
    }
    return "";
  })();

  const flushAssistantParts = (keySuffix: string, settled: boolean) => {
    if (!liveParts.length) return;
    messages.push({
      id: `live-assistant-${keySuffix}`,
      startedAt: liveStartedAt,
      settled,
      message: {
        role: "assistant",
        content: [...liveParts],
        timestamp: liveStartedAt ?? Date.now(),
        ...(settled ? { stopReason: "stop" } : {}),
      },
    });
    liveParts.length = 0;
  };

  for (let i = 0; i < pendingEntries.length; i += 1) {
    const entry = pendingEntries[i]!;
    if (entry.kind === "user") {
      flushAssistantParts(`pre-${i}`, true);
      messages.push({
        id: `live-user-${entry.timestamp}-${i}`,
        message: { role: "user", content: entry.text, timestamp: entry.timestamp },
      });
      liveStartedAt = entry.timestamp;
      continue;
    }
    if (entry.kind === "tool_start") {
      const name = entry.toolName || "tool";
      const unresolved = unresolvedCommittedNames.get(name) ?? 0;
      if (unresolved > 0) {
        unresolvedCommittedNames.set(name, unresolved - 1);
        continue;
      }
      const id = `live-tool-${entry.timestamp}-${toolSeq++}`;
      const args = parseLiveToolArgs(name, entry.text);
      liveParts.push({ type: "toolCall", id, name, ...(args ? { arguments: args } : {}) });
      tools[id] = { name, ...(args ? { args } : {}), running: true };
      runningToolIds.push({ id, name });
      if (liveStartedAt == null) liveStartedAt = entry.timestamp;
      continue;
    }
    if (entry.kind === "tool_end") {
      const name = entry.toolName || "tool";
      let matchIdx = -1;
      for (let j = runningToolIds.length - 1; j >= 0; j -= 1) {
        if (runningToolIds[j]!.name === name) {
          matchIdx = j;
          break;
        }
      }
      if (matchIdx >= 0) {
        const [{ id }] = runningToolIds.splice(matchIdx, 1);
        const existing = tools[id];
        if (existing) tools[id] = { ...existing, running: false, isError: entry.isError === true };
      }
      continue;
    }
    if (entry.kind === "thinking" && entry.text.trim()) {
      liveParts.push({ type: "thinking", thinking: entry.text, thinkingComplete: true });
      if (liveStartedAt == null) liveStartedAt = entry.timestamp;
      continue;
    }
    if (entry.kind === "text" && entry.text.trim()) {
      if (lastCommittedAssistantText && entry.text.trim() === lastCommittedAssistantText) continue;
      liveParts.push({ type: "text", text: entry.text });
      if (liveStartedAt == null) liveStartedAt = entry.timestamp;
      continue;
    }
    if (entry.kind === "error" && entry.text.trim()) {
      messages.push({
        id: `live-error-${entry.timestamp}-${i}`,
        settled: true,
        message: { role: "assistant", content: [], errorMessage: entry.text, stopReason: "error", timestamp: entry.timestamp },
      });
    }
  }

  const thinking = stream?.streamingThinking?.trim() ?? "";
  const streamingText = stream?.streamingText ?? "";
  // 兼容旧版子进程把 thinking 误写进 streamingText 的兜底去重。
  const dedupedText = thinking && streamingText.trim() === thinking ? "" : streamingText;

  if (thinking) {
    liveParts.push({
      type: "thinking",
      thinking,
      thinkingComplete: Boolean(dedupedText.trim()) || !running,
    });
  }
  if (dedupedText.trim()) {
    liveParts.push({ type: "text", text: dedupedText });
  }

  let hasLiveAssistant = false;
  if (liveParts.length > 0) {
    hasLiveAssistant = true;
    messages.push({
      id: "live-assistant-tail",
      startedAt: liveStartedAt ?? startedAt,
      settled: !running,
      message: {
        role: "assistant",
        content: liveParts,
        timestamp: stream?.updatedAt ?? Date.now(),
        ...(!running ? { stopReason: "stop" } : {}),
      },
    });
  }

  return { messages, tools, hasLiveAssistant };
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
 * - 将增量流与真实 `.jsonl` 历史统一合并后，100% 复用主 Agent 的 `TranscriptGroupView`、`InitialWorking` 和 `ComposerBox`；
 * - 支持直接插话纠偏、中止与一键在顶栏打开为独立主会话。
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
  const shortModel = model ? modelLabel(model) : "";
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
  const [projected, setProjected] = useState<{ path: string; transcript: Transcript; lastTs: number } | null>(null);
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
          // 统计原始消息（含 toolResult）的最大时间戳，避免已落盘的工具调用被实时流重复渲染。
          let lastTs = 0;
          for (const msg of result.messages) {
            if (typeof msg.timestamp === "number" && msg.timestamp > lastTs) lastTs = msg.timestamp;
          }
          setProjected({ path: effectiveSessionPath, transcript: hydrate(result.messages), lastTs });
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
  const committedCount = transcript?.messages.length ?? 0;
  const lastCommittedTs = projected && projected.path === effectiveSessionPath ? projected.lastTs : 0;

  // 实时流里还没落盘进 JSONL 的最新工具/文本条目。
  const pendingLiveEntries = useMemo(() => {
    if (!activeStream?.entries.length) return [];
    if (committedCount === 0) return activeStream.entries;
    return activeStream.entries.filter((entry) => entry.kind !== "user" && entry.timestamp > lastCommittedTs);
  }, [activeStream, committedCount, lastCommittedTs]);

  const merged = useMemo(
    () => mergeLiveStream(transcript, activeStream, pendingLiveEntries, running, startedAt),
    [transcript, activeStream, pendingLiveEntries, running, startedAt],
  );
  const layout = useMemo(
    () => (merged.messages.length ? transcriptLayout(merged.messages) : null),
    [merged.messages],
  );
  const groups = useMemo(
    () => (layout ? layout.groups.map((range) => transcriptGroup(merged.messages, range, EMPTY_DURATIONS)) : []),
    [layout, merged.messages],
  );

  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const lockOverscroll = useLockOverscroll<HTMLDivElement>();
  const attachScroller = (el: HTMLDivElement | null) => {
    scrollerRef.current = el;
    lockOverscroll(el);
  };

  // 自动跟随底部（用户手动往上翻阅时不强拉）。
  const stickyRef = useRef(true);
  const streamingSignature = `${merged.messages.length}:${pendingLiveEntries.length}:${activeStream?.streamingText?.length ?? 0}:${activeStream?.streamingThinking?.length ?? 0}:${status}`;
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

  const lastGroup = groups.at(-1);
  const showInitialWorking = running && (!lastGroup || lastGroup.items[0]?.message.role === "user");
  const hasAnyContent = groups.length > 0 || showInitialWorking;
  const hasInput = input.trim().length > 0;

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-surface-canvas font-sans" data-subagent-panel={info.name}>
      {/* 精简头部：与主会话保持同样克制的纸面顶栏，避免窄栏挤成省略号 */}
      <div className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-stroke px-3">
        <div className="flex min-w-0 items-center gap-1.5">
          {running ? (
            <Loader aria-hidden className="size-3.5 shrink-0 animate-spin text-accent" strokeWidth={1.75} />
          ) : status === "completed" ? (
            <Check aria-hidden className="size-3.5 shrink-0 text-positive" strokeWidth={2} />
          ) : status === "failed" ? (
            <X aria-hidden className="size-3.5 shrink-0 text-negative" strokeWidth={2} />
          ) : (
            <Bot aria-hidden className="size-3.5 shrink-0 text-ink-3" strokeWidth={1.75} />
          )}
          <span className="max-w-[11rem] truncate text-xs font-medium text-ink-1" title={info.name}>{info.name}</span>
          {role ? (
            <span className="shrink-0 rounded-full bg-fill px-1.5 py-0.5 font-mono text-2xs leading-none text-ink-2">
              {role}
            </span>
          ) : null}
          {worktreeBranch ? (
            <span
              className="hidden max-w-[9rem] items-center gap-0.5 truncate rounded-full bg-fill px-1.5 py-0.5 font-mono text-2xs leading-none text-ink-2 sm:inline-flex"
              title={worktreePath ? `${worktreeBranch} · ${worktreePath}` : worktreeBranch}
            >
              <GitBranch aria-hidden className="size-2.5 shrink-0" strokeWidth={1.75} />
              <span className="truncate">{worktreeBranch}</span>
            </span>
          ) : null}
          {!liveOwned && model ? (
            <span className="hidden min-w-0 items-center gap-1 text-2xs text-ink-3 sm:inline-flex" title={model}>
              <ModelLogo modelId={model} size={12} />
              <span className="max-w-[8rem] truncate">{shortModel}</span>
            </span>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {running ? (
            <span className="inline-flex items-center gap-1 text-2xs tabular-nums text-accent">
              运行中{elapsedLabel ? ` · ${elapsedLabel}` : ""}
            </span>
          ) : elapsedLabel ? (
            <span className="text-2xs tabular-nums text-ink-3">{elapsedLabel}</span>
          ) : null}
          {effectiveSessionPath ? (
            <button
              type="button"
              onClick={openAsStandaloneSession}
              className="inline-flex h-6 items-center gap-1 rounded-control px-2 text-2xs text-ink-3 transition-colors hover:bg-hover hover:text-ink-1"
              title="在顶栏作为独立会话打开"
            >
              <ExternalLink aria-hidden className="size-3" strokeWidth={1.75} />
              独立会话
            </button>
          ) : null}
        </div>
      </div>

      {/* 对话区：100% 复用主 Agent 的 TranscriptGroupView 与 InitialWorking，样式与交互完全一致 */}
      <div
        ref={attachScroller}
        onScroll={(event) => {
          const el = event.currentTarget;
          stickyRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
        }}
        className="agent-transcript min-h-0 flex-1 overflow-y-auto overscroll-contain font-mono text-ui leading-5"
      >
        <div className="mx-auto flex w-full min-w-0 max-w-3xl flex-col gap-1 pb-6 pt-2">
          {groups.map((group, index) => {
            const isLiveTail =
              running &&
              index === groups.length - 1 &&
              group.items[0]?.message.role !== "user";
            return (
              <TranscriptGroupView
                key={group.id}
                group={group}
                tools={merged.tools}
                streaming={isLiveTail}
              />
            );
          })}

          {showInitialWorking ? (
            <InitialWorking startedAt={startedAt ?? null} compacting={false} />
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
          ) : errorText && !running && committedCount === 0 && !merged.hasLiveAssistant ? (
            <div className="mx-4 rounded-lg border border-negative/25 bg-negative/8 px-3 py-2 font-sans text-xs text-negative">
              {errorText}
            </div>
          ) : null}
        </div>
      </div>

      {/* 底部输入区：复用主会话双层 bezel ComposerBox 与圆形发送/中止按钮 */}
      {liveOwned ? (
        <ComposerBox>
          <div className="px-3.5 pb-1.5 pt-2.5">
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
              placeholder={running ? `引导 ${info.name}，回车发送纠偏…` : `向 ${info.name} 追加指令并唤醒…`}
              disabled={sending}
              className="w-full min-w-0 bg-transparent font-sans text-ui leading-5 text-ink-1 placeholder:text-ink-3 focus:outline-none"
            />
          </div>
          <div className="flex items-center justify-between gap-2 px-2.5 pb-2 pt-0.5">
            <div className="flex min-w-0 items-center gap-1.5 pl-1 text-xs text-ink-3">
              {model ? (
                <span className="inline-flex min-w-0 items-center gap-1.5" title={model}>
                  <ModelLogo modelId={model} size={14} />
                  <span className="truncate font-medium text-ink-2">{shortModel}</span>
                </span>
              ) : role ? (
                <span className="truncate font-mono text-2xs text-ink-3">{role}</span>
              ) : null}
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              {running && effectiveAgentId && targetConnection ? (
                <button
                  type="button"
                  onClick={() => void handleInterrupt()}
                  title="中止该子 Agent"
                  aria-label="中止"
                  className={
                    hasInput
                      ? "inline-flex h-7 items-center gap-1 rounded-full px-2.5 text-2xs font-medium text-negative transition-colors hover:bg-negative/10"
                      : "grid size-7.5 place-items-center rounded-full bg-negative text-negative-ink transition-opacity hover:opacity-90"
                  }
                >
                  <Square aria-hidden className="size-2.5 fill-current" strokeWidth={0} />
                  {hasInput ? <span>中止</span> : <span className="sr-only">中止</span>}
                </button>
              ) : null}
              {!running || hasInput ? (
                <button
                  type="button"
                  disabled={!hasInput || sending}
                  onClick={() => void handleSend()}
                  aria-label={running ? "发送纠偏" : "发送指令"}
                  className="composer-send primary-action grid size-7.5 shrink-0 place-items-center rounded-full transition-colors disabled:cursor-default disabled:opacity-40"
                >
                  <ArrowUp aria-hidden className="size-3.5" strokeWidth={2.25} />
                </button>
              ) : null}
            </div>
          </div>
        </ComposerBox>
      ) : null}
    </div>
  );
});
