import { memo, startTransition, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type DragEvent, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { useWorkspace } from "../../lib/store";
import { getSessionTurnDurations, persistedSessionFile, report } from "../../lib/rpc";
import { useWorkspaceTabs } from "../shell/use-workspace-tabs";
import type { AgentNode } from "../../lib/agents";
import { isQueuedPreview, transcriptLayout } from "../../lib/protocol";
import { readTurnDurations, saveTurnDurations, turnDurationId } from "../../lib/turn-duration";
import { normalizeProjectPath, pathFolderName, useProjects } from "../../lib/projects";
import { riseIntoAnchor, useConversationScroll } from "../../hooks/use-conversation-scroll";
import { TranscriptJumpToBottom, useTranscriptJumpVisibility } from "./TranscriptJumpToBottom";
import { useSelectionHighlight } from "../../hooks/use-selection-highlight";
import { useTranscriptSelection } from "./useTranscriptSelection";
import { TranscriptSelectionMenu } from "./TranscriptSelectionMenu";
import { useLockOverscroll } from "../../shared/hooks/useLockOverscroll";
import { AgentActivityFeed } from "../../components/agents/AgentActivityFeed";
import { AgentLiveDrawer } from "../../components/agents/AgentLiveDrawer";
import { ForkBanner } from "./ForkBanner";
import { BtwDrawer } from "./BtwDrawer";
import { GoalBanner } from "./GoalBanner";
import { PlanGateBanner } from "./PlanGateBanner";
import { useBtwStore } from "./btwStore";
import { GalaxyDotBackground } from "../background/GalaxyDotBackground";
import { TerminalDock } from "../terminal/TerminalDock";
import { CHAT_PANE_ID, useShell } from "../shell/shellStore";
import { useAppearance } from "../../lib/appearance";
import { ErrorRow, InitialWorking, TranscriptGroupView, TranscriptSkeleton } from "./Transcript";
import { TurnChangesCard } from "./TurnChanges";
import { Composer } from "./Composer";
import { DevelopmentSessionBar } from "../dingtalk/DevelopmentSessionBar";
import { isDevelopmentSession } from "../dingtalk/model/development";
import { PromptOutline } from "./PromptOutline";
import { transcriptGroup } from "./transcript-group";
import { useFrameStream } from "./useFrameStream";

/**
 * 长会话默认挂载的最后若干段，以及每点一次「显示更早」多放的段数。
 * 一段是 `transcriptLayout` 的一组（一条提问，或者一次连续回答），所以
 * 40 段大约是 20 轮对话，够撑满一屏还多。
 */
const TRANSCRIPT_WINDOW = 40;
const TRANSCRIPT_PAGE = 40;

/** 扩展状态 -> 单行字符串：选择器按值比较，内容不变就不重渲。 */
function extensionStatusLine(statuses: Record<string, string>): string {
  const rows: string[] = [];
  for (const [key, value] of Object.entries(statuses)) {
    if (key.startsWith("gui-") || !value) continue;
    rows.push(`${key}\u0000${value}`);
  }
  return rows.join("\u0001");
}

function extensionStatusRows(line: string): [string, string][] {
  if (!line) return [];
  return line.split("\u0001").map((row) => {
    const at = row.indexOf("\u0000");
    return [row.slice(0, at), row.slice(at + 1)] as [string, string];
  });
}

/** Orbit's `EmptySession`: the galaxy backdrop with the composer centered on it. */
function EmptySession({ cwd, onSubmitted, paneId, visible }: { cwd: string; onSubmitted: () => void; paneId: string; visible: boolean }) {
  const lockOverscroll = useLockOverscroll<HTMLDivElement>();
  const projects = useProjects((state) => state.projects);
  const homeDir = useWorkspace((state) => state.homeDir);
  const wallpaper = useAppearance((state) => state.chatBackground);
  // 项目名只显示目录名（不显示整条路径）；cwd 的分隔符可能和注册的不一致，比较走比较键。
  const key = cwd ? normalizeProjectPath(cwd) : "";
  const homeKey = homeDir ? normalizeProjectPath(homeDir) : "";
  const registered = projects.find((item) => normalizeProjectPath(item.path) === key)?.name;
  const project = key && key !== homeKey ? registered ?? pathFolderName(cwd) : null;
  const title = project ? `What should we work on in ${project}?` : "What should we work on?";
  return (
    // `orbit-galaxy-surface` pins the whole home page to the dark theme: the
    // plate is printed on dark paper with light ink, so it reads the same in
    // light and dark mode instead of turning into white-edged squares.
    <div ref={lockOverscroll} className="orbit-galaxy-surface relative flex h-full min-h-0 overflow-y-auto overscroll-none">
      {wallpaper ? null : <GalaxyDotBackground visible={visible} />}
      <div className="pointer-events-none relative z-10 mx-auto flex w-full max-w-4xl flex-1 flex-col justify-center px-1.5 py-12">
        <div className="pointer-events-auto mb-4 px-2.5">
          <h1 className="truncate text-lg text-ink-1" title={project ? cwd : undefined}>{title}</h1>
        </div>
        <div className="pointer-events-auto w-full">
          <Composer onSubmitted={onSubmitted} centered paneId={paneId} visible={visible} />
        </div>
      </div>
    </div>
  );
}

/** 发送后的定位由 lastUserId 变化驱动（Orbit 同款），输入框不需要通知。 */
const noop = () => undefined;

/**
 * `onSubmitted` 由壳层传入：首页工作区在发出第一条消息后要升格成真正的标签页。
 * 会话内的 ChatPane 不传，落到 `noop`。
 *
 * memo：壳层为了画拖拽落点、面板焦点这类 chrome 重渲时，props 没变就不进这棵树。
 * 这里一跑就是整段 transcript 分组 + 每个会话面板一份，拖一下面板不该付这笔钱。
 */
export const ChatPane = memo(function ChatPane({
  onSubmitted,
  paneId = CHAT_PANE_ID,
  withTerminal = false,
  visible = true,
}: { onSubmitted?: () => void; paneId?: string; withTerminal?: boolean; /** 这个面是否在屏幕上；切走但保留挂载时不跟流式帧。 */ visible?: boolean } = {}) {
  const project = useWorkspace((state) => state.cwd);
  const runtimeTarget = useWorkspace((state) => state.runtimeTarget);
  const agents = useWorkspace((state) => state.agents);
  // 只把「非 gui- 的扩展状态」拼成一个字符串交给选择器：`statuses` 整个对象每
  // 5 秒会被 `gui-runtime`（含整份 systemPrompt）换掉一次，直接订阅对象会让整块
  // 会话面（transcript + composer）白重渲一遍。
  const extensionStatuses = useWorkspace((state) => extensionStatusLine(state.statuses));
  const connection = useWorkspace((state) => state.connection);
  const connectionId = useWorkspace((state) => state.connectionId);
  const [inspectedAgent, setInspectedAgent] = useState<AgentNode | null>(null);
  const activeBtw = useBtwStore((state) => state.byPane[paneId]);
  const closeBtw = useCallback(() => useBtwStore.getState().closeBtw(paneId), [paneId]);
  const { transcript, sessionFile: liveSessionFile } = useFrameStream(visible);
  const busy = transcript.running || transcript.submitted;
  // Orbit 的 `lastUserBlockId`：换了一条新提示就重新跟随、贴底。用户消息条数
  // 作键——乐观预览被真正投递的消息替换时 id 会变，但那还是同一条提示。
  const { groups, userTurns, lastUser, lastResponse } = transcriptLayout(transcript.messages);
  const lastUserId = userTurns > 0 ? String(userTurns) : null;
  const jumpVisibility = useTranscriptJumpVisibility();
  const { scroller: ref, scrollerEl, setScroller, jumpToBottom, following } = useConversationScroll({
    lastUserId,
    content: transcript.messages,
    busy,
    onJumpChange: jumpVisibility.setVisible,
  });
  // Stretch the last turn after a send while this pane stays mounted. A remount
  // is a new visit: it uses the true transcript height so the latest reply sits
  // near the composer instead of a hole of empty space (Orbit `anchorTurn`).
  const [anchorTurn, setAnchorTurn] = useState(busy);
  // 切标签/切会话时 ChatPane 会重挂：长会话的 markdown 解析 + 布局是几百毫秒到
  // 几秒的一整块同步工作，卡在这一帧里就连标签栏的高亮都画不出来。第一帧只画
  // 骨架，把真正的正文放到下一轮 task 里的 transition 中渲染：React 可以把这棵
  // 大树分片安排，中间的帧照样画（占位条还在动、点别的标签也有反馈），而不是
  // 整机“卡成 ppt”。挂载后不再变，流式渲染不受影响。
  const [heavyReady, setHeavyReady] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => startTransition(() => setHeavyReady(true)), 0);
    return () => window.clearTimeout(timer);
  }, []);
  const seenUserTurns = useRef(userTurns);
  if (userTurns !== seenUserTurns.current) {
    // 只有「多了一条提示」才是发送；切会话/重连 hydrate 一次换进整段历史不算。
    const sent = !transcript.loading && userTurns === seenUserTurns.current + 1;
    seenUserTurns.current = userTurns;
    if (sent && !anchorTurn) setAnchorTurn(true);
  }
  // WKWebView 会把原生选区的间隙涂满选区色；挂载后聊天区改用 Custom
  // Highlight API 只重绘文字（样式见 orbit.css 的 custom-selection-highlight）。
  useSelectionHighlight(ref);
  // 选中回答文字后弹出浮动复制条（Orbit 同款交互）。
  const { selection: textSelection, dismissSelection: dismissTextSelection } = useTranscriptSelection(scrollerEl, true);
  const sessionFile = liveSessionFile ?? persistedSessionFile(project);
  const dockPosition = useShell((state) => state.terminalPosition);
  const dockOpen = useShell((state) => state.terminalOpen);
  // 桌面端的终端挂在 `WorkArea`（工作区）而不是会话面板上：关掉会话面板不该带走
  // 正在跑的 shell。手机端没有工作区网格，一屏就是聊天 + 终端，所以由这里挂。
  // 这条路径在两端都是真 PTY：`pty_spawn`/`pty_write`/`pty_resize` 是镜像命令，
  // 输出通过 socket 以 `pty.event` 回播（`src/lib/remote-pty.ts`），dock 不知道
  // 自己画的是哪台机器。
  const terminalAvailable = withTerminal;
  const historical = useQuery({
    queryKey: ["pi", "turn-durations", sessionFile],
    queryFn: () => getSessionTurnDurations(sessionFile),
    enabled: (runtimeTarget === "desktop" || runtimeTarget === "mobile") && Boolean(sessionFile),
    staleTime: Infinity,
  });
  const savedDurations = useMemo(() => ({ ...(historical.data ?? {}), ...readTurnDurations(sessionFile) }), [historical.data, sessionFile]);
  useEffect(() => {
    if (!sessionFile || transcript.loading || transcript.running || !visible) return;
    const completed = Object.fromEntries(
      groups.flatMap((range) => {
        const group = transcriptGroup(transcript.messages, range, savedDurations);
        const id = turnDurationId(group.items);
        return id && group.elapsedMs !== undefined ? [[id, group.elapsedMs]] : [];
      }),
    );
    saveTurnDurations(sessionFile, completed);
  }, [groups, sessionFile, transcript.loading, transcript.running, transcript.messages, savedDurations, visible]);

  const tabs = useWorkspaceTabs();
  const openAgent = useCallback((agent: AgentNode) => {
    // 运行中的子 agent 打开实时监控与直接接管面板（不另起冲突 Pi 进程）；
    // 已结束且有独立 session 文件的子 agent 直接打开对应子会话标签页。
    if (agent.status !== "running" && agent.status !== "queued" && agent.sessionPath) {
      void tabs.openSession({ path: agent.sessionPath, cwd: agent.worktreePath || project }).catch(report);
      return;
    }
    setInspectedAgent(agent);
  }, [project, tabs]);
  const openAgentSession = useCallback((path: string) => {
    void tabs.openSession({ path }).catch(report);
  }, [tabs]);
  const liveInspectedAgent = useMemo(() => {
    if (!inspectedAgent || !agents) return inspectedAgent;
    const find = (nodes: AgentNode[]): AgentNode | null => {
      for (const node of nodes) {
        if (node.id === inspectedAgent.id) return node;
        const nested = find(node.children);
        if (nested) return nested;
      }
      return null;
    };
    return find([...agents.active, ...agents.recent]) ?? inspectedAgent;
  }, [agents, inspectedAgent]);
  const activity = useMemo(
    () => (agents && (agents.active.length > 0 || agents.recent.length > 0) ? <AgentActivityFeed snapshot={agents} onOpenAgent={openAgent} /> : undefined),
    [agents, openAgent],
  );

  const activeGroup = transcript.active < 0 ? -1 : groups.findLastIndex(group => group.start <= transcript.active && transcript.active < group.end);
  // 最后一条 assistant 消息自带的错误已由轮内（AssistantTurn）渲染；底部横幅
  // 只展示不属于任何轮的错误（如 extension_error），避免同一个错误出现两次。
  const lastMessageError = useMemo(() => {
    if (!transcript.error || transcript.running) return undefined;
    for (let index = transcript.messages.length - 1; index >= 0; index--) {
      const message = transcript.messages[index].message;
      if (message.role === "assistant" && message.errorMessage) return message.errorMessage;
    }
    return undefined;
  }, [transcript.error, transcript.messages, transcript.running]);
  const activeHasOutput = transcript.running && activeGroup >= 0 && transcript.messages[groups[activeGroup].start].message.role !== "user";
  const waiting = transcript.submitted || (transcript.running && !activeHasOutput) || transcript.compacting;
  // After a send, the turn owning the newest prompt is stretched to a pane.
  const anchorFrom = anchorTurn ? lastUser : -1;

  /* ------------------------------------------------------------ windowing */
  // 长会话只挂载最近的一段。t3code 的 MessagesTimeline 用虚拟列表解决的是同
  // 一件事：几百段的 DOM 让滚动、布局、逐段的 ResizeObserver 全部变成 O(段数)。
  // 这里不做逐项虚拟化（聊天行高度差异太大，闪进闪出的风险高），只做
  // 按段展开：默认最近 TRANSCRIPT_WINDOW 段，顶部按钮每次往前放一段。
  //
  // 判定只做一次：这一次挂载既然已经按「全量」渲染，就一路全量到底——读到一半
  // 被抽掉上面几百行，阅读位置会跳。切换会话 / 重新打开时才重新判定，而历史
  // 会话本来就是在打开时就走窗口的那一类。
  const initialWindow = !transcript.loading && groups.length > 0 ? groups.length > TRANSCRIPT_WINDOW + TRANSCRIPT_PAGE : null;
  const [paging, setPaging] = useState(() => ({ sessionFile, windowed: initialWindow, start: null as number | null }));
  // Reset before committing the next session's DOM. A layout-effect reset can mount
  // thousands of rows once with the previous session's window.
  const sessionChanged = paging.sessionFile !== sessionFile;
  if (sessionChanged || (paging.windowed === null && initialWindow !== null)) {
    setPaging({ sessionFile, windowed: initialWindow, start: null });
  }
  const windowed = sessionChanged ? initialWindow : paging.windowed ?? initialWindow;
  const windowStart = sessionChanged ? null : paging.start;
  const autoStart = Math.max(0, groups.length - TRANSCRIPT_WINDOW);
  // 展开之后窗口从展开点继续往后长，新消息不会把它推回去。
  const start = windowed ? Math.min(windowStart ?? autoStart, autoStart) : 0;
  const pendingScrollTop = useRef<number | null>(null);
  const showEarlier = useCallback(() => {
    // 先记住展开前的总高度，DOM 提交后把差值补回 scrollTop：读者眼里内容
    // 一动不动，只是上面多出了几段。
    pendingScrollTop.current = scrollerEl?.scrollHeight ?? null;
    setPaging(current => ({ ...current, start: Math.max(0, start - TRANSCRIPT_PAGE) }));
  }, [scrollerEl, start]);
  useLayoutEffect(() => {
    const el = scrollerEl;
    const before = pendingScrollTop.current;
    if (before == null || !el) return;
    pendingScrollTop.current = null;
    // 贴着底的时候不必补：新内容在视口上方，下一次贴底就把位置收回来了。
    if (following.current) return;
    el.scrollTop += el.scrollHeight - before;
  }, [start, scrollerEl, following]);
  // A sent prompt rises from the upper screen into its anchored spot at the
  // top. On mount this only plays for a session's first send.
  const introducePrompt = useRef({ anchor: false });
  introducePrompt.current = { anchor: anchorTurn };
  const introducedPromptMount = useRef(false);
  useLayoutEffect(() => {
    const mounting = !introducedPromptMount.current;
    introducedPromptMount.current = true;
    if (!lastUserId || !introducePrompt.current.anchor) return;
    if (mounting && !(busy && userTurns === 1)) return;
    const row = transcript.messages.findLast((item) => item.message.role === "user");
    if (!row) return;
    return riseIntoAnchor(ref.current, row.id);
    // Only a new prompt starts the motion; later renders must not replay it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lastUserId]);
  const latestTurn = useMemo(() => {
    let start = 0;
    let key = "turn-0";
    for (let i = transcript.messages.length - 1; i >= 0; i -= 1) {
      const item = transcript.messages[i];
      if (item.message.role === "user" && !isQueuedPreview(item)) {
        start = i + 1;
        key = item.id;
        break;
      }
    }
    return { key, items: transcript.messages.slice(start) };
  }, [transcript.messages]);

  const waitingStatus = waiting ? (
    <InitialWorking startedAt={transcript.turnStartedAt} compacting={transcript.compacting} />
  ) : null;
  // 手机端（`MobileShell`）没有 pane 网格，一屏就是聊天 + 终端，所以 `withTerminal`
  // 由它打开；桌面端的 dock 挂在工作区（`App.tsx` 的 `WorkArea`）上，这里拿不到。
  const dockVertical = dockPosition === "top" || dockPosition === "bottom";
  const dock = terminalAvailable ? <TerminalDock cwd={project} open={dockOpen} /> : null;
  // 统一外框：空首页、骨架屏、正文共用同一个位置，这样「首页 → 第一条消息」时
  // xterm 不会被卸载重挂，PTY 不重启、不闪。
  // Let CEF dispatch file drops to the native bridge instead of navigating to the file.
  const allowFileDrop = (event: DragEvent<HTMLDivElement>) => {
    if (runtimeTarget === "desktop" && event.dataTransfer.types.includes("Files")) event.preventDefault();
  };
  const sheet = (content: ReactNode) => (
    <div
      data-chat-pane
      onDragOver={allowFileDrop}
      onDrop={allowFileDrop}
      className={`relative flex min-h-0 min-w-0 flex-1 ${dockVertical ? "flex-col" : "flex-row"}`}
    >
      {dockPosition === "top" || dockPosition === "left" ? dock : null}
      <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
        {visible && isDevelopmentSession(liveSessionFile) ? <DevelopmentSessionBar sessionFile={liveSessionFile} /> : null}
        {content}
      </div>
      {dockPosition === "bottom" || dockPosition === "right" ? dock : null}
    </div>
  );

  // 会话还没到：骨架屏占位，不要停在旧会话的内容上再突然换掉。
  // 首帧（切换后的那一帧）也只有长会话才画骨架：短会话直接出正文，不闪。
  if (transcript.loading || (!heavyReady && groups.length > 12)) {
    return sheet(
      <>
        <div className="relative z-10 min-h-0 flex-1 overflow-hidden">
          <TranscriptSkeleton />
        </div>
      </>,
    );
  }

  if (groups.length === 0 && !waiting) {
    return sheet(<EmptySession cwd={project} onSubmitted={onSubmitted ?? noop} paneId={paneId} visible={visible} />);
  }

  const renderGroup = (range: (typeof groups)[number], index: number) => {
    const streaming = transcript.running && index === activeGroup;
    const group = transcriptGroup(transcript.messages, range, savedDurations, streaming ? transcript.turnStartedAt ?? undefined : undefined);
    return (
      <TranscriptGroupView
        key={group.id}
        group={group}
        tools={transcript.tools}
        streaming={streaming}
        activity={index === lastResponse ? activity : undefined}
      />
    );
  };
  const earlier = start > 0 ? (
    <div className="flex justify-center px-4 pb-1 pt-2">
      <button
        type="button"
        onClick={showEarlier}
        className="rounded-full border border-stroke/60 bg-fill-weak px-3 py-1 font-sans text-xs text-ink-2 hover:bg-fill-strong hover:text-ink-1"
      >
        显示更早的 {Math.min(TRANSCRIPT_PAGE, start)} 段（之前还有 {start} 段）
      </button>
    </div>
  ) : null;

  return sheet(
    <>
      <ForkBanner sessionFile={sessionFile} paneId={paneId} />
      {/* Kept content during a reconnect: the screen is still the session the
          user left, and saying so is the difference between "it is thinking"
          and "it is lying to me". */}
      {connection === "connecting" && transcript.messages.length > 0 ? (
        <div className="pointer-events-none absolute inset-x-0 top-0 z-20 flex justify-center">
          <span className="mt-2 rounded-full border border-stroke/60 bg-background-base/85 px-2.5 py-1 text-2xs text-ink-2 backdrop-blur">正在重连电脑…</span>
        </div>
      ) : null}
      <div className="@container relative min-h-0 flex-1 transcript-composer-fade">
        {/* 底部渐隐的 mask 放在这层静态包裹上，而不是滚动容器本身：mask 层不用
            跟着 scrollTop 重算，滚动仍然是合成器上的纯位移（PERF.md 候选 #2）。 */}
        <div className="transcript-scroll-fade h-full">
          <div ref={setScroller} className="agent-transcript h-full overflow-y-auto overscroll-none font-mono text-ui leading-5 [overflow-anchor:none]">
          {/* Orbit's chat transcript: top-aligned content whose newest turn
              reserves a pane of height (`transcript-turn-anchor`), so a prompt
              sent with the transcript pinned to the bottom sits at the top. */}
          <div data-transcript-content className="mx-auto flex w-full min-w-0 max-w-4xl flex-col gap-1 pb-8">
            {earlier}
            {anchorFrom < start ? (
              <>
                {groups.slice(start).map((group, offset) => renderGroup(group, start + offset))}
                {waitingStatus}
              </>
            ) : (
              <>
                {groups.slice(start, anchorFrom).map((group, offset) => renderGroup(group, start + offset))}
                {/* The running turn holds its prompt, answer and status line, and
                    is stretched to a pane (`.transcript-turn-anchor`). Pinned to
                    the bottom, that pane-tall turn shows the prompt at its top
                    with the rest of the pane free — Orbit's stretched turn. */}
                <div data-transcript-anchor className="transcript-turn transcript-turn-anchor flex min-w-0 flex-col">
                  {groups.slice(anchorFrom).map((group, offset) => renderGroup(group, anchorFrom + offset))}
                  {waitingStatus}
                </div>
              </>
            )}
            {transcript.error && !transcript.running && transcript.error !== lastMessageError ? <ErrorRow error={transcript.error} /> : null}
          </div>
          </div>
        </div>
        <PromptOutline scope={ref} />
        <TranscriptJumpToBottom visibility={jumpVisibility} onJump={jumpToBottom} />
        <TranscriptSelectionMenu
          selection={textSelection}
          onDismiss={dismissTextSelection}
          onAskBtw={
            runtimeTarget === "desktop" && project
              ? (quotedText) => {
                  useBtwStore.getState().openBtw(paneId, {
                    question: "请结合当前代码和上下文解释这段内容并给出关键位置。",
                    quotedText,
                    sourceSessionPath: sessionFile,
                    cwd: project,
                  });
                }
              : undefined
          }
        />
      </div>
      {activeBtw ? <BtwDrawer key={activeBtw.id} btw={activeBtw} onClose={closeBtw} /> : null}
      <PlanGateBanner />
      <GoalBanner />
      {liveInspectedAgent ? (
        <AgentLiveDrawer
          agent={liveInspectedAgent}
          connectionId={connectionId}
          onClose={() => setInspectedAgent(null)}
          onOpenSession={openAgentSession}
        />
      ) : null}
      {extensionStatusRows(extensionStatuses).map(([key, value]) => <div key={key} className="extension-status">{key}: {value}</div>)}
      <TurnChangesCard key={`${sessionFile}:${latestTurn.key}`} items={latestTurn.items} tools={transcript.tools} />
      {/* Sending anchors the turn to the top instead of pinning to the bottom. */}
      <Composer onSubmitted={onSubmitted ?? noop} paneId={paneId} visible={visible} />
    </>,
  );
});
