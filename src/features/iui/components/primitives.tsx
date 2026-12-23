import type { CSSProperties, ReactNode } from "react";
import { CircleCheckIcon, InfoIcon, OctagonAlertIcon, TriangleAlertIcon } from "lucide-react";
import { Markdown } from "../../../components/Markdown";
import * as ShadcnAlert from "../../../components/ui/alert";
import * as ShadcnBadge from "../../../components/ui/badge";
import * as ShadcnCard from "../../../components/ui/card";
import * as ShadcnKbd from "../../../components/ui/kbd";
import * as ShadcnSeparator from "../../../components/ui/separator";
import { bool, num, px, text, toneStyle } from "./shared";

/**
 * 布局 / 容器 / 文字三组原语（标签页与折叠面板见 panels.tsx）。
 * 容器与语义块直接复用原生 shadcn `base-mira` 组件（Card / Separator / Alert / Badge / Kbd）。
 * --------------------------------------------------------------- layout */

const ALIGN: Record<string, string> = { start: "items-start", center: "items-center", end: "items-end", stretch: "items-stretch" };
const JUSTIFY: Record<string, string> = { start: "justify-start", center: "justify-center", end: "justify-end", between: "justify-between" };

export function Box({
  children,
  row = false,
  gap = 12,
  pad = 0,
  align,
  justify,
  wrap = false,
  grow = false,
  className = "",
  style,
}: {
  children?: ReactNode;
  row?: unknown;
  gap?: unknown;
  pad?: unknown;
  align?: unknown;
  justify?: unknown;
  wrap?: unknown;
  grow?: unknown;
  className?: string;
  style?: CSSProperties;
}) {
  const direction = bool(row) ? "flex-row" : "flex-col";
  const alignItems = ALIGN[text(align)] ?? (bool(row) ? "items-center" : "items-stretch");
  return (
    <div
      className={`flex min-w-0 ${direction} ${alignItems} ${JUSTIFY[text(justify)] ?? ""} ${bool(wrap) ? "flex-wrap" : ""} ${bool(grow) ? "flex-1" : ""} ${className}`}
      style={{ gap: px(gap) ?? 12, padding: px(pad), ...style }}
    >
      {children}
    </div>
  );
}

export function Grid({ children, cols = 2, gap = 12, className = "" }: { children?: ReactNode; cols?: unknown; gap?: unknown; className?: string }) {
  const count = Math.max(1, Math.min(6, Math.round(num(cols, 2))));
  return (
    <div
      className={`grid min-w-0 ${className}`}
      style={{ gridTemplateColumns: `repeat(${count}, minmax(0, 1fr))`, gap: px(gap) ?? 12 }}
    >
      {children}
    </div>
  );
}

/** 并排栏位：窄于 ~560px 自动堆叠，所以不用传列数。 */
export function Columns({ children, gap = 12, className = "" }: { children?: ReactNode; gap?: unknown; className?: string }) {
  return (
    <div
      className={`grid min-w-0 grid-cols-[repeat(auto-fit,minmax(min(100%,280px),1fr))] ${className}`}
      style={{ gap: px(gap) ?? 12 }}
    >
      {children}
    </div>
  );
}

export function Scroll({ children, className = "" }: { children?: ReactNode; className?: string }) {
  return <div className={`iui-scroll flex min-w-0 gap-2 overflow-x-auto pb-1 ${className}`}>{children}</div>;
}

export function Divider({ className = "" }: { className?: string }) {
  return <ShadcnSeparator.Separator className={className || undefined} />;
}

export function Spacer({ size }: { size?: unknown }) {
  const fixed = px(size);
  return <div className={fixed ? "" : "flex-1"} style={fixed ? { height: fixed } : undefined} aria-hidden />;
}

/** 占位组件：真实循环在 `UiNodes.tsx` 按作用域展开，这里保证目录 1:1 映射与零属性渲染安全。 */
export function Each({ children }: { children?: ReactNode }) {
  return <>{children}</>;
}

/* ------------------------------------------------------------ container */

