import { memo, lazy, Suspense, useCallback, useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";
import { invoke } from "../../lib/native";
import { useLockOverscroll } from "../../shared/hooks/useLockOverscroll";
import { MenuItem, PointMenu } from "../../shared/ui/controls";
import {
  copyText,
  isDesktopTauri,
  openContextMenu,
  REVEAL_IN_FILE_MANAGER,
  revealInFileManager,
  type ContextMenuEntry,
} from "../../shared/ui/contextMenu";
import {
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Copy,
  Folder,
  FolderOpen,
  GripVertical,
  PanelBottom,
  PanelLeft,
  PanelRight,
  PanelTop,
  Plus,
  Terminal,
  X,
} from "../../shared/ui/icons";
import { useShell, type DockPosition } from "../shell/shellStore";
import { useRootScope } from "../../lib/active-root";
import { normalizeProjectPath } from "../../lib/projects";
import { owningProject, useWorktreeProjects } from "../../lib/worktree-projects";
import { currentShortcut, shortcutLabel } from "../../lib/keybindings";
import { workspaceRootName } from "../../lib/workspace-roots";

/** Orbit's dock sizes (`projects/model/projectTerminal.ts`). */
const DOCK_SIZE_DEFAULT: Record<DockPosition, number> = { top: 220, bottom: 220, left: 360, right: 360 };
const VERTICAL_MIN = 88;
const HORIZONTAL_MIN = 180;

const DOCK_SIDE_ITEMS: { id: DockPosition; label: string }[] = [
  { id: "bottom", label: "停靠到底部" },
  { id: "top", label: "停靠到顶部" },
  { id: "left", label: "停靠到左侧" },
  { id: "right", label: "停靠到右侧" },
];

function isVerticalDock(side: DockPosition) {
  return side === "top" || side === "bottom";
}

function clampDockSize(side: DockPosition, value: number) {
  const vertical = isVerticalDock(side);
  const min = vertical ? VERTICAL_MIN : HORIZONTAL_MIN;
  const span = vertical ? window.innerHeight : window.innerWidth;
  const max = Math.max(min, Math.floor(span * 0.7));
  if (!Number.isFinite(value)) return DOCK_SIZE_DEFAULT[side];
  return Math.min(max, Math.max(min, Math.round(value)));
}

/** A resize in progress: where the pointer started and the size it has reached. */
type DockDrag = { origin: number; size: number; reached: number };

/** Where the drag handle sits: on the edge that faces the rest of the shell. */
function dockSashClass(side: DockPosition) {
  if (side === "top") return "absolute inset-x-0 -bottom-px z-10 h-1.5 cursor-row-resize touch-none";
  if (side === "bottom") return "absolute inset-x-0 -top-px z-10 h-1.5 cursor-row-resize touch-none";
  if (side === "left") return "absolute inset-y-0 -right-px z-10 w-1.5 cursor-col-resize touch-none";
  return "absolute inset-y-0 -left-px z-10 w-1.5 cursor-col-resize touch-none";
}

function dockBorderClass(side: DockPosition) {
  if (side === "top") return "border-b";
  if (side === "bottom") return "border-t";
  if (side === "left") return "border-r";
  return "border-l";
}

/** A dock on the right or bottom grows as the pointer moves *towards* the content. */
function dockSizeFromDrag(side: DockPosition, startSize: number, startPoint: number, point: number) {
  const delta = point - startPoint;
  const signed = side === "bottom" || side === "right" ? -delta : delta;
  return clampDockSize(side, startSize + signed);
}
const TerminalView = lazy(() => import("./TerminalView").then((module) => ({ default: module.TerminalView })));
import { piStatusLabel, type PiProgramStatus } from "./pi-program-status";
import { loadPiResume } from "./pi-program-resume";


function sideIcon(side: DockPosition) {
  if (side === "top") return PanelTop;
  if (side === "left") return PanelLeft;
  if (side === "right") return PanelRight;
  return PanelBottom;
}

function hideIcon(side: DockPosition) {
  if (side === "top") return ChevronUp;
  if (side === "left") return ChevronLeft;
  if (side === "right") return ChevronRight;
  return ChevronDown;
}

type Tab = { id: string; label: string; cwd: string; pi?: { resumeArgs?: string[] } };

/**
 * Orbit's `ProjectTerminalDock`: a resizable pane on any side of the chat,
 * a tab strip whose trailing controls are new-terminal / move / hide, and every
 * terminal kept mounted (only the active one visible).
 */
/**
 * 终端船坞挂在会话面上，而会话面在流式期间每帧重渲一次。它自己的状态（标签、
 * 尺寸、菜单）和 shell store 的订阅足以驱动它重渲，父组件的帧不该带着它一起跑。
 */
export const TerminalDock = memo(function TerminalDock({
  cwd,
  open,
  embedded = false,
  showGrip = false,
  onPaneDragStart,
}: {
  cwd: string;
  open: boolean;
  embedded?: boolean;
  showGrip?: boolean;
  onPaneDragStart?: (event: ReactPointerEvent<HTMLElement>) => void;
}) {
  const side = useShell((state) => state.terminalPosition);
  const dockWorkbenchPanel = useShell((state) => state.dockWorkbenchPanel);
  const setSide = useShell((state) => state.setTerminalPosition);
  const size = useShell((state) => state.terminalSize);
  const setSize = useShell((state) => state.setTerminalSize);
  const setOpen = useShell((state) => state.setTerminalOpen);
  const [tabs, setTabs] = useState<Tab[]>([]);
  const [statusById, setStatusById] = useState<Record<string, PiProgramStatus>>({});
  const [checkpoints, setCheckpoints] = useState<Record<string, string[] | undefined>>({});
  const refreshCheckpoint = useCallback((project: string) => {
    setCheckpoints(current => ({ ...current, [project]: loadPiResume(project)?.args }));
  }, []);
  const updateStatus = useCallback((id: string, status?: PiProgramStatus) => {
    setStatusById(current => {
      if (!status && !current[id]) return current;
      const next = { ...current };
      if (status) next[id] = status; else delete next[id];
      return next;
    });
  }, []);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const sideButton = useRef<HTMLDivElement>(null);
  const drag = useRef<DockDrag | null>(null);
  const lockOverscroll = useLockOverscroll<HTMLDivElement>();
  const vertical = isVerticalDock(side);
  const SideIcon = sideIcon(side);
  const HideIcon = hideIcon(side);

  /**
   * 新终端开在哪颗 root 下：跟着工作区当前选中的那颗走（composer 里点一下 root
   * 名就换）。标签条上的目录下拉框是同一个开关，选它等于把整页都切到那颗目录。
   */
  const { roots, active: targetRoot, select: selectRoot } = useRootScope(cwd);
  const worktreeOwners = useWorktreeProjects();
  const currentOwnerKey = cwd ? normalizeProjectPath(owningProject(cwd, worktreeOwners)) : "";
  const multiRoot = roots.length > 1;
  const [rootMenu, setRootMenu] = useState<{ x: number; y: number } | null>(null);
  const rootButton = useRef<HTMLDivElement>(null);
  // Pi 的断点跟着「新终端目录」走：在哪颗 root 开 Pi，就恢复那颗目录的会话。
  const checkpoint = !tabs.some(tab => tab.pi && tab.cwd === targetRoot)
    ? Object.hasOwn(checkpoints, targetRoot) ? checkpoints[targetRoot] : loadPiResume(targetRoot)?.args
    : undefined;

  const spawn = useCallback((root: string = cwd, pi?: Tab["pi"]) => {
    const tab: Tab = { id: `term-${crypto.randomUUID()}`, label: pi ? "Pi" : "Shell", cwd: root, pi };
    setTabs((current) => [...current, tab]);
    setActiveId(tab.id);
    setOpen(true);
    return tab;
  }, [cwd, setOpen]);

  const close = (id: string) => {
    updateStatus(id);
    setTabs((current) => {
      const next = current.filter((tab) => tab.id !== id);
      setActiveId((active) => (active === id ? (next.at(-1)?.id ?? null) : active));
      if (next.length === 0) setOpen(false);
      return next;
    });
  };

  // React StrictMode 会把挂载 effect 跑两遍，第二遍读到的还是更新前的 `tabs`：没有这个
  // 标记，一次「打开终端」就是两个 `pi` 标签、两个 PTY。
  const spawning = useRef(false);

  // 换项目、或者某颗 root 从工作区里被删掉时，指向那个目录的 shell 才退休。
  // 同一项目的其它 root 上的终端要活着——多 root 的意思就是它们在同时被用。
  //
  // roots 一个都没有 ≠ root 全被删了：⌘R 重载后 `terminalOpen` 从 localStorage 立刻
  // 读回 true，而 cwd 要等 discovery 回来才填上，这中间 roots 是空的。以前这里把
  // 刚开的 shell 当成孤儿杀掉，下面的 open effect 又因为 `spawning` 已经置位不再开新的，
  // 终端面板就一直白着，直到手动收起再展开。
  useEffect(() => {
    if (roots.length === 0) return;
    const alive = new Set(roots.map(normalizeProjectPath));
    const tabStillInProject = (tabCwd: string) => {
      const norm = normalizeProjectPath(tabCwd);
      if (alive.has(norm)) return true;
      // Preserve worktree and main-repo terminals belonging to the SAME owning project
      // when switching between worktree tabs instead of killing running dev servers!
      return Boolean(currentOwnerKey && normalizeProjectPath(owningProject(tabCwd, worktreeOwners)) === currentOwnerKey);
    };
    const stale = tabs.filter((tab) => !tabStillInProject(tab.cwd));
    if (stale.length === 0) return;
    for (const tab of stale) {
      updateStatus(tab.id);
      void invoke("pty_kill", { id: tab.id }).catch(() => undefined);
    }
    // 退休的是最后一个 shell（换项目）：open effect 要能替新项目再开一个。
    if (stale.length === tabs.length) spawning.current = false;
    setTabs((current) => current.filter((tab) => tabStillInProject(tab.cwd)));
  }, [roots, tabs, updateStatus, currentOwnerKey, worktreeOwners]);

  // Allow worktree removal/purge to cleanly close PTYs inside a specific checkout even
  // when the terminal dock is collapsed.
  useEffect(() => {
    const onCloseWorktree = (event: Event) => {
      const target = (event as CustomEvent<{ cwd?: string }>).detail?.cwd;
      if (!target) return;
      const prefix = normalizeProjectPath(target);
      const matches = (tabCwd: string) => {
        const norm = normalizeProjectPath(tabCwd);
        return norm === prefix || norm.startsWith(`${prefix}/`);
      };
      setTabs((current) => {
        const closing = current.filter((tab) => matches(tab.cwd));
        if (closing.length === 0) return current;
        for (const tab of closing) {
          updateStatus(tab.id);
          void invoke("pty_kill", { id: tab.id }).catch(() => undefined);
        }
        const remaining = current.filter((tab) => !matches(tab.cwd));
        setActiveId((active) => (active && closing.some((t) => t.id === active) ? (remaining.at(-1)?.id ?? null) : active));
        return remaining;
      });
    };
    window.addEventListener("orbit:close-worktree-terminals", onCloseWorktree);
    return () => window.removeEventListener("orbit:close-worktree-terminals", onCloseWorktree);
  }, [updateStatus]);

  // Opening comes from the footer button, ⌘J, or the "open" flag. This has to be
  // idempotent: React's StrictMode runs mount effects twice in development, and
  // the second run still reads the pre-update `tabs` closure — which is how one
  // click on "open terminal" produced two `pi` tabs and two PTYs.
  // 目录还不知道时不开：空 cwd 的 shell 没有意义，等 cwd 到了再开。
  useEffect(() => {
    if (!open || !targetRoot) {
      spawning.current = false;
      return;
    }
    if (tabs.length > 0 || spawning.current) return;
    spawning.current = true;
    spawn(targetRoot);
  }, [open, spawn, tabs.length, targetRoot]);

  // Drag state lives here, not in the shell store: a pointermove should re-render
  // this dock, not every subscriber of the store, and the size is only worth
  // persisting once the user lets go.
  const [draggedSize, setDraggedSize] = useState<number | null>(null);
  const painted = draggedSize ?? size;

  const onResizePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    event.currentTarget.setPointerCapture(event.pointerId);
    const origin = vertical ? event.clientY : event.clientX;
    drag.current = { origin, size: painted, reached: painted };
    setDragging(true);
  };

  const onResizePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const current = drag.current;
    if (!current) return;
    const point = vertical ? event.clientY : event.clientX;
    const reached = dockSizeFromDrag(side, current.size, current.origin, point);
    // Kept on the ref as well as in state: the commit on pointerup must use the
    // value the pointer reached, not whatever this render's closure happens to
    // hold if the last move has not painted yet.
    current.reached = reached;
    setDraggedSize(reached);
  };

  const onResizePointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    const current = drag.current;
    if (!current) return;
    drag.current = null;
    setSize(current.reached);
    setDraggedSize(null);
    setDragging(false);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
  };

  /** Arrow keys resize the focused sash; Shift takes a bigger step. */
  const onResizeKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const towardsContent = vertical ? "ArrowUp" : "ArrowLeft";
    const awayFromContent = vertical ? "ArrowDown" : "ArrowRight";
    if (event.key !== towardsContent && event.key !== awayFromContent) return;
    event.preventDefault();
    // A bottom/right dock is anchored on the far edge, so the arrow that points
    // away from the content is the one that makes it bigger.
    const growKey = side === "bottom" || side === "right" ? awayFromContent : towardsContent;
    const step = event.shiftKey ? 64 : 16;
    setSize(clampDockSize(side, painted + (event.key === growKey ? step : -step)));
  };

  const sash = dockSashClass(side);

  return (
    <section
      data-project-terminal-dock=""
      aria-label="终端"
      // A hidden dock keeps its tabs and PTYs: hiding a terminal panel is not the
      // same gesture as killing its shells, and unmounting also threw away the tab
      // list, so ⌘J followed by ⌘J left a fresh shell behind.
      hidden={!open}
      style={embedded ? undefined : vertical ? { height: painted } : { width: painted }}
      className={
        embedded
          ? "relative flex h-full w-full min-h-0 min-w-0 flex-1 flex-col bg-transparent"
          : `relative flex h-full min-h-0 min-w-0 shrink-0 flex-col bg-transparent ${dockBorderClass(side)} border-stroke`
      }
    >
      {embedded ? null : (
        <div
          role="separator"
          aria-orientation={vertical ? "horizontal" : "vertical"}
          aria-label="调整终端大小"
          aria-valuenow={painted}
          aria-valuemin={vertical ? VERTICAL_MIN : HORIZONTAL_MIN}
          tabIndex={0}
          className={`${sash} group/sash grid place-items-center outline-none`}
          onPointerDown={onResizePointerDown}
          onPointerMove={onResizePointerMove}
          onPointerUp={onResizePointerUp}
          onPointerCancel={onResizePointerUp}
          onKeyDown={onResizeKeyDown}
          onDoubleClick={() => setSize(DOCK_SIZE_DEFAULT[side])}
        >
          {/* The grip is the affordance: a 6px hit strip with no ink reads as a
              border, so the handle only shows itself on hover/drag. */}
          <span
            aria-hidden
            className={`${vertical ? "h-0.5 w-10" : "h-10 w-0.5"} rounded-full transition-colors ${dragging ? "bg-ink-1/70" : "bg-transparent group-hover/sash:bg-fill-strong"}`}
          />
        </div>
      )}
      <div className="flex h-9 min-w-0 shrink-0 border-b border-stroke">
        <div role="tablist" aria-label="终端标签" className="scrollbar-none flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto overscroll-none pl-1.5 pr-2.5">
          {showGrip && onPaneDragStart ? (
            <div
              role="button"
              tabIndex={-1}
              title="拖动以调整终端位置"
              aria-label="拖动以调整终端位置"
              className="grid h-7 w-5 shrink-0 cursor-grab touch-none place-items-center rounded-control text-ink-3 hover:bg-fill hover:text-ink-2 active:cursor-grabbing"
              onPointerDown={(event) => {
                if (event.button !== 0) return;
                event.preventDefault();
                event.stopPropagation();
                onPaneDragStart(event);
              }}
            >
              <GripVertical className="size-3.5" strokeWidth={1.75} />
            </div>
          ) : null}
          {tabs.map((tab) => {
            const active = tab.id === activeId;
            const status = statusById[tab.id];
            const label = status ? `${tab.label} · ${piStatusLabel(status)}` : tab.label;
            return (
              <div
                key={tab.id}
                className="group relative flex h-full w-56 min-w-28 shrink items-center"
                onContextMenu={(event) => {
                  const items: ContextMenuEntry[] = [
                    {
                      label: "新建终端",
                      icon: <Plus strokeWidth={1.75} />,
                      onSelect: () => spawn(tab.cwd),
                    },
                    { type: "separator" },
                    {
                      label: "复制目录路径",
                      icon: <Copy strokeWidth={1.75} />,
                      onSelect: () => copyText(tab.cwd, "已复制目录路径"),
                    },
                  ];
                  if (isDesktopTauri()) {
                    items.push({
                      label: REVEAL_IN_FILE_MANAGER,
                      icon: <FolderOpen strokeWidth={1.75} />,
                      onSelect: () => revealInFileManager(tab.cwd),
                    });
                  }
                  items.push(
                    { type: "separator" },
                    {
                      label: "关闭终端",
                      icon: <X strokeWidth={1.75} />,
                      onSelect: () => close(tab.id),
                    },
                    {
                      label: "关闭其他终端",
                      disabled: tabs.length <= 1,
                      onSelect: () => {
                        for (const other of tabs) {
                          if (other.id !== tab.id) close(other.id);
                        }
                        setActiveId(tab.id);
                      },
                    },
                  );
                  openContextMenu(event, { label: "终端标签操作", width: 210, items });
                }}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={active}
                  title={[label, multiRoot ? tab.cwd : null, status?.message ?? null].filter(Boolean).join(" · ")}
                  onClick={() => setActiveId(tab.id)}
                  className={`relative flex h-7.5 min-w-0 flex-1 cursor-default items-center gap-1.5 self-center rounded-md px-2 pr-7 text-left text-ui ${
                    active ? "bg-selection text-ink-1" : "text-ink-3 hover:bg-fill hover:text-ink-1"
                  }`}
                >
                  <Terminal className="size-3.5 shrink-0" strokeWidth={1.75} />
                  <span className="min-w-0 flex-1 truncate">{label}</span>
                  {multiRoot ? (
                    <span className="max-w-20 shrink-0 truncate text-2xs text-ink-3" data-terminal-root>
                      {workspaceRootName(tab.cwd)}
                    </span>
                  ) : null}
                </button>
                <button
                  type="button"
                  title="关闭终端"
                  aria-label={`关闭 ${tab.label}`}
                  onClick={(event) => {
                    event.stopPropagation();
                    close(tab.id);
                  }}
                  className="absolute right-1 top-1/2 grid size-5 -translate-y-1/2 place-items-center rounded text-ink-3 opacity-0 hover:bg-fill-strong hover:text-ink-1 group-hover:opacity-100"
                >
                  <X className="size-3" strokeWidth={1.75} />
                </button>
              </div>
            );
          })}
          {showGrip && onPaneDragStart ? (
            <div
              className="h-full min-w-4 flex-1 cursor-grab touch-none active:cursor-grabbing"
              onPointerDown={(event) => {
                if (event.button !== 0) return;
                event.preventDefault();
                onPaneDragStart(event);
              }}
            />
          ) : (
            <div className="min-w-4 flex-1" />
          )}
        </div>
        <div className="flex shrink-0 items-center gap-0.5 pr-1.5" data-no-drag>
          {/* 多 root 时这里先选「新终端开在哪颗目录」，+ / Pi 都开在选中的那颗。 */}
          {multiRoot ? (
            <div ref={rootButton}>
              <button
                type="button"
                title={`新终端目录：${targetRoot}`}
                aria-label={`新终端目录 ${workspaceRootName(targetRoot)}`}
                aria-haspopup="menu"
                aria-expanded={rootMenu !== null}
                onClick={() => {
                  const rect = rootButton.current?.getBoundingClientRect();
                  if (rect) setRootMenu({ x: rect.left, y: rect.bottom + 4 });
                }}
                className="flex h-6.5 max-w-36 items-center gap-1 rounded-md px-1.5 text-ui text-ink-3 hover:bg-fill-strong hover:text-ink-1 aria-expanded:bg-fill-strong aria-expanded:text-ink-1"
              >
                <Folder className="size-3.5 shrink-0" strokeWidth={1.75} />
                <span className="min-w-0 truncate" data-terminal-target-root>{workspaceRootName(targetRoot)}</span>
                <ChevronDown className="size-3 shrink-0" strokeWidth={1.75} />
              </button>
            </div>
          ) : null}
          {checkpoint && <button type="button" onClick={() => spawn(targetRoot, { resumeArgs: checkpoint })} className="h-6.5 rounded-md px-2 text-ui text-ink-3 hover:bg-fill-strong hover:text-ink-1">恢复 Pi</button>}
          <button type="button" onClick={() => spawn(targetRoot, {})} className="h-6.5 rounded-md px-2 text-ui text-ink-3 hover:bg-fill-strong hover:text-ink-1">新建 Pi</button>
          <button
            type="button"
            title={multiRoot ? `在 ${workspaceRootName(targetRoot)} 新建终端` : "新建终端"}
            aria-label="新建终端"
            onClick={() => spawn(targetRoot)}
            className="grid size-6.5 place-items-center rounded-md text-ink-3 hover:bg-fill-strong hover:text-ink-1"
          >
            <Plus className="size-3.5" strokeWidth={1.75} />
          </button>
          <div ref={sideButton}>
            <button
              type="button"
              title="移动终端"
              aria-label="移动终端"
              onClick={() => {
                const rect = sideButton.current?.getBoundingClientRect();
                if (!rect) return;
                setMenu({ x: rect.left, y: rect.bottom + 4 });
              }}
              className="grid size-6.5 place-items-center rounded-md text-ink-3 hover:bg-fill-strong hover:text-ink-1"
            >
              <SideIcon className="size-3.5" strokeWidth={1.75} />
            </button>
          </div>
          <button
            type="button"
            title={`收起终端 (${shortcutLabel(currentShortcut("Terminal: Toggle"))})`}
            aria-label="收起终端"
            onClick={() => setOpen(false)}
            className="grid size-6.5 place-items-center rounded-md text-ink-3 hover:bg-fill-strong hover:text-ink-1"
          >
            {embedded ? <X className="size-3.5" strokeWidth={1.75} /> : <HideIcon className="size-3.5" strokeWidth={1.75} />}
          </button>
        </div>
      </div>
      <div ref={lockOverscroll} className="relative min-h-0 min-w-0 flex-1">
        {tabs.map((tab) => (
          <div key={tab.id} aria-hidden={tab.id !== activeId} className={tab.id === activeId ? "absolute inset-0 h-full" : "hidden"}>
            <Suspense fallback={null}>
              <TerminalView id={tab.id} cwd={tab.cwd} active={open && tab.id === activeId} launch={tab.pi} onStatus={updateStatus} onCheckpoint={refreshCheckpoint} />
            </Suspense>
          </div>
        ))}
      </div>
      {rootMenu ? (
        <PointMenu x={rootMenu.x} y={rootMenu.y} label="新终端目录" width={260} onClose={() => setRootMenu(null)}>
          <p className="px-2.5 pb-1 pt-0.5 text-2xs font-medium uppercase tracking-wide text-ink-3">在哪个目录开终端</p>
          {roots.map((root) => (
            <MenuItem
              key={root}
              icon={<Folder strokeWidth={1.75} />}
              onClick={() => {
                setRootMenu(null);
                selectRoot(root);
                spawn(root);
              }}
            >
              <span className="flex min-w-0 flex-1 items-center justify-between gap-2" title={root}>
                <span className="min-w-0 truncate">{workspaceRootName(root)}</span>
                {root === targetRoot ? <Check className="size-3.5 shrink-0 text-accent" /> : null}
              </span>
            </MenuItem>
          ))}
        </PointMenu>
      ) : null}
      {menu ? (
        <PointMenu x={menu.x} y={menu.y} label="移动终端" width={180} onClose={() => setMenu(null)}>
          {DOCK_SIDE_ITEMS.map((item) => (
            <MenuItem
              key={item.id}
              onClick={() => {
                if (embedded) dockWorkbenchPanel("terminal", item.id);
                else setSide(item.id);
                setSize(DOCK_SIZE_DEFAULT[item.id]);
                setMenu(null);
              }}
            >
              <span className="flex min-w-0 flex-1 items-center justify-between gap-2">
                {item.label}
                {item.id === side ? <span className="text-ink-2">✓</span> : null}
              </span>
            </MenuItem>
          ))}
        </PointMenu>
      ) : null}
    </section>
  );
});
