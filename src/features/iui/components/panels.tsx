import { useState, type ReactNode } from "react";
import { Collapsible } from "@base-ui/react/collapsible";
import { Tabs as BaseTabs } from "@base-ui/react/tabs";
import { ChevronDownIcon, ChevronRightIcon } from "lucide-react";
import { bool, num, text } from "./shared";

/**
 * 标签页、分页器与折叠面板：内部是 Base UI 的 Tabs / Collapsible（方向键切换、焦点归还、
 * 面板挂载都由它管），外观还是 Orbit 的下划线式和卡片式。props 和以前一样。
 */

export function Tab({ children }: { children?: ReactNode; label?: unknown; value?: unknown }) {
  return <>{children}</>;
}

const FOCUS_RING = "outline-none focus-visible:ring-2 focus-visible:ring-accent/40";

export function Tabs({ children, value, onChange }: { children?: ReactNode; value?: unknown; onChange?: unknown }) {
  const tabs: { label: string; value: string; node: ReactNode }[] = [];
  for (const child of Array.isArray(children) ? children : [children]) {
    if (!child || typeof child !== "object" || !("props" in (child as object))) continue;
    const props = (child as { props: Record<string, unknown> }).props;
    const label = text(props.label);
    if (!label) continue;
    tabs.push({ label, value: text(props.value) || label, node: props.children as ReactNode });
  }
  const controlled = value !== undefined && value !== null && value !== "";
  const [internal, setInternal] = useState(tabs[0]?.value ?? "");
  const current = controlled ? text(value) : internal;
  const select = (next: string) => {
    if (!controlled) setInternal(next);
    if (typeof onChange === "function") (onChange as (next: string) => void)(next);
  };
  if (!tabs.length) return null;
  const active = tabs.some((tab) => tab.value === current) ? current : tabs[0]!.value;
  return (
    <BaseTabs.Root value={active} onValueChange={(next) => select(text(next))} className="min-w-0">
      <BaseTabs.List className="flex gap-0.5 overflow-x-auto border-b border-line">
        {tabs.map((tab) => (
          <BaseTabs.Tab
            key={tab.value}
            value={tab.value}
            className={`-mb-px shrink-0 whitespace-nowrap border-b-2 px-3 py-1.5 text-sm transition-colors data-active:border-accent data-active:font-medium data-active:text-ink-1 data-inactive:border-transparent data-inactive:text-ink-2 data-inactive:hover:text-ink-1 ${FOCUS_RING}`}
          >
            {tab.label}
          </BaseTabs.Tab>
        ))}
      </BaseTabs.List>
      {tabs.map((tab) =>
        tab.node ? (
          <BaseTabs.Panel key={tab.value} value={tab.value} className="pt-3 outline-none">
            {tab.node}
          </BaseTabs.Panel>
        ) : null,
      )}
    </BaseTabs.Root>
  );
}

export function Collapse({ children, title, open: defaultOpen = false }: { children?: ReactNode; title?: unknown; open?: unknown }) {
  const [open, setOpen] = useState(bool(defaultOpen));
  const heading = text(title) || "展开";
  return (
    <Collapsible.Root open={open} onOpenChange={setOpen} className="min-w-0 overflow-hidden rounded-lg border border-line bg-surface-card">
      <Collapsible.Trigger className={`flex w-full items-center gap-2 px-4 py-2.5 text-left text-sm font-medium text-ink-1 hover:bg-fill-weak ${FOCUS_RING}`}>
        <ChevronDownIcon size={14} className={`shrink-0 text-ink-3 transition-transform ${open ? "" : "-rotate-90"}`} aria-hidden />
        <span className="min-w-0 flex-1 truncate">{heading}</span>
      </Collapsible.Trigger>
      <Collapsible.Panel className="px-4 pb-3 pt-1 text-sm text-ink-2">{children}</Collapsible.Panel>
    </Collapsible.Root>
  );
}

const PAGER_BUTTON = "inline-flex h-7 w-7 items-center justify-center rounded-md border border-line text-ink-2 hover:bg-fill-strong hover:text-ink-1 disabled:cursor-default disabled:opacity-40 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent [@media(pointer:coarse)]:h-10 [@media(pointer:coarse)]:w-10";

export function Pager({ step, total = 3, labels, onChange }: { step?: unknown; total?: unknown; labels?: unknown; onChange?: unknown }) {
  const count = Math.max(1, Math.round(num(total, 3)));
  const current = Math.max(1, Math.min(count, Math.round(num(step, 1))));
  const names = Array.isArray(labels) ? labels.map(text) : [];
  const go = (next: number) => {
    if (typeof onChange === "function") (onChange as (next: number) => void)(next);
  };
  return (
    <div className="flex items-center justify-between gap-3">
      <span className="text-xs text-ink-3 tabular-nums">{names[current - 1] ?? `第 ${current} / ${count} 步`}</span>
      <div className="flex items-center gap-1.5">
        <button type="button" className={PAGER_BUTTON} aria-label="上一步" disabled={current <= 1} onClick={() => go(current - 1)}>
          <ChevronRightIcon size={14} className="rotate-180" aria-hidden />
        </button>
        <div className="flex items-center gap-1.5 px-1" role="tablist" aria-label="步骤">
          {Array.from({ length: count }, (_, index) => (
            // eslint-disable-next-line react/no-array-index-key
            <button key={index} type="button" role="tab" aria-selected={index + 1 === current} aria-label={`第 ${index + 1} 步`} onClick={() => go(index + 1)}
              className={`h-2.5 w-2.5 rounded-full transition-colors ${index + 1 === current ? "bg-accent" : "bg-fill-strong hover:bg-fill-solid"}`} />
          ))}
        </div>
        <button type="button" className={PAGER_BUTTON} aria-label="下一步" disabled={current >= count} onClick={() => go(current + 1)}>
          <ChevronRightIcon size={14} aria-hidden />
        </button>
      </div>
    </div>
  );
}
