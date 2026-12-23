import { useState, type ReactNode } from "react";
import { ChevronDownIcon, ChevronRightIcon } from "lucide-react";
import * as ShadcnButton from "../../../components/ui/button";
import * as ShadcnCard from "../../../components/ui/card";
import * as ShadcnCollapsible from "../../../components/ui/collapsible";
import * as ShadcnTabs from "../../../components/ui/tabs";
import { bool, num, text } from "./shared";

/**
 * 标签页、分页器与折叠面板：直接复用原生 shadcn `base-mira`（Base UI）组件。
 */

export function Tab({ children }: { children?: ReactNode; label?: unknown; value?: unknown }) {
  return <>{children}</>;
}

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
    <ShadcnTabs.Tabs value={active} onValueChange={(next) => select(text(next))} className="min-w-0">
      <ShadcnTabs.TabsList variant="line" className="w-full justify-start overflow-x-auto border-b border-border">
        {tabs.map((tab) => (
          <ShadcnTabs.TabsTrigger key={tab.value} value={tab.value} className="flex-none">
            {tab.label}
          </ShadcnTabs.TabsTrigger>
        ))}
      </ShadcnTabs.TabsList>
      {tabs.map((tab) =>
        tab.node ? (
          <ShadcnTabs.TabsContent key={tab.value} value={tab.value} className="pt-2">
            {tab.node}
          </ShadcnTabs.TabsContent>
        ) : null,
      )}
    </ShadcnTabs.Tabs>
  );
}

export function Collapse({ children, title, open: defaultOpen = false }: { children?: ReactNode; title?: unknown; open?: unknown }) {
  const [open, setOpen] = useState(bool(defaultOpen));
  const heading = text(title) || "展开";
  return (
    <ShadcnCard.Card size="sm" className="gap-0 py-0">
      <ShadcnCollapsible.Collapsible open={open} onOpenChange={setOpen}>
        <ShadcnCollapsible.CollapsibleTrigger className="flex w-full cursor-pointer items-center gap-2 px-4 py-2.5 text-left text-sm font-medium text-foreground transition-colors outline-none hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring/30">
          <ChevronDownIcon size={14} className={`shrink-0 text-muted-foreground transition-transform ${open ? "" : "-rotate-90"}`} aria-hidden />
          <span className="min-w-0 flex-1 truncate">{heading}</span>
        </ShadcnCollapsible.CollapsibleTrigger>
        <ShadcnCollapsible.CollapsibleContent className="px-4 pb-3 pt-1 text-sm text-muted-foreground">
          {children}
        </ShadcnCollapsible.CollapsibleContent>
      </ShadcnCollapsible.Collapsible>
    </ShadcnCard.Card>
  );
}

export function Pager({ step, total = 3, labels, onChange }: { step?: unknown; total?: unknown; labels?: unknown; onChange?: unknown }) {
  const count = Math.max(1, Math.round(num(total, 3)));
  const current = Math.max(1, Math.min(count, Math.round(num(step, 1))));
  const names = Array.isArray(labels) ? labels.map(text) : [];
  const go = (next: number) => {
    if (typeof onChange === "function") (onChange as (next: number) => void)(next);
  };
  return (
    <div className="flex items-center justify-between gap-3">
      <span className="text-xs text-muted-foreground tabular-nums">{names[current - 1] ?? `第 ${current} / ${count} 步`}</span>
      <div className="flex items-center gap-1.5">
        <ShadcnButton.Button type="button" variant="outline" size="icon-sm" aria-label="上一步" disabled={current <= 1} onClick={() => go(current - 1)}>
          <ChevronRightIcon className="rotate-180" aria-hidden />
        </ShadcnButton.Button>
        <div className="flex items-center gap-1.5 px-1" role="tablist" aria-label="步骤">
          {Array.from({ length: count }, (_, index) => (
            // eslint-disable-next-line react/no-array-index-key
            <button
              key={index}
              type="button"
              role="tab"
              aria-selected={index + 1 === current}
              aria-label={`第 ${index + 1} 步`}
              onClick={() => go(index + 1)}
              className={`h-2.5 w-2.5 cursor-pointer rounded-full transition-colors ${index + 1 === current ? "bg-primary" : "bg-muted hover:bg-muted-foreground"}`}
            />
          ))}
        </div>
        <ShadcnButton.Button type="button" variant="outline" size="icon-sm" aria-label="下一步" disabled={current >= count} onClick={() => go(current + 1)}>
          <ChevronRightIcon aria-hidden />
        </ShadcnButton.Button>
      </div>
    </div>
  );
}
