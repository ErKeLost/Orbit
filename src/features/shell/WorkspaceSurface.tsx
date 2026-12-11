import { memo, Suspense, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { useWorkspace } from "../../lib/store";
import { CHAT_PANE_ID, isHomeWorkspace, useShell, type WorkspaceTab } from "./shellStore";
import { layoutLeaves, layoutSashes, leafIds, removePane, resetSplitRatioVisible, setSplitRatio, type LayoutNode, type PaneEdge } from "./paneLayout";
import { PaneDropHint, PaneSash, SessionPaneHeader } from "./PaneChrome";
import type { PaneDrop } from "./paneDrop";
import { SessionScope } from "./session-scope";
import { ChatPane } from "../chat/ChatPane";
import { TeamChatPane } from "../team/ui/TeamChatPane";
import { useWorkspaceTeamRoom } from "../team/useActiveTeamRoom";
import { ScopedLinkedWorkItemNotice } from "../inbox/ui/LinkedWorkItemUpdateNotice";
import { FileView } from "./lazySurfaces";
import { ErrorBoundary } from "../../shared/ui/ErrorBoundary";
import { useWorkspaceTabs } from "./use-workspace-tabs";

type WorkspaceSurfaceProps = {
  active: boolean;
  visible: boolean;
  workbenchSplit?: boolean;
  entering: Record<string, PaneEdge>;
  paneDrag: PaneDrop | null;
  tabDrop: { toPane: string; edge: PaneEdge | null } | null;
  detaching: string | null;
  onClearEntering: (paneId: string) => void;
  onPaneDragStart: (fromId: string) => (event: ReactPointerEvent<HTMLElement>) => void;
};

/**
 * 一个标签页的面板网格。
 *
 * 它在标签页之间**不卸载**（壳层按最近使用保留若干个，见 `WorkArea`），切走的标签页只是
 * `visibility: hidden`：会话面的滚动位置、「显示更早」展开到哪、CodeMirror 实例、分好的
 * 消息组都还在，切回来就是切走时的样子，不再付一次「长会话 markdown 解析 + 布局」的整块
 * 同步工作（ChatPane 里那个 `heavyReady` 骨架帧就是为这笔钱准备的）。
 *
 * 不在屏幕上的面不跟流式帧（`ChatPane visible={false}`），所以后台跑着的几个会话不会
 * 各自按 60fps 重渲染；切回来的那一下提交一次到最新。文件面板不保留（每个编辑器都是
 * 一个 CodeMirror 实例，十几个标签页一起活着太贵），和以前一样只在激活时挂载。
 *
 * 用 `visibility` 而不是 `display: none`：后者会把滚动位置清零、尺寸量成 0，切回来
 * ResizeObserver 再触发一轮；前者几何不变，浏览器只是不画。
 */
export const WorkspaceSurface = memo(function WorkspaceSurface({ id, ...props }: { id: string } & WorkspaceSurfaceProps) {
  const workspace = useShell((state) => state.workspaces.find((item) => item.id === id));
  if (!workspace) return null;
  return <SurfaceInner workspace={workspace} {...props} />;
});

function SurfaceInner({
  workspace,
  active,
  visible,
  workbenchSplit = false,
  entering,
  paneDrag,
  tabDrop,
  detaching,
  onClearEntering,
  onPaneDragStart,
}: { workspace: WorkspaceTab } & WorkspaceSurfaceProps) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const focusPane = useShell((state) => state.focusPane);
  const globalCwd = useWorkspace((state) => state.cwd);
  const tabs = useWorkspaceTabs();
  const { layout, panes, sessions, connectionId: workspaceConnectionId, activePane: focusedPane, cwd } = workspace;
  const teamRoom = useWorkspaceTeamRoom(workspace);
  const homeWorkspace = isHomeWorkspace(workspace);
  const [preview, setPreview] = useState<LayoutNode | null>(null);
  if (!visible && preview) setPreview(null);
  const tree = (visible && preview) || layout;

  // 关掉最后一个文件面板后，编辑器叶子会留在布局里但什么都没有（panes 已被删）。
  // 这种悬挂叶子不能占位置：先剪掉，剩下的面板才能真正合并到整块。
  const renderTree = useMemo(() => {
    let next = tree;
    for (const leaf of leafIds(tree)) {
      if (sessions[leaf] || (panes[leaf]?.files.length ?? 0) > 0) continue;
      const pruned = removePane(next, leaf);
      if (!pruned) return next;
      next = pruned;
    }
    return next;
  }, [tree, sessions, panes]);
  const leaves = useMemo(() => layoutLeaves(renderTree), [renderTree]);
  const sashes = useMemo(() => layoutSashes(renderTree), [renderTree]);
  const split = leaves.length > 1;
  const showChrome = split || workbenchSplit;
  // 没有任何会话面板、也没有带文件的文件面板时，回落到首页/新会话面，
  // 而不是留一块黑。
  const hasSessionPanes = Object.keys(sessions).length > 0;
  const hasFileContent = Object.values(panes).some((pane) => pane.files.length > 0);
  const emptyWorkspace = leaves.length === 0 || (!hasSessionPanes && !hasFileContent);

  // 切走时把焦点从这一个面上拿掉：面还挂着，里面正在编辑的 composer 不然会继续收键盘。
  useEffect(() => {
    if (visible) return;
    const focused = document.activeElement;
    if (rootRef.current && focused instanceof HTMLElement && rootRef.current.contains(focused)) focused.blur();
  }, [visible]);

  return (
    <div
      ref={rootRef}
      data-workspace-surface={workspace.id}
      aria-hidden={!active}
      className={`absolute inset-0 flex min-h-0 min-w-0 flex-col ${active ? "" : "invisible pointer-events-none"}`}
    >
      {emptyWorkspace ? (
        <div
          data-pane-id={CHAT_PANE_ID}
          data-stage-pane={CHAT_PANE_ID}
          className="absolute inset-0 flex min-h-0 min-w-0 flex-col"
        >
          <ErrorBoundary label="会话面">
            <SessionScope connectionId={workspaceConnectionId}>
              <div className="chat-pane-background relative isolate flex h-full min-h-0 min-w-0 flex-1 flex-col">
                {showChrome ? (
                  <SessionPaneHeader
                    showGrip
                    focused
                    onPaneDragStart={active ? onPaneDragStart(CHAT_PANE_ID) : undefined}
                  />
                ) : null}
                {teamRoom ? (
                  <TeamChatPane roomId={teamRoom.id} visible={visible} />
                ) : (
                  <>
                    <ChatPane visible={visible} onSubmitted={homeWorkspace ? tabs.promoteHome : undefined} paneId={CHAT_PANE_ID} />
                    <ScopedLinkedWorkItemNotice visible={visible} />
                  </>
                )}
              </div>
            </SessionScope>
          </ErrorBoundary>
        </div>
      ) : (
        <>
          {leaves.map((entry) => {
            const dragging = paneDrag?.fromId === entry.id;
            const hint = paneDrag?.overId === entry.id ? paneDrag.edge : null;
            const drop = tabDrop?.toPane === entry.id ? tabDrop : null;
            const session = sessions[entry.id];
            return (
              <div
                key={entry.id}
                data-pane-id={entry.id}
                data-stage-pane={entry.id}
                onMouseDown={() => focusPane(entry.id)}
                data-pane-enter={entering[entry.id]}
                onAnimationEnd={(event) => {
                  if (event.animationName !== "pane-enter") return;
                  onClearEntering(entry.id);
                }}
                className={`absolute flex min-h-0 min-w-0 flex-col overflow-clip ${dragging ? "opacity-60" : ""} ${detaching === entry.id ? "ring-2 ring-inset ring-accent/60" : ""}`}
                style={{
                  left: `${entry.rect.x * 100}%`,
                  top: `${entry.rect.y * 100}%`,
                  width: `${entry.rect.w * 100}%`,
                  height: `${entry.rect.h * 100}%`,
                }}
              >
                {session ? (
                  // Every session pane is scoped to its own pi connection, so any
                  // number of them can stream at once (Orbit's session panes).
                  <ErrorBoundary label="会话面">
                    <SessionScope connectionId={entry.id === CHAT_PANE_ID ? workspaceConnectionId : session.connectionId || workspaceConnectionId}>
                      <div className="chat-pane-background relative isolate flex h-full min-h-0 min-w-0 flex-1 flex-col">
                        {showChrome ? (
                          <SessionPaneHeader
                            showGrip
                            focused={!split || focusedPane === entry.id}
                            onClosePane={split ? () => void tabs.closeSessionPane(entry.id) : undefined}
                            onPaneDragStart={active ? onPaneDragStart(entry.id) : undefined}
                          />
                        ) : null}
                        {teamRoom && entry.id === CHAT_PANE_ID ? (
                          <TeamChatPane roomId={teamRoom.id} visible={visible} />
                        ) : (
                          <>
                            <ChatPane
                              key={session.connectionId || workspaceConnectionId || cwd}
                              visible={visible}
                              onSubmitted={homeWorkspace ? tabs.promoteHome : undefined}
                              paneId={entry.id}
                            />
                            {/* "The item this conversation is about moved" — only on the pane being read. */}
                            <ScopedLinkedWorkItemNotice visible={visible && (!split || focusedPane === entry.id)} />
                          </>
                        )}
                      </div>
                    </SessionScope>
                  </ErrorBoundary>
                ) : panes[entry.id] ? (
                  // File editors are not kept alive across tabs (one CodeMirror each): they mount on activation as before.
                  active ? (
                    <Suspense fallback={<div className="min-h-0 flex-1" />}>
                      <FileView
                        paneId={entry.id}
                        cwd={cwd || globalCwd}
                        showGrip={showChrome}
                        onPaneDragStart={onPaneDragStart(entry.id)}
                      />
                    </Suspense>
                  ) : null
                ) : null}
                {hint ? <PaneDropHint edge={hint} /> : null}
                {drop?.edge ? <PaneDropHint edge={drop.edge} /> : null}
                {drop && !drop.edge ? (
                  <div className="pointer-events-none absolute inset-x-0 top-0 z-20 h-9 ring-2 ring-inset ring-accent/60" />
                ) : null}
              </div>
            );
          })}
          {active
            ? sashes.map((sash) => (
                <PaneSash
                  key={`${sash.splitId}:${sash.index}`}
                  sash={sash}
                  containerRef={rootRef}
                  onPreview={(boundary) => setPreview(setSplitRatio(layout, sash.splitId, sash.index, boundary))}
                  onCommit={(boundary) => {
                    setPreview(null);
                    const shell = useShell.getState();
                    if (shell.activeWorkspaceId === workspace.id) shell.setSplitRatio(sash.splitId, sash.index, boundary);
                  }}
                  onCancel={() => setPreview(null)}
                  onDoubleClick={() => {
                    const shell = useShell.getState();
                    if (shell.activeWorkspaceId !== workspace.id) return;
                    const visible = new Set(leaves.map((item) => item.id));
                    const next = resetSplitRatioVisible(layout, visible, sash.splitId, sash.index);
                    const target = layoutSashes(next).find((item) => item.splitId === sash.splitId && item.index === sash.index);
                    if (!target) return;
                    const boundary = target.sizes.slice(0, target.index + 1).reduce((sum, n) => sum + n, 0);
                    shell.setSplitRatio(sash.splitId, sash.index, boundary);
                  }}
                />
              ))
            : null}
        </>
      )}
    </div>
  );
}
