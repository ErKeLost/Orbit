import { Suspense, useEffect, useLayoutEffect, useState } from "react";
import { createPortal } from "react-dom";
import { useWorkspace } from "../../../lib/store";
import { changeSession, report } from "../../../lib/rpc";
import { LAYER } from "../../../shared/lib/layers";
import { DIALOG_POPOVER_OFFSET, PopoverLayerOffset } from "../../../shared/ui/PopoverLayer";
import { Plus, Settings, SlidersHorizontal, X, MessageMultiple, PanelLeft, AppWindow, ChevronLeft, Voice } from "../../../shared/ui/icons";
import { Inbox as InboxIcon } from "../../../shared/ui/icons";
import { ChatPane } from "../../chat/ChatPane";
import { ScopedLinkedWorkItemNotice } from "../../inbox/ui/LinkedWorkItemUpdateNotice";
import { FileView, VoicePage } from "../lazySurfaces";
import { SettingsNav } from "../../settings/SettingsNav";
import { fullPagePanels, Panel } from "../../../components/Panels";
import { MobileProjectList } from "./MobileProjectList";
import { useInboxUnseenCount } from "../../inbox/model/inboxSeen";
import { SessionSidebar } from "../sessions/SessionSidebar";
import { TitleIconButton } from "../chrome";
import { useActiveWorkspace, useShell } from "../shellStore";
import { compactTitle } from "../../../lib/session-visual";
import { observeKeyboardInset } from "../../../lib/keyboard-inset";
import { observeSystemBarInsets } from "../../../lib/system-insets";
import { installBackGesture, registerBackHandler } from "../../../lib/back-gesture";
import { installVoiceWake, onVoiceWake, openVoiceFromWake } from "../../../lib/voice-wake";
import { useProjectSession } from "../../../hooks/use-project-sessions";

/**
 * Android / narrow layout. The same Orbit surfaces, stacked: a 44px title
 * bar with the drawer toggle, the chat full-bleed, and the two rails sliding
 * in from the left as one drawer (projects on top, sessions below).
 */
