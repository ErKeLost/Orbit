import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type DragEvent, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { useWorkspace } from "../../lib/store";
import { getSessionTurnDurations, persistedSessionFile, report } from "../../lib/rpc";
import { forkSession } from "../../lib/fork";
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
import { ForkBanner } from "./ForkBanner";
import { BtwDrawer } from "./BtwDrawer";
import { GoalBanner } from "./GoalBanner";
import { PlanGateBanner } from "./PlanGateBanner";
import { openSubagentTab } from "./subagentTab";
import { useBtwStore } from "./btwStore";
import { sessionComposerKey } from "./composerModel";
import { setQuotes } from "./quoteStore";
import { workspaceTabs } from "../shell/use-workspace-tabs";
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

const LIGHT_THEME_GALAXY_INK = {
  border: 0.026,
  nebulaFloor: 0.25,
  nebulaPeak: 0.8,
  nebulaGamma: 0.92,
  starPeak: 0.92,
} as const;

const DARK_THEME_GALAXY_INK = {
  border: 0.032,
  nebulaFloor: 0.24,
  nebulaPeak: 0.84,
  nebulaGamma: 0.92,
  starPeak: 0.94,
} as const;

/** Orbit's `EmptySession`: theme-accent tinted dot-matrix clouds & stars on the theme canvas. */
function EmptySession({ cwd, onSubmitted, paneId, visible }: { cwd: string; onSubmitted: () => void; paneId: string; visible: boolean }) {
  const lockOverscroll = useLockOverscroll<HTMLDivElement>();
  const projects = useProjects((state) => state.projects);
  const homeDir = useWorkspace((state) => state.homeDir);
  const wallpaper = useAppearance((state) => state.chatBackground);
  const scheme = useAppearance((state) => state.scheme);
  // 项目名只显示目录名（不显示整条路径）；cwd 的分隔符可能和注册的不一致，比较走比较键。
  const key = cwd ? normalizeProjectPath(cwd) : "";
  const homeKey = homeDir ? normalizeProjectPath(homeDir) : "";
  const registered = projects.find((item) => normalizeProjectPath(item.path) === key)?.name;
  const project = key && key !== homeKey ? registered ?? pathFolderName(cwd) : null;
  const title = project ? `What should we work on in ${project}?` : "What should we work on?";
  const light = scheme === "light";
  return (
    <div ref={lockOverscroll} className="orbit-galaxy-surface relative flex h-full min-h-0 overflow-y-auto overscroll-none bg-surface-canvas text-ink-1">
      {wallpaper ? null : (
        <GalaxyDotBackground
          visible={visible}
          mode="theme"
          ink={light ? LIGHT_THEME_GALAXY_INK : DARK_THEME_GALAXY_INK}
        />
      )}
      <div className="pointer-events-none relative z-10 mx-auto flex w-full max-w-3xl flex-1 flex-col justify-center px-4 py-12">
        <div className="pointer-events-auto mb-5 px-1">
          <h1 className="truncate text-[22px] font-semibold tracking-tight text-ink-1" title={project ? cwd : undefined}>{title}</h1>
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
  // 本地会话投影通常只需 2–30ms，立刻画整屏骨架灰条会变成刺眼闪烁；延迟 140ms 再展示，
  // 且保持底部 Composer 常驻不卸载，彻底消灭「切 session 闪一下灰条 + 输入框消失重现」。
  const [showSkeleton, setShowSkeleton] = useState(false);
  useEffect(() => {
    if (!transcript.loading) {
      setShowSkeleton(false);
      return;
    }
    const timer = window.setTimeout(() => setShowSkeleton(true), 140);
    return () => window.clearTimeout(timer);
  }, [transcript.loading]);
  const skeletonVisible = transcript.loading && showSkeleton;

  const seenTurns = useRef({ sessionFile: liveSessionFile, loading: transcript.loading, userTurns });
  if (
    seenTurns.current.sessionFile !== liveSessionFile ||
    seenTurns.current.loading !== transcript.loading ||
    seenTurns.current.userTurns !== userTurns
  ) {
    const previous = seenTurns.current;
    // 只有同一会话、非加载态、且用户刚发出新轮（busy）时，+1 才算发送；
    // 防止打开只有 1 轮对话的历史会话时，从 0 → 1 误判成发送而触发升起动画和大片留白。
    const sent =
      !previous.loading &&
      !transcript.loading &&
      previous.sessionFile === liveSessionFile &&
      busy &&
      userTurns === previous.userTurns + 1;
    const switched = previous.sessionFile !== liveSessionFile && Boolean(previous.sessionFile && liveSessionFile);
    seenTurns.current = { sessionFile: liveSessionFile, loading: transcript.loading, userTurns };
    if (sent && !anchorTurn) setAnchorTurn(true);
    else if (switched && anchorTurn && !busy) setAnchorTurn(false);
  }
  // WKWebView 会把原生选区的间隙涂满选区色；挂载后聊天区改用 Custom
  // Highlight API 只重绘文字（样式见 orbit.css 的 custom-selection-highlight）。
  useSelectionHighlight(visible ? scrollerEl : null);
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

  const openAgent = useCallback((agent: AgentNode) => {
    // 所有子 Agent 统一在右侧面板以独立标签页打开（实时流 + 完整历史），不切走当前主会话。
    openSubagentTab({
      agentId: agent.id,
      name: agent.name,
      role: agent.role,
      model: agent.model,
      sessionPath: agent.sessionPath,
      cwd: agent.worktreePath || project,
      connectionId,
      worktreeBranch: agent.worktreeBranch,
      worktreePath: agent.worktreePath,
      status: agent.status,
      summary: agent.summary,
      error: agent.error,
      startedAt: agent.startedAt,
      endedAt: agent.endedAt,
    });
  }, [connectionId, project]);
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
  const initialWindow = !transcript.loading && groups.length > 0 ? groups.length > TRANSCRIPT_WINDOW + 16 : null;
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

  if (!transcript.loading && groups.length === 0 && !waiting) {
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
        className="rounded-full border border-stroke/60 bg-fill-weak px-3 py-1 font-sans text-xs text-ink-2 transition-colors duration-150 hover:bg-hover hover:text-ink-1"
      >
        显示更早的 {Math.min(TRANSCRIPT_PAGE, start)} 段（之前还有 {start} 段）
      </button>
    </div>
  ) : null;

  // 加载态与正文态共用外层布局与底部 Composer，避免加载切换瞬间卸载重挂输入框与工具栏。
  return sheet(
    <>
      <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
        {transcript.loading ? (
          <div className="relative z-10 min-h-0 flex-1 overflow-hidden">
            {skeletonVisible ? <TranscriptSkeleton /> : null}
          </div>
        ) : (
          <>
            <ForkBanner sessionFile={sessionFile} paneId={paneId} />
            {/* Kept content during a mobile host reconnect: the screen is still the
                session the user left, and saying so is the difference between "it is
                thinking" and "it is lying to me". Desktop warms Pi in the background
                after instant local preview, so it does not show a reconnect pill. */}
            {runtimeTarget === "mobile" && connection === "connecting" && transcript.messages.length > 0 ? (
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
                <div data-transcript-content className="mx-auto flex w-full min-w-0 max-w-3xl flex-col gap-3 px-2 pb-10">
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
                onAskInSideChat={
                  runtimeTarget === "desktop" && project && sessionFile
                    ? async (quotedText) => {
                        // 侧边追问是父会话在当前目录的一份分叉，带已完成的上下文；引用挂在它自己的
                        // 草稿上，再开成新 tab。分叉失败时胶囊留在原处，选区不丢。
                        try {
                          const forked = await forkSession({ sourcePath: sessionFile, cwd: project, mode: "same_cwd", title: "侧边追问" });
                          setQuotes(sessionComposerKey(forked.sessionPath), [{ role: "assistant", text: quotedText }]);
                          await workspaceTabs.openSession({ path: forked.sessionPath, cwd: forked.cwd });
                          return true;
                        } catch (error) {
                          report(error);
                          return false;
                        }
                      }
                    : undefined
                }
              />
            </div>
            {activeBtw ? <BtwDrawer key={activeBtw.id} btw={activeBtw} onClose={closeBtw} /> : null}
            <PlanGateBanner />
            <GoalBanner />
            {extensionStatusRows(extensionStatuses).map(([key, value]) => <div key={key} className="extension-status">{key}: {value}</div>)}
            <TurnChangesCard key={`${sessionFile}:${latestTurn.key}`} items={latestTurn.items} tools={transcript.tools} />
          </>
        )}
      </div>
      {/* Sending anchors the turn to the top instead of pinning to the bottom. */}
      <Composer onSubmitted={onSubmitted ?? noop} paneId={paneId} visible={visible} />
    </>,
  );
});
