import { Suspense, lazy, useEffect, useMemo, useState } from "react";
import type { PointerEvent as ReactPointerEvent } from "react";
import { MetricsSync } from "./lib/metrics";
import { useWorkspace } from "./lib/store";
import { useWorkspaceBootstrap, useWorkspaceShortcuts } from "./hooks/use-workspace-shell";
import { useProjectRegistry } from "./hooks/use-project-registry";
import { useDesktopNotifications } from "./hooks/use-desktop-integration";
import { RemotePairingScreen } from "./components/remote/RemotePairingScreen";
import { ScreenOverlay } from "./components/screen/ScreenOverlay";
import { PerfHud } from "./components/PerfHud";
import { perfSpan } from "./lib/perf-monitor";
import { Panel } from "./components/Panels";

const VoicePage = lazy(() => import("./features/voice/ui/VoicePage").then((module) => ({ default: module.VoicePage })));
import { flushForegroundEvents } from "./lib/rpc";
import { useArtifactIntake } from "./features/artifacts/useArtifactIntake";
import { useQuickSend } from "./features/quick-composer/useQuickSend";
import { installQuickComposerShortcut } from "./lib/desktop-integration";
import { InspectorPanel } from "./features/shell/inspector/InspectorPanel";
import { ProjectRail } from "./features/shell/project/ProjectRail";
import { CompactRail } from "./features/shell/rail/CompactRail";
import { QuickOpen } from "./features/search/QuickOpen";
import { TitleBar } from "./features/shell/tabs/TitleBar";
import { MobileShell } from "./features/shell/rail/MobileShell";
import { useShell } from "./features/shell/shellStore";
import { WindowWallpaper } from "./features/shell/WindowWallpaper";
import { TerminalDock } from "./features/terminal/TerminalDock";
import { BrowserDock } from "./features/browser/BrowserDock";
import { BrowserPip } from "./features/browser/BrowserPip";
import { SettingsView } from "./features/settings/SettingsView";
import { InboxView } from "./features/inbox/InboxView";
import { useLinkedSessionActivityPoller } from "./features/inbox/hooks/useLinkedSessionActivity";
import { ErrorBoundary } from "./shared/ui/ErrorBoundary";
import { SearchView } from "./features/search/SearchView";
import { AutomationsView } from "./features/automations/AutomationsView";
import { useAutomationScheduler } from "./features/automations/useAutomationScheduler";
import { DingtalkView } from "./features/dingtalk/DingtalkView";
import { useDingtalkBridge } from "./features/dingtalk/useDingtalkBridge";
import { DouyinView } from "./features/douyin/DouyinView";
import { useDouyinChannel } from "./features/douyin/useDouyinChannel";
import { useSessionTitles } from "./features/chat/sessionTitle";
import { useBrowserViews } from "./features/browser/use-browser-views";
import { setSplitRatio as setSplitRatioLayout, type LayoutNode } from "./features/shell/paneLayout";
import { WorkspaceSurface } from "./features/shell/WorkspaceSurface";
import { paneDropFromPoint, setTitleTabDrop, titleTabDropFromPoint, useTabDrop, type PaneDrop } from "./features/shell/paneDrop";
import { useWorkspaceTabs, useWorkspaceTabsEffects } from "./features/shell/use-workspace-tabs";
import { setGrabbing, suppressTextSelection } from "./shared/lib/drag";

/** Phone-sized windows and the Android app use the stacked MobileShell. */
const MOBILE_QUERY = "(max-width: 760px)";

/** 切走后仍保持挂载的标签页面板数（含激活的）。每个会话面是一棵消息树 + 一个 CodeMirror 实例。 */
const KEEP_ALIVE_SURFACES = 6;
const EMPTY_ENTERING: Record<string, never> = {};