export function MobileShell({ onSearch }: { onSearch: () => void }) {
  const panel = useWorkspace((state) => state.panel);
  const cwd = useWorkspace((state) => state.cwd);
  const online = useWorkspace((state) => state.connection === "online");
  const screenPip = useWorkspace((state) => state.screenPip);
  const sessionFile = useWorkspace((state) => state.state?.sessionFile);
  const [drawer, setDrawer] = useState(false);
  const [drawerTab, setDrawerTab] = useState<"sessions" | "projects">("sessions");
  // A phone has no room for the desktop's pane grid, so a file takes the whole
  // surface and the conversation waits behind it.
  const [chatSurface, setChatSurface] = useState(() => panel !== "chat" || useShell.getState().fileOpenSeq === 0);
  const paneId = useActiveWorkspace((workspace) => workspace.activePane);
  const pane = useActiveWorkspace((workspace) => workspace.panes[workspace.activePane]);
  const openFile = pane ? pane.files.find((file) => file.path === pane.activeFile) ?? pane.files[0] ?? null : null;
  const fullPage = fullPagePanels[panel];
  const showFile = panel === "chat" && openFile != null && !chatSurface;
  const showChat = panel === "chat" && !showFile;
  const voiceVisible = panel === "voice";
  const [chatVisited, setChatVisited] = useState(showChat);
  const [fileVisited, setFileVisited] = useState(showFile);
  if (showChat && !chatVisited) setChatVisited(true);
  if (showFile && !fileVisited) setFileVisited(true);
  const [voiceMounted, setVoiceMounted] = useState(voiceVisible);
  useEffect(() => { if (voiceVisible) setVoiceMounted(true); }, [voiceVisible]);
  const session = useProjectSession(cwd, sessionFile);
  const title =
    fullPage?.title ?? (voiceVisible ? "语音" : compactTitle(session?.name || session?.firstMessage, "新会话", 28));
  const inboxUnseen = useInboxUnseenCount();

  // A file opened anywhere — the tree, search, a diff — becomes what the phone
  // is looking at. `fileOpenSeq` rather than the open files themselves: asking
  // for a file that is already open behind the chat must bring it forward again.
  useLayoutEffect(() => useShell.subscribe((next, previous) => {
    if (next.fileOpenSeq === previous.fileOpenSeq) return;
    useWorkspace.getState().set({ panel: "chat" });
    setChatSurface(false);
    setDrawer(false);
  }), []);

  // Picking anything in the drawer closes it, like a native nav drawer.
  useEffect(() => setDrawer(false), [sessionFile, cwd, panel]);
  // The keyboard covers the composer on Android unless something shrinks the
  // shell; `MainActivity` pads the WebView, and this publishes the same number
  // for the shells that resize the visual viewport instead. See
  // `src/lib/keyboard-inset.ts` for why the two never overlap.
  useEffect(() => observeKeyboardInset(), []);
  // The status bar is not `env(safe-area-inset-top)` on Android; the native
  // side publishes the real one, and `--safe-top` takes whichever is larger.
  useEffect(() => observeSystemBarInsets(), []);
  // Back belongs to whatever is on top of this shell. `MainActivity` leaves the
  // app only when nothing claims the press; each overlay claims it while it is
  // open, newest first. See `src/lib/back-gesture.ts`.
  useEffect(() => installBackGesture(), []);
  useEffect(() => {
    if (!drawer) return;
    return registerBackHandler(() => {
      setDrawer(false);
      return true;
    });
  }, [drawer]);
  useEffect(() => {
    if (!showFile) return;
    return registerBackHandler(() => {
      setChatSurface(true);
      return true;
    });
  }, [showFile]);
  // Two volume-down presses open this page and start the call. Leaving still
  // hangs up: the microphone is on this phone.
  useEffect(() => {
    installVoiceWake();
    return onVoiceWake(() => {
      setChatSurface(true);
      openVoiceFromWake();
      void import("../../voice/model/call").then((module) => {
        if (useWorkspace.getState().panel === "voice" && module.voiceCall.getSnapshot().state === "off") void module.voiceCall.start();
      });
    });
  }, []);
  useEffect(() => {
    if (!screenPip) return;
    return registerBackHandler(() => {
      useWorkspace.getState().set({ screenPip: false });
      return true;
    });
  }, [screenPip]);

  return (
    <div className="mobile-shell flex h-full min-h-0 flex-col bg-background-base text-ink-1">
      <header className="flex h-11 shrink-0 select-none items-center gap-1 border-b border-stroke px-2">
        {showFile ? (
          <TitleIconButton label="返回会话" onClick={() => setChatSurface(true)}>
            <ChevronLeft className="size-4" strokeWidth={1.75} />
          </TitleIconButton>
        ) : (
          <TitleIconButton label="打开导航" onClick={() => setDrawer(true)}>
            <PanelLeft className="size-4" strokeWidth={1.75} />
          </TitleIconButton>
        )}
        <span className="flex min-w-0 flex-1 items-center text-base font-medium">
          <span className="min-w-0 truncate">{showFile ? openFile.name : title}</span>
        </span>
        {showFile ? (
          <TitleIconButton label="打开导航" onClick={() => setDrawer(true)}>
            <PanelLeft className="size-4" strokeWidth={1.75} />
          </TitleIconButton>
        ) : null}
        <TitleIconButton
          label="收件箱"
          active={panel === "inbox"}
          onClick={() => {
            setChatSurface(true);
            useWorkspace.getState().set({ panel: panel === "inbox" ? "chat" : "inbox" });
          }}
        >
          <span className="relative grid place-items-center">
            <InboxIcon className="size-4" strokeWidth={1.75} />
            {inboxUnseen > 0 ? <span aria-hidden className="absolute -right-1 -top-0.5 size-1.5 rounded-full bg-accent" /> : null}
          </span>
        </TitleIconButton>
        <TitleIconButton
          label={panel === "voice" ? "关闭语音" : "语音"}
          active={panel === "voice"}
          onClick={() => {
            setChatSurface(true);
            useWorkspace.getState().set({ panel: panel === "voice" ? "chat" : "voice" });
          }}
        >
          <Voice className="size-4" strokeWidth={1.75} />
        </TitleIconButton>
        <TitleIconButton
          label={screenPip ? "关闭屏幕" : "打开屏幕"}
          active={screenPip}
          disabled={!online}
          onClick={() => useWorkspace.getState().set({ screenPip: !screenPip })}
        >
          <AppWindow className="size-4" strokeWidth={1.75} />
        </TitleIconButton>
        <TitleIconButton label="新会话" disabled={!online} onClick={() => { setChatSurface(true); useWorkspace.getState().set({ panel: "chat" }); void changeSession({ type: "new_session" }).catch(report); }}>
          <Plus className="size-4" strokeWidth={1.75} />
        </TitleIconButton>
      </header>

      <main className="relative flex min-h-0 flex-1 flex-col">
        {(voiceMounted || voiceVisible) && (
          <div className={voiceVisible ? "flex min-h-0 flex-1 flex-col" : "pointer-events-none absolute inset-0 flex flex-col opacity-0"} aria-hidden={!voiceVisible} inert={!voiceVisible}>
            <Suspense fallback={<div className="min-h-0 flex-1" />}>
              <VoicePage visible={voiceVisible} />
            </Suspense>
          </div>
        )}
        {chatVisited && (
          <div className={showChat ? "mobile-composer-dock relative flex min-h-0 flex-1 flex-col" : "hidden"} inert={!showChat}>
            <Suspense fallback={<div className="min-h-0 flex-1" />}>
              <ChatPane withTerminal visible={showChat} />
              <ScopedLinkedWorkItemNotice visible={showChat} />
            </Suspense>
          </div>
        )}
        {fileVisited && openFile && (
          <div className={showFile ? "flex min-h-0 flex-1 flex-col" : "hidden"} inert={!showFile}>
            <Suspense fallback={<div className="min-h-0 flex-1" />}>
              <FileView paneId={paneId} cwd={cwd} showGrip={false} />
            </Suspense>
          </div>
        )}
        <Suspense fallback={<div className="min-h-0 flex-1" />}>
          {fullPage?.view}
          {!fullPage && panel !== "chat" && panel !== "voice" && <Panel panel={panel} />}
        </Suspense>
      </main>

      {drawer
        ? createPortal(
            // The drawer is a dialog-layer surface: a menu opened from a row in
            // here has to paint above it, not inside the page behind it.
            <PopoverLayerOffset.Provider value={DIALOG_POPOVER_OFFSET}>
              <div className="fixed inset-0" style={{ zIndex: LAYER.dialog }}>
                <div className="mobile-scrim absolute inset-0 bg-black/45" data-open="true" onClick={() => setDrawer(false)} />
                <aside className="mobile-drawer sidebar-glass absolute inset-y-0 left-0 flex flex-col border-r border-stroke shadow-2xl" data-open="true">
                  <div className="flex h-11 shrink-0 items-center gap-1 border-b border-stroke px-2">
                    <div role="tablist" className="flex min-w-0 flex-1 items-center gap-px">
                      {(["sessions", "projects"] as const).map((tab) => (
                        <button
                          key={tab}
                          type="button"
                          role="tab"
                          aria-selected={drawerTab === tab}
                          onClick={() => setDrawerTab(tab)}
                          className={`flex h-7 min-w-0 flex-1 items-center justify-center gap-1.5 rounded-md text-xs ${drawerTab === tab ? "bg-selection text-ink-1" : "text-ink-3"}`}
                        >
                          {tab === "sessions" ? <MessageMultiple className="size-3.5" strokeWidth={1.75} /> : <SlidersHorizontal className="size-3.5" strokeWidth={1.75} />}
                          {tab === "sessions" ? "会话" : "项目"}
                        </button>
                      ))}
                    </div>
                    <TitleIconButton label="关闭导航" onClick={() => setDrawer(false)}>
                      <X className="size-4" strokeWidth={1.75} />
                    </TitleIconButton>
                  </div>
                  <div className="flex min-h-0 flex-1 flex-col [&>aside]:!w-full [&>aside]:border-r-0 [&>nav]:!w-full [&>nav]:border-r-0">
                    {panel === "settings" ? (
                      <div className="flex min-h-0 flex-1 flex-col"><SettingsNav /></div>
                    ) : drawerTab === "sessions" ? (
                      <SessionSidebar visible railVisible onSearch={onSearch} />
                    ) : (
                      // 「项目」页就是项目：一行一个，点一下切过去。抽屉里不需要
                      // 第二份会话列表。
                      <MobileProjectList onNavigate={() => setDrawer(false)} />
                    )}
                  </div>
                  {panel !== "settings" ? (
                    <div className="flex shrink-0 border-t border-stroke p-2">
                      <button
                        type="button"
                        onClick={() => useWorkspace.getState().set({ panel: "settings", settingsPage: "general" })}
                        className="flex h-9 w-full items-center gap-2 rounded-md px-2 text-left text-ink-2 hover:bg-fill-strong hover:text-ink-1"
                      >
                        <Settings className="size-4 opacity-70" strokeWidth={1.75} />
                        <span className="text-sm font-medium">Settings</span>
                      </button>
                    </div>
                  ) : null}
                </aside>
              </div>
            </PopoverLayerOffset.Provider>,
            document.body,
          )
        : null}
    </div>
  );
}
