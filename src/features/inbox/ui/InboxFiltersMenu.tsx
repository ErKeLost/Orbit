import { useEffect, useRef } from "react";
import type { WorkItemKind } from "../../../lib/inbox";
import { Check } from "../../../shared/ui/icons";

/**
 * The filter popover behind the list's funnel button, trimmed to what this
 * inbox can actually filter: monocode's project / tracker pickers have no
 * counterpart here because the list is already scoped to one project plus the
 * instance-wide GitLab to-dos.
 */
export function InboxFiltersMenu({
  x,
  y,
  kindFilter,
  assignedOnly,
  unseenOnly,
  onKindChange,
  onAssignedChange,
  onUnseenChange,
  onClose,
}: {
  x: number;
  y: number;
  kindFilter: "all" | WorkItemKind;
  assignedOnly: boolean;
  unseenOnly: boolean;
  onKindChange: (value: "all" | WorkItemKind) => void;
  onAssignedChange: (value: boolean) => void;
  onUnseenChange: (value: boolean) => void;
  onClose: () => void;
}) {
  const menu = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (menu.current?.contains(target)) return;
      onClose();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [onClose]);

  return (
    <div
      ref={menu}
      role="menu"
      aria-label="收件箱筛选"
      style={{ top: y, left: x }}
      className="fixed z-50 flex w-56 flex-col gap-1 rounded-lg border border-stroke bg-surface-raised p-1.5 shadow-lg"
    >
      <p className="px-1.5 py-1 text-2xs font-medium text-ink-3">类型</p>
      {(
        [
          ["all", "全部"],
          ["issue", "Issue"],
          ["pr", "合并 / Pull Request"],
        ] as const
      ).map(([value, label]) => (
        <FilterItem key={value} checked={kindFilter === value} onClick={() => onKindChange(value)}>
          {label}
        </FilterItem>
      ))}
      <p className="mt-1 px-1.5 py-1 text-2xs font-medium text-ink-3">范围</p>
      <FilterItem checked={assignedOnly} onClick={() => onAssignedChange(true)}>
        只看指派给我的
      </FilterItem>
      <FilterItem checked={!assignedOnly} onClick={() => onAssignedChange(false)}>
        看全部
      </FilterItem>
      <FilterItem checked={unseenOnly} onClick={() => onUnseenChange(!unseenOnly)}>
        只看新内容
      </FilterItem>
    </div>
  );
}

function FilterItem({ checked, onClick, children }: { checked: boolean; onClick: () => void; children: string }) {
  return (
    <button
      type="button"
      role="menuitemradio"
      aria-checked={checked}
      onClick={onClick}
      className="flex h-7 items-center gap-2 rounded-md px-1.5 text-left text-xs text-ink-2 hover:bg-fill hover:text-ink-1"
    >
      <span className="grid size-3.5 shrink-0 place-items-center text-ink-1">{checked ? <Check className="size-3" strokeWidth={2.5} /> : null}</span>
      <span className="min-w-0 truncate">{children}</span>
    </button>
  );
}
