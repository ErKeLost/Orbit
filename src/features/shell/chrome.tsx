import type { ReactNode } from "react";
import { ChevronLeft, ChevronRight, PanelLeft } from "../../shared/ui/icons";
import { useShell } from "./shellStore";

import { IS_MAC, MOD } from "../../lib/platform";

export { IS_MAC, MOD };

/**
 * macOS 红绿灯占位：展开项目栏自己的头部会让位；收起/隐藏时由页面头部
 * 让位。展开栏开着时不需要（它已经让过位了），自动不渲染。
 */
export function TrafficLightSpacer() {
  const projectRailOpen = useShell((state) => state.projectRailOpen);
  if (!IS_MAC || projectRailOpen) return null;
  return <div className="w-[78px] shrink-0" data-tauri-drag-region="deep" />;
}

export function TitleIconButton({
  label,
  active,
  disabled,
  onClick,
  children,
}: {
  label: string;
  active?: boolean;
  disabled?: boolean;
  onClick?: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      aria-pressed={active}
      aria-disabled={disabled}
      data-tauri-drag-region="false"
      onClick={() => {
        if (!disabled) onClick?.();
      }}
      className={`grid size-7 place-items-center rounded-sm transition-[background-color,color] duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring ${
        disabled
          ? "text-ink-3/50"
          : active
            ? "bg-active/80 text-ink-1 hover:bg-hover-strong"
            : "text-ink-3 hover:bg-hover hover:text-ink-1 active:bg-hover-strong"
      }`}
    >
      {children}
    </button>
  );
}

/** Back / forward / panel toggle (Orbit `TabVisitNav`). */
export function TabVisitNav({
  canGoBack = false,
  canGoForward = false,
  onGoBack,
  onGoForward,
  onTogglePanel,
  panelActive = false,
  panelLabel = "切换项目栏",
}: {
  canGoBack?: boolean;
  canGoForward?: boolean;
  onGoBack?: () => void;
  onGoForward?: () => void;
  onTogglePanel?: () => void;
  panelActive?: boolean;
  panelLabel?: string;
}) {
  return (
    <div className="flex shrink-0 items-center">
      <TitleIconButton label={`后退 (${MOD}[)`} disabled={!canGoBack} onClick={onGoBack}>
        <ChevronLeft className="size-3.5" strokeWidth={1.75} />
      </TitleIconButton>
      <TitleIconButton label={`前进 (${MOD}])`} disabled={!canGoForward} onClick={onGoForward}>
        <ChevronRight className="size-3.5" strokeWidth={1.75} />
      </TitleIconButton>
      {onTogglePanel ? (
        <TitleIconButton label={panelLabel} active={panelActive} onClick={onTogglePanel}>
          <PanelLeft className="size-3.5" strokeWidth={1.75} />
        </TitleIconButton>
      ) : null}
    </div>
  );
}

export function DevModeSlot() {
  return (
    <div className="flex min-w-0 flex-1 items-center justify-end">
      {import.meta.env.DEV ? (
        <span
          title="开发构建"
          className="mr-1 shrink-0 rounded-keycap bg-skill/15 px-1.5 py-0.5 text-[10px] font-semibold tracking-wider text-skill"
        >
          DEV
        </span>
      ) : null}
    </div>
  );
}

/** Shared drag-to-resize handle for a side pane (Orbit's separators). */
export function ResizeHandle({
  label,
  dragging,
  onPointerDown,
  onDoubleClick,
  side = "right",
}: {
  label: string;
  dragging: boolean;
  onPointerDown: (event: React.PointerEvent<HTMLElement>) => void;
  onDoubleClick?: () => void;
  /** Which edge of the pane the grab strip sits on. */
  side?: "left" | "right";
}) {
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      data-tauri-drag-region="false"
      className={`absolute inset-y-0 ${side === "left" ? "-left-px" : "-right-px"} z-10 w-1.5 cursor-col-resize touch-none transition-colors duration-150 ${
        dragging ? "bg-hover-strong" : "hover:bg-hover-strong"
      }`}
      onPointerDown={onPointerDown}
      onDoubleClick={onDoubleClick}
    />
  );
}
