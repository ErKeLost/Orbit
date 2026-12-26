import { Suspense, useCallback, useEffect, useMemo, useState } from "react";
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
import { fullPagePanels, Panel } from "./components/Panels";

import { VoicePage } from "./features/shell/lazySurfaces";
import { flushForegroundEvents } from "./lib/rpc";
import { useArtifactIntake } from "./features/artifacts/useArtifactIntake";
import { useQuickSend } from "./features/quick-composer/useQuickSend";
import { installQuickComposerShortcut } from "./lib/desktop-integration";
import { installDesktopCompanion } from "./features/desktop-companion/controller";
import { ArtifactPanel, InspectorPanel } from "./features/shell/inspector/InspectorPanel";
import { ProjectRail } from "./features/shell/project/ProjectRail";
import { UpdateReadyBanner } from "./components/UpdateReadyBanner";
import { CompactRail } from "./features/shell/rail/CompactRail";
import { QuickOpen } from "./features/search/QuickOpen";
import { TitleBar } from "./features/shell/tabs/TitleBar";
import { MobileShell } from "./features/shell/rail/MobileShell";
import { isWorkbenchPanelId, useShell } from "./features/shell/shellStore";
import { WindowWallpaper } from "./features/shell/WindowWallpaper";
import { WindowControls } from "./features/shell/WindowControls";
import { TerminalDock } from "./features/terminal/TerminalDock";
import { BrowserDock } from "./features/browser/BrowserDock";
import { BrowserPip } from "./features/browser/BrowserPip";
import { useLinkedSessionActivityPoller } from "./features/inbox/hooks/useLinkedSessionActivity";
import { useAutomationScheduler } from "./features/automations/useAutomationScheduler";
import { useDingtalkBridge } from "./features/dingtalk/useDingtalkBridge";
import { useDouyinChannel } from "./features/douyin/useDouyinChannel";
import { useSessionTitles } from "./features/chat/sessionTitle";
import { useBrowserViews } from "./features/browser/use-browser-views";
import { WorkbenchLayout } from "./features/shell/WorkbenchLayout";
import { WorkspaceSurface } from "./features/shell/WorkspaceSurface";
import { useBootReveal } from "./features/shell/useBootReveal";
import { paneDropFromPoint, setTitleTabDrop, titleTabDropFromPoint, useTabDrop, type PaneDrop } from "./features/shell/paneDrop";
import { useWorkspaceTabs, useWorkspaceTabsEffects } from "./features/shell/use-workspace-tabs";
import { setGrabbing, stableHandlerFor, suppressTextSelection } from "./shared/lib/drag";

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
    update();
    return () => media.removeEventListener("change", update);
  }, []);
  return forced || matches;
}

