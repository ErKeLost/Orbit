import { useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { useShallow } from "zustand/react/shallow";
import { layoutLeaves, layoutSashes, leaf, notifyLayoutChange, pruneLeaves, setSplitRatioVisible, type LayoutNode, type LayoutRect } from "./paneLayout";
import { PaneDropHint, PaneSash } from "./PaneChrome";
import type { PaneDrop } from "./paneDrop";
import {
  isWorkbenchLeafId,
  STAGE_PANE_ID,
  useShell,
  visibleWorkbenchLeafIds,
  WORKBENCH_PANELS,
  type WorkbenchPanelId,
} from "./shellStore";

export type BrowserSashGutter = {
  left: boolean;
  right: boolean;
  bottom: boolean;
};

type PanelSlotRenderProps = {
  showGrip: boolean;
  onPaneDragStart: (event: ReactPointerEvent<HTMLElement>) => void;
};

const FULL_RECT: LayoutRect = { x: 0, y: 0, w: 1, h: 1 };

function rectStyle(rect: LayoutRect) {
  return {
    left: `${rect.x * 100}%`,
    top: `${rect.y * 100}%`,
    width: `${rect.w * 100}%`,
    height: `${rect.h * 100}%`,
  };
}

/** 八种组合各留一个对象：同样的边贴合同一个引用，memo 过的 `BrowserDock` 不白重渲。 */
const GUTTERS: BrowserSashGutter[] = [];

function browserGutterFor(rect: LayoutRect | undefined): BrowserSashGutter {
  // 收起的面板没有矩形：也走同一张表（key 0），别每次 new 一个。
  const key = rect ? (rect.x > 0.001 ? 1 : 0) | (rect.x + rect.w < 0.999 ? 2 : 0) | (rect.y + rect.h < 0.999 ? 4 : 0) : 0;
  return (GUTTERS[key] ??= {
    left: (key & 1) !== 0,
    right: (key & 2) !== 0,
    bottom: (key & 4) !== 0,
  });
}

const ORDERED_PANELS: WorkbenchPanelId[] = [
  WORKBENCH_PANELS.inspector.id,
  WORKBENCH_PANELS.terminal.id,
  WORKBENCH_PANELS.artifact.id,
  WORKBENCH_PANELS.browser.id,
];

/**
 * 统一的工作台画布：所有面板（主会话/编辑器舞台、文件树/历史检视栏、终端、浏览器、产物预览）
 * 作为扁平绝对定位层挂在同一个容器下，由同一棵 `workbenchLayout` 分割树决定矩形与 `<PaneSash>`。
 *
 * 拖拽任意面板换位、收起或展开时，DOM 节点不会换父级或卸载：终端 PTY、浏览器原生子视图、
 * 文件树滚动与展开状态全部原位保活。
 */
export function WorkbenchLayout({
  visible,
  paneDrag,
  onPaneDragStart,
  renderStage,
  renderInspector,
  renderTerminal,
  renderArtifact,
  renderBrowser,
}: {
  visible: boolean;
  paneDrag: PaneDrop | null;
  onPaneDragStart: (fromId: string) => (event: ReactPointerEvent<HTMLElement>) => void;
  renderStage: (props: { workbenchSplit: boolean }) => ReactNode;
  renderInspector: (props: PanelSlotRenderProps) => ReactNode;
  renderTerminal: (props: PanelSlotRenderProps) => ReactNode;
  renderArtifact: (props: PanelSlotRenderProps) => ReactNode;
  renderBrowser: (props: PanelSlotRenderProps & { gutter: BrowserSashGutter }) => ReactNode;
}) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const workbenchLayout = useShell((state) => state.workbenchLayout);
  const visibilitySlice = useShell(
    useShallow((state) => ({
      inspectorOpen: state.inspectorOpen,
      terminalOpen: state.terminalOpen,
      browserOpen: state.browserOpen,
      browserTabs: state.browserTabs,
      activeWorkspaceId: state.activeWorkspaceId,
      inspectorArtifact: state.inspectorArtifact,
    })),
  );

  const visibleIds = useMemo(() => visibleWorkbenchLeafIds(visibilitySlice), [visibilitySlice]);
  const [preview, setPreview] = useState<LayoutNode | null>(null);
  if (!visible && preview) setPreview(null);
  const activeTree = (visible && preview) || workbenchLayout;

  const prunedTree = useMemo(
    () => pruneLeaves(activeTree, visibleIds) ?? leaf(STAGE_PANE_ID),
    [activeTree, visibleIds],
  );
  const leaves = useMemo(() => layoutLeaves(prunedTree), [prunedTree]);
  const sashes = useMemo(() => layoutSashes(prunedTree), [prunedTree]);
  const rectById = useMemo(() => new Map(leaves.map((entry) => [entry.id, entry.rect])), [leaves]);

  const workbenchSplit = leaves.length > 1;
  const stageRect = rectById.get(STAGE_PANE_ID) ?? FULL_RECT;
  const stageDragging = Boolean(paneDrag && !isWorkbenchLeafId(paneDrag.fromId) && isWorkbenchLeafId(paneDrag.overId));
  const stageHint = paneDrag?.overId === STAGE_PANE_ID ? paneDrag.edge : null;

  useLayoutEffect(() => {
    notifyLayoutChange();
  }, [prunedTree, visible]);

  const renderPanelContent = (panelId: WorkbenchPanelId) => {
    const slotProps: PanelSlotRenderProps = {
      showGrip: workbenchSplit,
      onPaneDragStart: onPaneDragStart(panelId),
    };
    if (panelId === WORKBENCH_PANELS.inspector.id) return renderInspector(slotProps);
    if (panelId === WORKBENCH_PANELS.terminal.id) return renderTerminal(slotProps);
    if (panelId === WORKBENCH_PANELS.artifact.id) return renderArtifact(slotProps);
    return renderBrowser({ ...slotProps, gutter: browserGutterFor(rectById.get(panelId)) });
  };

  return (
    <div ref={rootRef} data-workbench-layout="" className="relative flex min-h-0 min-w-0 flex-1">
      <div
        data-workbench-leaf={STAGE_PANE_ID}
        className={`absolute flex min-h-0 min-w-0 flex-col overflow-clip ${stageDragging ? "opacity-60" : ""}`}
        style={rectStyle(stageRect)}
      >
        {renderStage({ workbenchSplit })}
        {stageHint ? <PaneDropHint edge={stageHint} /> : null}
      </div>

      {ORDERED_PANELS.map((panelId) => {
        const panelRect = rectById.get(panelId);
        const shown = Boolean(panelRect);
        const dragging = paneDrag?.fromId === panelId;
        const hint = paneDrag?.overId === panelId ? paneDrag.edge : null;
        return (
          <div
            key={panelId}
            data-pane-id={shown ? panelId : undefined}
            data-workbench-leaf={panelId}
            hidden={!shown}
            className={
              shown
                ? `absolute flex min-h-0 min-w-0 flex-col overflow-clip ${dragging ? "opacity-60" : ""}`
                : "hidden"
            }
            style={panelRect ? rectStyle(panelRect) : undefined}
          >
            {renderPanelContent(panelId)}
            {shown && hint ? <PaneDropHint edge={hint} /> : null}
          </div>
        );
      })}

      {visible
        ? sashes.map((sash) => (
            <PaneSash
              key={`${sash.splitId}:${sash.index}`}
              sash={sash}
              containerRef={rootRef}
              onPreview={(boundary) =>
                setPreview(setSplitRatioVisible(workbenchLayout, visibleIds, sash.splitId, sash.index, boundary))
              }
              onCommit={(boundary) => {
                setPreview(null);
                useShell.getState().setWorkbenchSplitRatio(sash.splitId, sash.index, boundary);
              }}
              onCancel={() => setPreview(null)}
              onDoubleClick={() => {
                setPreview(null);
                useShell.getState().resetWorkbenchSplitRatio(sash.splitId, sash.index);
              }}
            />
          ))
        : null}
    </div>
  );
}