function useMobileLayout(forced: boolean) {
  const [matches, setMatches] = useState(() => typeof window !== "undefined" && window.matchMedia(MOBILE_QUERY).matches);
  useEffect(() => {
    const media = window.matchMedia(MOBILE_QUERY);
    const update = () => setMatches(media.matches);
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);
  return forced || matches;
}

function WorkArea() {
  const panel = useWorkspace((state) => state.panel);
  useSessionTitles();

  // 把当前面板写到 <html>：性能监控在记录停顿/掉帧时要能说出「当时在哪个界面」。
  // 一次属性写，不在渲染路径上做别的事。
  useEffect(() => {
    document.documentElement.dataset.perfPanel = panel;
  }, [panel]);

  // 整页面板的切换是一次大范围的 show/hide：切过去/切回来都要重新布局、重绘
  // 整棵会话面。这里量的是「提交之后到下一帧画完」——即新界面的布局+光栅化成本，
  // 在 HUD 里表现为 `paint:settings 180ms`。
  useEffect(() => {
    const span = perfSpan(`paint:${panel}`);
    let inner = 0;
    const outer = requestAnimationFrame(() => {
      inner = requestAnimationFrame(() => span.end());
    });
    return () => {
      cancelAnimationFrame(outer);
      if (inner) cancelAnimationFrame(inner);
      span.end();
    };
  }, [panel]);

  const cwd = useWorkspace((state) => state.cwd);
  const connectionId = useWorkspace((state) => state.connectionId);
  const projectRailOpen = useShell((state) => state.projectRailOpen);
  const activeWorkspaceId = useShell((state) => state.activeWorkspaceId);
  // 激活标签页的布局：分隔条拖拽预览要拿它改写；只在它真的变了时重渲染这一层。
  const activeLayout = useShell((state) => state.workspaces.find((item) => item.id === state.activeWorkspaceId)?.layout ?? null);
  // 存在的标签页集合（拼成一个字符串：只有开关标签页时才变，不会因为任何面板更新就重渲染）。
  const workspaceIdsKey = useShell((state) => state.workspaces.map((item) => item.id).join("\n"));
  const aliveIds = useMemo(() => (workspaceIdsKey ? workspaceIdsKey.split("\n") : []), [workspaceIdsKey]);
  const movePane = useShell((state) => state.movePane);
  const setSplitRatio = useShell((state) => state.setSplitRatio);
  const terminalOpen = useShell((state) => state.terminalOpen);
  const terminalPosition = useShell((state) => state.terminalPosition);
  const terminalVertical = terminalPosition === "top" || terminalPosition === "bottom";
  const tabs = useWorkspaceTabs();
  // A sash drag previews through a local tree and only writes on release.
  const [previewLayout, setPreviewLayout] = useState<LayoutNode | null>(null);
  const [paneDrag, setPaneDrag] = useState<PaneDrop | null>(null);
  const [detaching, setDetaching] = useState<string | null>(null);
  const tabDrop = useTabDrop();
  // 切走的标签页面板不卸载（见 `WorkspaceSurface`），但也不无限留着：每个会话面都是
  // 一棵消息树 + 一个 CodeMirror 实例。按最近使用保留几个 —— 来回切的两三个标签页
  // 永远在，更早的再切回去时像以前一样重新挂载。
  const recentIds = useShell((state) => state.recentWorkspaces);
  const mountedIds = [activeWorkspaceId, ...recentIds]
    .filter((id, index, all) => aliveIds.includes(id) && all.indexOf(id) === index)
    .slice(0, KEEP_ALIVE_SURFACES);
  // 终端是工作区级的 dock（Orbit 的 `ProjectTerminalDock`）：它和面板网格平级、
  // 一直挂载，所以关掉最后一个会话面板、或者切到设置/收件箱，都不会把正在跑的
  // shell 一起拆掉。其它整页面板不占终端的位置，只在聊天面上露出来。
  const terminalDock = <TerminalDock cwd={cwd} open={panel === "chat" && terminalOpen} />;
  // A pane a split just created slides in from the edge it took. The store
  // records that edge, so `data-pane-enter` is on the pane's first paint and
  // the animation starts from the offscreen keyframe (never a final-position
  // flash). Panes present when the tree mounts, or swapped in place, just
  // appear. The pane is a clip box (`overflow-clip`), not a scroll container,
  // so focus/`scrollIntoView` inside it cannot drag it mid-slide.
  const entering = useShell((state) => state.entering);
  const clearEntering = useShell((state) => state.clearEntering);

  // `animationend` is the normal clear path, but under reduced motion the
  // animation is disabled and that event never fires — which would leave
  // `data-pane-enter` (and any animation) on the pane forever. Clear any pane
  // that outlives the enter animation.
  useEffect(() => {
    const ids = Object.keys(entering);
    if (ids.length === 0) return;
    const timer = window.setTimeout(() => {
      for (const id of ids) clearEntering(id);
    }, 400);
    return () => window.clearTimeout(timer);
  }, [entering, clearEntering]);

  // Orbit's `PaneTree` drag: track the pointer, hit-test the live panes and
  // resolve the target edge when the pointer is released.
  // monocode 的 DRAG_THRESHOLD：移动超过 5px 才算拖拽，避免点击把手就闪提示。
  const DRAG_THRESHOLD = 5;
  const paneDragStart = (fromId: string) => (event: ReactPointerEvent<HTMLElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const pointerId = event.pointerId;
    const handle = event.currentTarget;
    handle.setPointerCapture(pointerId);
    const restoreSelection = suppressTextSelection();
    const startX = event.clientX;
    const startY = event.clientY;
    let active = false;
    let lastX = event.clientX;
    let lastY = event.clientY;
    const move = (ev: globalThis.PointerEvent) => {
      if (!active) {
        if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < DRAG_THRESHOLD) return;
        active = true;
        setGrabbing(true);
      }
      lastX = ev.clientX;
      lastY = ev.clientY;
      const element = document.elementFromPoint(lastX, lastY);
      if (element?.closest("[data-title-tab-strip]")) {
        setDetaching(fromId);
        setPaneDrag(null);
        // monocode 的精细插入：面板拖到某个工作区标签页上时，提示会插到它的前/后。
        const titleTab = titleTabDropFromPoint(lastX, lastY);
        setTitleTabDrop(titleTab ? { fromId, ...titleTab } : null);
        return;
      }
      setTitleTabDrop(null);
      setDetaching(null);
      const over = paneDropFromPoint(lastX, lastY);
      setPaneDrag(over && over.id !== fromId ? { fromId, overId: over.id, edge: over.edge } : null);
    };
    const finish = (commit: boolean) => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", cancel);
      window.removeEventListener("keydown", onKey);
      restoreSelection();
      setGrabbing(false);
      setPaneDrag(null);
      setDetaching(null);
      setTitleTabDrop(null);
      if (handle.hasPointerCapture(pointerId)) handle.releasePointerCapture(pointerId);
      if (!commit || !active) return;
      // Orbit 的 `onDetachPane`: a pane dropped on the title strip becomes a
      // workspace tab of its own; 指在某个标签页上时插到它的前/后。
      const element = document.elementFromPoint(lastX, lastY);
      if (element?.closest("[data-title-tab-strip]")) {
        const titleTab = titleTabDropFromPoint(lastX, lastY);
        const workspace = titleTab
          ? useShell.getState().detachPaneToWorkspace(fromId, titleTab.targetTabId, titleTab.position)
          : useShell.getState().detachPaneToWorkspace(fromId);
        if (workspace) void tabs.show(workspace.id);
        return;
      }
      const over = paneDropFromPoint(lastX, lastY);
      if (over && over.id !== fromId) movePane(fromId, over.id, over.edge);
    };
    const up = () => finish(true);
    const cancel = () => finish(false);
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key !== "Escape") return;
      ev.preventDefault();
      finish(false);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", cancel);
    window.addEventListener("keydown", onKey);
  };

  // Switching connections catches the newly visible stream up at once.
  useEffect(() => {
    flushForegroundEvents();
  }, [connectionId]);

  // 整页界面（设置/收件箱/搜索/自动化）不替代会话面，只是画在它旁边：会话面用
  // `hidden` 收起来但不卸载，终端 PTY、浏览器页、编辑器状态都不会因为“去设置看一下”
  // 而重启。收起时 `BrowserTab` 会把原生子视图 hide（它不属于页面布局，不主动藏就会
  // 浮在设置界面上面）。
  // 但「移动端 / 笔记 / 产物 / 命令」这类侧栏页面就画在这个工作区里（`Panel`），所以
  // 只有那四个整页 overlay 才把整块 `hidden`——否则挂在这里的 `Panel` 会跟着一起
  // 藏掉，只剩一片黑。
  const overlayPanel = panel === "settings" || panel === "inbox" || panel === "search" || panel === "automations" || panel === "dingtalk" || panel === "douyin";
  return (
    <>
      <section className={overlayPanel ? "hidden" : "flex min-h-0 min-w-0 flex-1 flex-col"}>
        {/* 红绿灯归属：展开栏开着→展开栏头部让位；侧栏真的画出来→侧栏头部让位；
            侧栏没画（关掉了、或首页/没有项目）→ 标题栏自己让位，不能被 tab 盖住。 */}
        <TitleBar
          railsHidden={!projectRailOpen}
        />
        <MetricsSync />
        {/* 终端属于工作区，不属于某一个会话面板：关掉聊天面板时 shell 必须继续跑，
            所以 dock 挂在这一层，跟面板网格平级。它一直挂载（收起来只是 `hidden`），
            切面板、关会话都不会重启 PTY。 */}
        <div className={`relative flex min-h-0 min-w-0 flex-1 ${terminalVertical ? "flex-col" : "flex-row"}`}>
          {terminalPosition === "top" || terminalPosition === "left" ? terminalDock : null}
          <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
            {/* 面板网格同样是「收起不卸载」：切到命令/笔记这类侧面板时它只是 `hidden`，
                里面的浏览器页、编辑器、会话（以及它们的滚动与草稿）都还在；浏览器页的
                原生子视图由 `BrowserTab` 在量到 0 尺寸时 hide，回来仍是同一个页面。 */}
            <div className={panel === "chat" ? "relative min-h-0 min-w-0 flex-1" : "hidden"}>
              {/* 每个最近用过的标签页各有一层（`WorkspaceSurface`）：激活的可见，其余
                  `visibility: hidden` 留着状态 —— 切标签不再重挂会话面，后台会话也不跟帧。 */}
              {mountedIds.map((id) => (
                <WorkspaceSurface
                  key={id}
                  id={id}
                  active={id === activeWorkspaceId}
                  previewLayout={id === activeWorkspaceId ? previewLayout : null}
                  entering={id === activeWorkspaceId ? entering : EMPTY_ENTERING}
                  paneDrag={id === activeWorkspaceId ? paneDrag : null}
                  tabDrop={id === activeWorkspaceId ? tabDrop : null}
                  detaching={id === activeWorkspaceId ? detaching : null}
                  onClearEntering={clearEntering}
                  onPaneDragStart={paneDragStart}
                  onSashPreview={(sash, boundary) => setPreviewLayout(activeLayout ? setSplitRatioLayout(activeLayout, sash.splitId, sash.index, boundary) : null)}
                  onSashCommit={(sash, boundary) => {
                    setPreviewLayout(null);
                    setSplitRatio(sash.splitId, sash.index, boundary);
                  }}
                  onSashCancel={() => setPreviewLayout(null)}
                />
              ))}
            </div>
            {panel === "chat" ? null : <Panel />}
            {/*
              语音页常驻：它里面是 three.js 的 WebGL 画布，每次挂载都要重建 context、
              重编译着色器、重传纹理——在 WKWebView 上这一步就是"进去闪一下、再重画一遍"。
              所以它挂在会话面这一层，只靠 CSS 隐藏，切走切回都不重建。
            */}
            {/*
              隐藏用 opacity + absolute，不用 `hidden`/`display:none`：display:none 会把
              画布量成 0×0，切回来时 ResizeObserver 再触发一次 resize，画面就会"闪一下
              再重画"。保持占位尺寸，切回去只是把透明度打开。
            */}
            <div
              className={
                panel === "voice"
                  ? "relative flex min-h-0 min-w-0 flex-1 flex-col"
                  : "pointer-events-none absolute inset-0 -z-10 opacity-0"
              }
              aria-hidden={panel !== "voice"}
            >
              <Suspense fallback={<div className="min-h-0 flex-1" />}>
                <VoicePage visible={panel === "voice"} />
              </Suspense>
            </div>
          </div>
          {terminalPosition === "bottom" || terminalPosition === "right" ? terminalDock : null}
        </div>
      </section>
      {panel === "settings" ? <SettingsView /> : null}
      {/* Overlay surfaces are boundaries of their own: a provider returning an
          unexpected shape must not take the workspace panes down with it. */}
      {panel === "inbox" ? (
        <ErrorBoundary label="收件箱">
          <InboxView />
        </ErrorBoundary>
      ) : null}
      {panel === "search" ? <SearchView /> : null}
      {panel === "automations" ? <AutomationsView /> : null}
      {panel === "dingtalk" ? (
        <ErrorBoundary label="钉钉">
          <DingtalkView />
        </ErrorBoundary>
      ) : null}
      {panel === "douyin" ? (
        <ErrorBoundary label="抖音">
          <DouyinView />
        </ErrorBoundary>
      ) : null}
    </>
  );
}