export function Card({ children, title, pad = 16, className = "" }: { children?: ReactNode; title?: unknown; pad?: unknown; className?: string }) {
  const heading = text(title);
  const spacing = px(pad);
  return (
    <ShadcnCard.Card
      className={className || undefined}
      style={spacing !== undefined && spacing !== 16 ? ({ "--card-spacing": `${spacing}px` } as CSSProperties) : undefined}
    >
      {heading ? (
        <ShadcnCard.CardHeader>
          <ShadcnCard.CardTitle>{heading}</ShadcnCard.CardTitle>
        </ShadcnCard.CardHeader>
      ) : null}
      <ShadcnCard.CardContent>{children}</ShadcnCard.CardContent>
    </ShadcnCard.Card>
  );
}

/* ---------------------------------------------------------------- text */

const SIZE: Record<string, string> = { sm: "text-xs leading-4", md: "text-sm leading-5", lg: "text-base leading-6", xl: "text-2xl leading-8" };
const WEIGHT: Record<string, string> = { normal: "font-normal", medium: "font-medium", semibold: "font-semibold", bold: "font-bold" };
const TEXT_ALIGN: Record<string, string> = { start: "text-left", center: "text-center", end: "text-right" };

export function Text({
  children,
  size = "md",
  weight = "normal",
  tone = "default",
  mono = false,
  align = "start",
  className = "",
}: {
  children?: ReactNode;
  size?: unknown;
  weight?: unknown;
  tone?: unknown;
  mono?: unknown;
  align?: unknown;
  className?: string;
}) {
  return (
    <span
      className={`inline ${SIZE[text(size)] ?? SIZE.md} ${WEIGHT[text(weight)] ?? ""} ${TEXT_ALIGN[text(align)] ?? ""} ${bool(mono) ? "font-mono" : ""} ${className}`}
      style={toneStyle(tone)}
    >
      {children}
    </span>
  );
}

/** `<md>` 子节点按 Markdown 渲染（带 Orbit 的表格 / 列表 / 高亮管线）。 */
export function Md({ children }: { children?: ReactNode }) {
  return (
    <div className="min-w-0">
      <Markdown content={typeof children === "string" ? children : text(children)} />
    </div>
  );
}

const CALLOUT = {
  info: { Icon: InfoIcon, variant: "default" as const, iconClass: "text-accent-ink" },
  success: { Icon: CircleCheckIcon, variant: "default" as const, iconClass: "text-positive" },
  warning: { Icon: TriangleAlertIcon, variant: "default" as const, iconClass: "text-warning" },
  danger: { Icon: OctagonAlertIcon, variant: "destructive" as const, iconClass: "" },
};

export function Callout({ children, tone = "info", title }: { children?: ReactNode; tone?: unknown; title?: unknown }) {
  const preset = CALLOUT[text(tone) as keyof typeof CALLOUT] ?? CALLOUT.info;
  const heading = text(title);
  return (
    <ShadcnAlert.Alert variant={preset.variant}>
      <preset.Icon className={preset.iconClass || undefined} aria-hidden />
      {heading ? <ShadcnAlert.AlertTitle>{heading}</ShadcnAlert.AlertTitle> : null}
      <ShadcnAlert.AlertDescription>{children}</ShadcnAlert.AlertDescription>
    </ShadcnAlert.Alert>
  );
}

const BADGE_VARIANT: Record<string, "default" | "secondary" | "destructive" | "outline"> = {
  default: "secondary",
  accent: "default",
  positive: "outline",
  negative: "destructive",
};

export function Badge({ children, tone = "default", className = "" }: { children?: ReactNode; tone?: unknown; className?: string }) {
  const key = text(tone);
  return (
    <ShadcnBadge.Badge
      variant={BADGE_VARIANT[key] ?? "secondary"}
      className={`${key === "positive" ? "border-positive/35 text-positive" : ""} ${className}`.trim() || undefined}
    >
      {children}
    </ShadcnBadge.Badge>
  );
}

export function Kbd({ children }: { children?: ReactNode }) {
  return <ShadcnKbd.Kbd>{children}</ShadcnKbd.Kbd>;
}

export function Figure({ children, caption }: { children?: ReactNode; caption?: unknown }) {
  const note = text(caption);
  return (
    <figure className="min-w-0">
      <ShadcnCard.Card>
        <ShadcnCard.CardContent>{children}</ShadcnCard.CardContent>
      </ShadcnCard.Card>
      {note ? <figcaption className="mt-1.5 text-center text-2xs text-muted-foreground">{note}</figcaption> : null}
    </figure>
  );
}