function WorkArea() {
  const panel = useWorkspace((state) => state.panel);
  const voiceVisible = panel === "voice";
  const [voiceVisited, setVoiceVisited] = useState(voiceVisible);
  if (voiceVisible && !voiceVisited) setVoiceVisited(true);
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
  const online = useWorkspace((state) => state.connection === "online");
  const projectRailOpen = useShell((state) => state.projectRailOpen);
  const activeWorkspaceId = useShell((state) => state.activeWorkspaceId);
  const movePane = useShell((state) => state.movePane);
  const terminalOpen = useShell((state) => state.terminalOpen);
  const tabs = useWorkspaceTabs();
  const [paneDrag, setPaneDrag] = useState<PaneDrop | null>(null);
  const [detaching, setDetaching] = useState<string | null>(null);
  const tabDrop = useTabDrop();
  // 切走的标签页面板不卸载（见 `WorkspaceSurface`），但也不无限留着：每个会话面都是
  // 一棵消息树 + 一个 CodeMirror 实例。按最近使用保留几个 —— 来回切的两三个标签页
  // 永远在，更早的再切回去时像以前一样重新挂载。
  // 关键：DOM 渲染顺序按 id 排序保持稳定，不能把 activeWorkspaceId 顶到数组第一位——
  // 否则每次切标签 React 都会对兄弟节点调用 `insertBefore()`，WKWebView/Chromium
  // 移动滚动容器时会把 `scrollTop` 重置为 0 并触发整树重绘与闪烁。
  const recentIds = useShell((state) => state.recentWorkspaces);
  const mountedIds = useMemo(() => {
    const kept = [activeWorkspaceId, ...recentIds.filter((id) => id !== activeWorkspaceId)].slice(0, KEEP_ALIVE_SURFACES);
    return kept.sort();
  }, [activeWorkspaceId, recentIds]);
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
  const startPaneDrag = useCallback((fromId: string) => (event: ReactPointerEvent<HTMLElement>) => {
    if (event.button !== 0 || event.isPrimary === false) return;
    const shellSnapshot = useShell.getState();
    const owner = shellSnapshot.activeWorkspaceId;
    const canDetachToTab =
      !isWorkbenchPanelId(fromId) &&
      Boolean(shellSnapshot.workspaces.find((item) => item.id === owner)?.panes[fromId]);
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
      if (ev.pointerId !== pointerId) return;
      if (!active) {
        if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < 5) return;
        active = true;
        setGrabbing(true);
      }
      lastX = ev.clientX;
      lastY = ev.clientY;
      const element = document.elementFromPoint(lastX, lastY);
      if (canDetachToTab && element?.closest("[data-title-tab-strip]")) {
        setDetaching(fromId);
        setPaneDrag(null);
        // monocode 的精细插入：面板拖到某个工作区标签页上时，提示会插到它的前/后。
        const titleTab = titleTabDropFromPoint(lastX, lastY);
        setTitleTabDrop(titleTab ? { fromId, ...titleTab } : null);
        return;
      }
      setTitleTabDrop(null);
      setDetaching(null);
      const over = paneDropFromPoint(lastX, lastY, fromId);
      setPaneDrag(previous => {
        if (!over || over.id === fromId) return null;
        if (previous?.fromId === fromId && previous.overId === over.id && previous.edge === over.edge) return previous;
        return { fromId, overId: over.id, edge: over.edge };
      });
    };
    const finish = (commit: boolean) => {
      window.removeEventListener("blur", blur);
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
      if (!commit || !active || useShell.getState().activeWorkspaceId !== owner) return;
      // Orbit 的 `onDetachPane`: a pane dropped on the title strip becomes a
      // workspace tab of its own; 指在某个标签页上时插到它的前/后。
      const element = document.elementFromPoint(lastX, lastY);
      if (canDetachToTab && element?.closest("[data-title-tab-strip]")) {
        const titleTab = titleTabDropFromPoint(lastX, lastY);
        const workspace = titleTab
          ? useShell.getState().detachPaneToWorkspace(fromId, titleTab.targetTabId, titleTab.position)
          : useShell.getState().detachPaneToWorkspace(fromId);
        if (workspace) void tabs.show(workspace.id);
        return;
      }
      const over = paneDropFromPoint(lastX, lastY, fromId);
      if (over && over.id !== fromId) movePane(fromId, over.id, over.edge);
    };
    const up = (ev: PointerEvent) => { if (ev.pointerId === pointerId) { move(ev); finish(true); } };
    const cancel = (ev: PointerEvent) => { if (ev.pointerId === pointerId) finish(false); };
    const blur = () => finish(false);
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key !== "Escape") return;
      ev.preventDefault();
      finish(false);
    };
    window.addEventListener("blur", blur);
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", cancel);
    window.addEventListener("keydown", onKey);
  }, [movePane, tabs]);
  // 落点变化时 `paneDrag` 换的是整个 WorkArea 的 state：能不跟着跑的内容都不该跑。
  // 同一个面板每次拿到同一个 handler，memo 过的船坞/检视栏/会话面才真的能跳过。
  const paneDragStart = useMemo(() => stableHandlerFor(startPaneDrag), [startPaneDrag]);

  // Switching connections catches the newly visible stream up at once.
  useEffect(() => {
    flushForegroundEvents();
  }, [connectionId]);

  // Keep the desktop pane grid mounted while a full-page route covers the workspace.
  const fullPage = fullPagePanels[panel];
  return (
    <>
        {/* `relative` 是更新就绪浮条（`UpdateReadyBanner`）的定位参照：它悬在工作区顶部居中。
            class 只能追加（tests/regression-guards.test.ts 守着开头）。 */}
      <section className={fullPage ? "hidden" : "flex min-h-0 min-w-0 flex-1 flex-col bg-surface-sunken relative"}>
        {/* 红绿灯归属：展开栏开着→展开栏头部让位；侧栏真的画出来→侧栏头部让位；
            侧栏没画（关掉了、或首页/没有项目）→ 标题栏自己让位，不能被 tab 盖住。 */}
        <TitleBar
          railsHidden={!projectRailOpen}
        />
        {/* 后台下载好的更新只等一次重启：浮条常驻在这里（有更新就绪才显示），
            同时接管侧栏和通知发来的重启请求。 */}
        <UpdateReadyBanner />
        <MetricsSync />
        {/* 外框浅灰 + 内嵌圆角纸面画布：主舞台从 chrome 中安静托起，焦点自然落到对话与代码。 */}
        <div
          className={`orbit-inset-canvas relative flex min-h-0 min-w-0 flex-1 overflow-hidden rounded-panel border border-line bg-surface-canvas mb-2 mr-2 ${
            projectRailOpen ? "" : "ml-2"
          }`}
        >
        {/* 统一工作台画布：主会话/编辑器网格与文件树检视栏、终端、浏览器、产物预览
            共享同一套扁平绝对定位层与 `<PaneSash>` / 拖拽停靠系统，收起和切页均原位保活。 */}
        <WorkbenchLayout
          visible={!fullPage}
          paneDrag={paneDrag}
          onPaneDragStart={paneDragStart}
          renderStage={({ workbenchSplit }) => (
            <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
              {/* 面板网格同样是「收起不卸载」：切到命令/笔记这类侧面板时它只是 `hidden`，
                  里面的浏览器页、编辑器、会话（以及它们的滚动与草稿）都还在。 */}
              <div className={panel === "chat" ? "relative min-h-0 min-w-0 flex-1" : "hidden"}>
                {/* 每个最近用过的标签页各有一层（`WorkspaceSurface`）：激活的可见，其余
                    `visibility: hidden` 留着状态 —— 切标签不再重挂会话面，后台会话也不跟帧。 */}
                {mountedIds.map((id) => (
                  <WorkspaceSurface
                    key={id}
                    id={id}
                    active={id === activeWorkspaceId}
                    visible={id === activeWorkspaceId && panel === "chat"}
                    workbenchSplit={workbenchSplit}
                    entering={id === activeWorkspaceId ? entering : EMPTY_ENTERING}
                    paneDrag={id === activeWorkspaceId ? paneDrag : null}
                    tabDrop={id === activeWorkspaceId ? tabDrop : null}
                    detaching={id === activeWorkspaceId ? detaching : null}
                    onClearEntering={clearEntering}
                    onPaneDragStart={paneDragStart}
                  />
                ))}
              </div>
              {!fullPage && panel !== "chat" && panel !== "voice" && <Panel panel={panel} />}
              {/*
                语音页首次打开后常驻：它里面是 three.js 的 WebGL 画布，每次挂载都要重建 context、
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
                {(voiceVisible || voiceVisited) && (
                  <Suspense fallback={<div className="min-h-0 flex-1" />}>
                    <VoicePage visible={voiceVisible} />
                  </Suspense>
                )}
              </div>
            </div>
          )}
          renderInspector={({ showGrip, onPaneDragStart }) => (
            <InspectorPanel
              embedded
              online={online}
              showGrip={showGrip}
              onPaneDragStart={onPaneDragStart}
            />
          )}
          renderTerminal={({ showGrip, onPaneDragStart }) => (
            <TerminalDock
              embedded
              cwd={cwd}
              open={!fullPage && terminalOpen}
              showGrip={showGrip}
              onPaneDragStart={onPaneDragStart}
            />
          )}
          renderArtifact={({ showGrip, onPaneDragStart }) => (
            <ArtifactPanel
              showGrip={showGrip}
              onPaneDragStart={onPaneDragStart}
            />
          )}
          renderBrowser={({ showGrip, onPaneDragStart, gutter }) => (
            <BrowserDock
              embedded
              showGrip={showGrip}
              onPaneDragStart={onPaneDragStart}
              gutter={gutter}
            />
          )}
        />
        </div>
      </section>
      {fullPage ? (
        <div className="orbit-fullpage-sheet flex min-h-0 min-w-0 flex-1 flex-col bg-surface-canvas border-l border-line">
          <Suspense fallback={<div className="min-h-0 flex-1" />}>
            {fullPage.view}
          </Suspense>
        </div>
      ) : null}
    </>
  );
}

const openSearch = () => useWorkspace.getState().set({ panel: "search" });

export default function App() {
  // 壳层的连接/scope 同步只挂一次：所有组件共享同一个会话控制器。
  useWorkspaceTabsEffects();
  const projectRailOpen = useShell((state) => state.projectRailOpen);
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
  // 桌面端：壳层就绪后把启动画面换成真界面（主窗口此前一直在 splash 底下启动）。
  useBootReveal(bootstrap.discoverySettled);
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
  useEffect(installQuickComposerShortcut, []);
  // 独立桌面操控模块：原生透明 NSPanel Orbit Logo + 独立视觉操控循环，不走 Pi 会话。
  useEffect(installDesktopCompanion, []);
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
    <div className="workspace-background relative z-10 flex h-full flex-col bg-surface-sunken text-ink-1">
      {/* Browser tabs are pane tabs, so they need no wrapper of their own. */}
      <div className="flex min-h-0 min-w-0 flex-1">
        {projectRailOpen ? (
          <ProjectRail visible onSearch={openSearch} />
        ) : collapsedRailMode === "compact" ? (
          <CompactRail />
        ) : null}
        <WorkArea />
        {/* 画中画：浮在窗口上的那一页。它是同一个原生视图换了个矩形，所以画在
            页面之上（系统子视图永远在上面），而工具条在页面上面那条空地里。 */}
        <BrowserPip />
        <QuickOpen />
      </div>
      <ScreenOverlay />
      {/* Windows 没有系统标题栏，窗口按钮浮在右上角；其他平台渲染为空。 */}
      <WindowControls />
      <PerfHud />
    </div>
    </>
  );
}