const openSearch = () => useWorkspace.getState().set({ panel: "search" });

export default function App() {
  // 壳层的连接/scope 同步只挂一次：所有组件共享同一个会话控制器。
  useWorkspaceTabsEffects();
  const projectRailOpen = useShell((state) => state.projectRailOpen);
  const cwd = useWorkspace((state) => state.cwd);
  const homeDir = useWorkspace((state) => state.homeDir);
  const workspaceMode = useWorkspace((state) => state.workspaceMode);
  // Without a project folder the session column has nothing to list (home mode
  // and the empty state both render only "没有项目文件夹"), so the shell shows
  // only the rail and the new-session surface.
  const withSessions = workspaceMode === "project" && Boolean(cwd) && cwd !== homeDir;
  useAutomationScheduler();
  // 钉钉桥接的网页端那一半：收下的 @ 消息在群绑定的项目里起会话起草，草稿写回收件箱。
  useDingtalkBridge();
  // 抖音频道同一套：评论在作品绑定的项目（或工作目录）里起草。
  useDouyinChannel();
  // One project registry for both sides: the desktop publishes it to the Host,
  // the phone mirrors it, and a request from the phone is applied on the desktop.
  useProjectRegistry();
  const collapsedRailMode = useShell((state) => state.collapsedRailMode);
  const bootstrap = useWorkspaceBootstrap();
  const online = useWorkspace((state) => state.connection === "online");
  const mobile = useMobileLayout(bootstrap.runtimeTarget === "mobile");
  useWorkspaceShortcuts(online, (value) => {
    const shell = useShell.getState();
    const next = typeof value === "function" ? value(shell.projectRailOpen) : value;
    shell.setProjectRailOpen(next);
  });
  useDesktopNotifications();
  // agent 写下的产物从 status 通道接过来落库；挂一次就够。
  useArtifactIntake();
  // Quick composer 发出去的文字在这里落地（当前会话 / 后台标签页）。
  useQuickSend();
  // 关联了收件箱条目的会话：后台轮询条目有没有新动态，提醒画在会话面上。
  useLinkedSessionActivityPoller();
  // 唤起小窗的全局快捷键：主窗口活着就一直在（小窗自己起不了快捷键）。
  useEffect(() => {
    let release: (() => void) | undefined;
    void installQuickComposerShortcut().then((off) => {
      release = off;
    });
    return () => release?.();
  }, []);
  // The browser column's own startup (orphaned views, `browser:open`) belongs to
  // the browser feature, not to this root.
  useBrowserViews();

  if (bootstrap.runtimeTarget === "mobile" && bootstrap.pairing.required) {
    return (
      <RemotePairingScreen
        pairingUri={bootstrap.pairing.uri}
        connecting={bootstrap.pairing.connecting}
        error={bootstrap.pairing.error}
        onPairingUriChange={bootstrap.setPairingUri}
        onConnect={(value) => void bootstrap.connectPairing(value)}
      />
    );
  }

  if (mobile) {
    return (
      <>
        <WindowWallpaper />
        <div className="relative z-10 flex h-full min-h-0 flex-col">
          <MobileShell onSearch={openSearch} />
        </div>
        <ScreenOverlay />
        <PerfHud />
      </>
    );
  }

  return (
    <>
    <WindowWallpaper />
    <div className="workspace-background body-glass relative z-10 flex h-full flex-col text-ink-1">
      {/* Browser tabs are pane tabs, so they need no wrapper of their own. */}
      <div className="flex min-h-0 min-w-0 flex-1">
        {projectRailOpen ? (
          <ProjectRail visible onSearch={openSearch} />
        ) : collapsedRailMode === "compact" ? (
          <CompactRail />
        ) : null}
        <WorkArea />
        {/* 检视栏是窗口的一列，和浏览器列同侧：文件与历史属于这个项目，不属于某次会话。 */}
        <InspectorPanel visible={withSessions} online={online} />
        {/* 浏览器列是窗口的一列，不是任何工作区/面板里的一格：切标签、切面板、
            关面板都带着它的页面一起留下。手机端没有这一栏。 */}
        <BrowserDock />
        {/* 画中画：浮在窗口上的那一页。它是同一个原生视图换了个矩形，所以画在
            页面之上（系统子视图永远在上面），而工具条在页面上面那条空地里。 */}
        <BrowserPip />
        <QuickOpen />
      </div>
      <ScreenOverlay />
      <PerfHud />
    </div>
    </>
  );
}
