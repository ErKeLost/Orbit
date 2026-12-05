import { startTransition, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type DragEvent, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { useWorkspace, useWorkspaceStore } from "../../lib/store";
import { getSessionTurnDurations, persistedSessionFile, report } from "../../lib/rpc";
import { useWorkspaceTabs } from "../shell/use-workspace-tabs";
import type { AgentNode } from "../../lib/agents";
import { groupDisplayMessages, reuseGroups, type Transcript } from "../../lib/protocol";
import { readTurnDurations, saveTurnDurations, turnDurationId, turnElapsedMs } from "../../lib/turn-duration";
import { useProjects } from "../../lib/projects";
import { riseIntoAnchor, useConversationScroll } from "../../hooks/use-conversation-scroll";
import { TranscriptJumpToBottom, useTranscriptJumpVisibility } from "./TranscriptJumpToBottom";
import { useSelectionHighlight } from "../../hooks/use-selection-highlight";
import { useTranscriptSelection } from "./useTranscriptSelection";
import { TranscriptSelectionMenu } from "./TranscriptSelectionMenu";
import { useLockOverscroll } from "../../shared/hooks/useLockOverscroll";
import { AgentActivityFeed } from "../../components/agents/AgentActivityFeed";
import { GalaxyDotBackground } from "../background/GalaxyDotBackground";
import { TerminalDock } from "../terminal/TerminalDock";
import { CHAT_PANE_ID, useShell } from "../shell/shellStore";
import { useAppearance } from "../../lib/appearance";
import { ErrorRow, InitialWorking, TranscriptGroupView, TranscriptSkeleton, type TranscriptGroup } from "./Transcript";
import { Composer } from "./Composer";
import { DevelopmentSessionBar } from "../dingtalk/DevelopmentSessionBar";
import { isDevelopmentSession } from "../dingtalk/model/development";
import { PromptOutline } from "./PromptOutline";

/**
 * 分组缓存按「连接」（SessionScope 的 facade store）缓存，而不是按这次挂载：
 * 切标签页/切项目会重挂 ChatPane，但同一个连接的 facade 是稳定的，重挂时直接
 * 命中上一次的分组结果（`reuseGroups` 还保证流式 tick 之间只重算最后一组），
 * 长会话回来时不再从头分组一遍。
 */
const groupCache = new WeakMap<object, ReturnType<typeof groupDisplayMessages>>();

/**
 * 渲染层的分组对象也按原始分组缓存：`memo(TranscriptGroupView)` 比的是 props
 * 引用，如果每帧都给所有分组新建一个 `{id, items, indexes, ...}` 包装对象，
 * 那 memo 就等于没写——一条 300 组的长会话会跟着每个流式帧整屏重渲染。
 * 值没变就交回同一个对象，只有真正在变的那一组（正在流式的那一组）换引用。
 */
const groupViewCache = new WeakMap<object, TranscriptGroup & { indexes: number[] }>();

/**
 * 一组的「基础时间」（提示段开始时间、从历史里读到的耗时）只跟这一组和
 * `savedDurations` 有关。流式时每帧都会重算整张表，但它们没变：按组对象缓存，
 * 每个流式帧就只剩正在变的那一组需要真算。
 */
type GroupBaseTimes = { durations: Readonly<Record<string, number>>; startedAt?: number; elapsedMs?: number };
const groupTimeCache = new WeakMap<object, GroupBaseTimes>();

function groupBaseTimes(group: { items: TranscriptGroup["items"] }, durations: Readonly<Record<string, number>>): GroupBaseTimes {
  const cached = groupTimeCache.get(group);
  if (cached && cached.durations === durations) return cached;
  // 整组从第一次运行开始计时（和 reducer 写在首条 assistant 上的墙钟时长同一个
  // 口径），实时计时才不会在 worker 结果迟到、又起了一轮之后突然重新从 0 数。
  const startedAt = group.items.find((item) => item.startedAt !== undefined)?.startedAt;
  const elapsedMs = turnElapsedMs(group.items, durations);
  const next = { durations, startedAt, elapsedMs };
  groupTimeCache.set(group, next);
  return next;
}

/**
 * Commits the streaming transcript to React once per animation frame while a
 * turn runs (Orbit's foreground cadence), and synchronously when idle.
 *
 * `visible=false` 是切走了但还挂着的会话面（`WorkspaceSurface` 保留最近几个标签页）：
 * 它不跟帧，否则后台跑着的几个会话各自按 60fps 重渲染；切回来的那一下提交一次到最新。
 */
function useFrameStream(visible: boolean) {
  // Per-frame streaming: read the store this pane is scoped to, so a background
  // session pane keeps streaming its own transcript.
  const store = useWorkspaceStore();
  const [view, setView] = useState<Transcript>(() => store.getState().transcript);
  useEffect(() => {
    const read = () => store.getState().transcript;
    let frame = 0;
    const commit = () => {
      frame = 0;
      const next = read();
      setView((current) => (current === next ? current : next));
    };
    const unsubscribe = store.subscribe((state, previous) => {
      if (state.transcript === previous.transcript) return;
      if (!visible) return;
      if (!state.transcript.running) {
        if (frame) cancelAnimationFrame(frame);
        frame = 0;
        commit();
        return;
      }
      if (!frame) frame = requestAnimationFrame(() => startTransition(commit));
    });
    commit();
    return () => {
      unsubscribe();
      if (frame) cancelAnimationFrame(frame);
    };
  }, [store, visible]);
  return view;
}

/**
 * 长会话默认挂载的最后若干段，以及每点一次「显示更早」多放的段数。
 * 一段是 `groupDisplayMessages` 的一组（一条提问，或者一次连续回答），所以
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
  const project = cwd && cwd !== homeDir ? (projects.find((item) => item.path === cwd)?.name ?? cwd.split(/[\\/]/).filter(Boolean).at(-1)) : null;
  const title = project ? `What should we work on in ${project}?` : "What should we work on?";
  return (
    // `orbit-galaxy-surface` pins the whole home page to the dark theme: the
    // plate is printed on dark paper with light ink, so it reads the same in
    // light and dark mode instead of turning into white-edged squares.
    <div ref={lockOverscroll} className="orbit-galaxy-surface relative flex h-full min-h-0 overflow-y-auto overscroll-none">
      {wallpaper ? null : <GalaxyDotBackground />}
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
 */
export function ChatPane({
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
  const transcript = useFrameStream(visible);
  const busy = transcript.running || transcript.submitted;
  // Orbit 的 `lastUserBlockId`：换了一条新提示就重新跟随、贴底。用户消息条数
  // 作键——乐观预览被真正投递的消息替换时 id 会变，但那还是同一条提示。
  const userTurns = useMemo(() => transcript.messages.reduce((count, item) => (item.message.role === "user" ? count + 1 : count), 0), [transcript.messages]);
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
  // `null` = 默认窗口（最近 TRANSCRIPT_WINDOW 段）；展开后是一个绝对下标。
  const [windowStart, setWindowStart] = useState<number | null>(null);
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
  const liveSessionFile = useWorkspace((state) => state.state?.sessionFile);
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
  // 和 useFrameStream 读的是同一个 facade：用它作分组缓存的键，跨重挂命中。
  const store = useWorkspaceStore();
  // 上一张分组表：整表没变时沿用它，下游（包括 effect）不会被无意义的引用变化叫醒。
  const groupsRef = useRef<(TranscriptGroup & { indexes: number[] })[] | null>(null);

  const groups = useMemo<(TranscriptGroup & { indexes: number[] })[]>(() => {
    const raw = reuseGroups(groupCache.get(store) ?? [], groupDisplayMessages(transcript.messages));
    groupCache.set(store, raw);
    const claimed = new Set<number>();
    const mapped = raw.map((group) => {
      const base = groupBaseTimes(group, savedDurations);
      let elapsedMs = base.elapsedMs;
      if (elapsedMs !== undefined) {
        if (claimed.has(elapsedMs)) elapsedMs = undefined;
        else claimed.add(elapsedMs);
      }
      const startedAt = base.startedAt ?? (transcript.running && group.indexes.includes(transcript.active) ? transcript.turnStartedAt ?? undefined : undefined);
      // 值没变就交回上一次的对象，否则 `memo(TranscriptGroupView)` 每帧都会失效。
      const previous = groupViewCache.get(group);
      if (previous && previous.startedAt === startedAt && previous.elapsedMs === elapsedMs) return previous;
      const next = { id: group.id, items: group.items, indexes: group.indexes, startedAt, elapsedMs } as TranscriptGroup & { indexes: number[] };
      groupViewCache.set(group, next);
      return next;
    });
    // 整张表都没变就交回同一个数组：下游的 effect 与 map 不必再跑一遍。
    const last = groupsRef.current;
    if (last && last.length === mapped.length && mapped.every((group, index) => group === last[index])) return last;
    groupsRef.current = mapped;
    return mapped;
  }, [store, transcript.messages, transcript.running, transcript.active, transcript.turnStartedAt, savedDurations]);

  useEffect(() => {
    if (!sessionFile || transcript.running) return;
    const completed = Object.fromEntries(
      groups.flatMap((group) => {
        const id = turnDurationId(group.items);
        return id && group.elapsedMs !== undefined ? [[id, group.elapsedMs]] : [];
      }),
    );
    saveTurnDurations(sessionFile, completed);
  }, [groups, sessionFile, transcript.running]);

  const tabs = useWorkspaceTabs();
  const openAgent = useCallback((agent: AgentNode) => {
    // 子 agent 会话开成独立标签页：当前会话（可能正在跑）不受影响。
    if (agent.sessionPath) void tabs.openSession({ path: agent.sessionPath }).catch(report);
  }, [tabs]);
  const activity = agents && (agents.active.length > 0 || agents.recent.length > 0) ? <AgentActivityFeed snapshot={agents} onOpenAgent={openAgent} /> : undefined;

  const activeGroup = transcript.active < 0 ? -1 : groups.findLastIndex((group) => group.indexes.includes(transcript.active));
  const lastAssistant = (() => {
    for (let index = groups.length - 1; index >= 0; index -= 1) {
      if (groups[index].items[0]?.message.role !== "user") return groups[index];
    }
    return undefined;
  })();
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
  const activeHasOutput = transcript.running && activeGroup >= 0 && groups[activeGroup]?.items[0]?.message.role !== "user";
  const waiting = transcript.submitted || (transcript.running && !activeHasOutput) || transcript.compacting;
  // After a send, the turn owning the newest prompt is stretched to a pane.
  const anchorFrom = anchorTurn
    ? groups.findLastIndex(group => group.items[0]?.message.role === "user")
    : -1;

  /* ------------------------------------------------------------ windowing */
  // 长会话只挂载最近的一段。t3code 的 MessagesTimeline 用虚拟列表解决的是同
  // 一件事：几百段的 DOM 让滚动、布局、逐段的 ResizeObserver 全部变成 O(段数)。
  // 这里不做逐项虚拟化（聊天行高度差异太大，闪进闪出的风险高），只做
  // 按段展开：默认最近 TRANSCRIPT_WINDOW 段，顶部按钮每次往前放一段。
  //
  // 判定只做一次：这一次挂载既然已经按「全量」渲染，就一路全量到底——读到一半
  // 被抽掉上面几百行，阅读位置会跳。切换会话 / 重新打开时才重新判定，而历史
  // 会话本来就是在打开时就走窗口的那一类。
  const windowRef = useRef<boolean | null>(null);
  if (windowRef.current === null && groups.length > 0) {
    windowRef.current = groups.length > TRANSCRIPT_WINDOW + TRANSCRIPT_PAGE;
  }
  const windowed = windowRef.current === true;
  const autoStart = Math.max(0, groups.length - TRANSCRIPT_WINDOW);
  // 展开之后窗口从展开点继续往后长，新消息不会把它推回去。
  const start = windowed ? Math.min(windowStart ?? autoStart, autoStart) : 0;
  const pendingScrollTop = useRef<number | null>(null);
  const showEarlier = useCallback(() => {
    // 先记住展开前的总高度，DOM 提交后把差值补回 scrollTop：读者眼里内容
    // 一动不动，只是上面多出了几段。
    pendingScrollTop.current = scrollerEl?.scrollHeight ?? null;
    setWindowStart(Math.max(0, start - TRANSCRIPT_PAGE));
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
  // 换会话时重新判定窗口，并清掉上一条会话的展开偏移。只认真正的切换：
  // 挂载时再清一次会让第一次渲染的判定白做（并且多一帧全量渲染的可能）。
  const lastSession = useRef(sessionFile);
  useLayoutEffect(() => {
    if (lastSession.current === sessionFile) return;
    lastSession.current = sessionFile;
    windowRef.current = null;
    setWindowStart(null);
  }, [sessionFile]);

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
  const runningLabel = transcript.phase && transcript.phase !== "就绪" ? transcript.phase : "Working…";
  const waitingStatus = waiting ? (
    <InitialWorking label={runningLabel} startedAt={transcript.turnStartedAt} compacting={transcript.compacting} />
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

  const renderGroup = (group: (typeof groups)[number], index: number) => (
    <TranscriptGroupView
      key={group.id}
      group={group}
      tools={transcript.tools}
      streaming={transcript.running && index === activeGroup}
      activity={group === lastAssistant ? activity : undefined}
    />
  );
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
        <TranscriptSelectionMenu selection={textSelection} onDismiss={dismissTextSelection} />
      </div>
      {extensionStatusRows(extensionStatuses).map(([key, value]) => <div key={key} className="extension-status">{key}: {value}</div>)}
      {/* Sending anchors the turn to the top instead of pinning to the bottom. */}
      <Composer onSubmitted={onSubmitted ?? noop} paneId={paneId} visible={visible} />
    </>,
  );
}
