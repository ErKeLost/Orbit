import type { ReactNode } from "react";
import { Markdown } from "../../../components/Markdown";
import { CircleCheckIcon, InfoIcon, OctagonAlertIcon, TriangleAlertIcon } from "lucide-react";
import { bool, num, px, softStyle, text, toneStyle, toneVar } from "./shared";

/**
 * 布局 / 容器 / 文字三组原语（标签页与折叠面板见 panels.tsx）。
 *
 * 契约：一个属性都不传也要好看。所以每个组件的 class 都写全了默认外观，props 只
 * 覆盖它明确提到的部分；模型不写 `gap`，拿到的就是 12，不写 `tone`，拿到的就是正文色。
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
  style?: React.CSSProperties;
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
  return <hr className={`my-3 w-full border-0 border-t border-line ${className}`} />;
}

export function Spacer({ size }: { size?: unknown }) {
  const fixed = px(size);
  return <div className={fixed ? "" : "flex-1"} style={fixed ? { height: fixed } : undefined} aria-hidden />;
}

/* ------------------------------------------------------------ container */

export function Card({ children, title, pad = 16, className = "" }: { children?: ReactNode; title?: unknown; pad?: unknown; className?: string }) {
  const heading = text(title);
  return (
    <section className={`min-w-0 rounded-lg border border-line bg-surface-card ${className}`} style={{ padding: px(pad) ?? 16 }}>
      {heading ? <h4 className="mb-2.5 text-sm font-semibold leading-5 text-ink-1">{heading}</h4> : null}
      {children}
    </section>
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
  info: { Icon: InfoIcon, color: "var(--accent)" },
  success: { Icon: CircleCheckIcon, color: "var(--positive)" },
  warning: { Icon: TriangleAlertIcon, color: "var(--warning)" },
  danger: { Icon: OctagonAlertIcon, color: "var(--negative)" },
};

export function Callout({ children, tone = "info", title }: { children?: ReactNode; tone?: unknown; title?: unknown }) {
  const preset = CALLOUT[text(tone) as keyof typeof CALLOUT] ?? CALLOUT.info;
  const heading = text(title);
  return (
    <div className="flex min-w-0 gap-2.5 rounded-lg border border-line bg-surface-card px-3.5 py-3 text-sm leading-5 text-ink-1" style={{ borderLeft: `3px solid ${preset.color}` }}>
      <preset.Icon size={16} className="mt-0.5 shrink-0" style={{ color: preset.color }} aria-hidden />
      <div className="min-w-0 flex-1 [&_p]:my-1 [&_ul]:my-1">
        {heading ? <div className="font-semibold">{heading}</div> : null}
        {children}
      </div>
    </div>
  );
}

export function Badge({ children, tone = "default", className = "" }: { children?: ReactNode; tone?: unknown; className?: string }) {
  const key = text(tone);
  const colored = key !== "default";
  return (
    <span
      className={`inline-flex max-w-full items-center gap-1 whitespace-nowrap rounded-full border px-2 py-0.5 text-2xs leading-4 ${className}`}
      style={{
        ...(colored ? softStyle(tone) : { background: "var(--fill-weak)" }),
        ...(colored ? toneStyle(tone) : { color: "var(--ink-2)" }),
        borderColor: colored ? `color-mix(in srgb, ${toneVar(tone)} 35%, transparent)` : "var(--line)",
      }}
    >
      {children}
    </span>
  );
}

export function Kbd({ children }: { children?: ReactNode }) {
  return (
    <kbd className="inline-flex min-w-5 items-center justify-center rounded-[5px] border border-line bg-surface-card px-1.5 font-mono text-2xs leading-5 text-ink-2" style={{ borderBottomWidth: 2 }}>
      {children}
    </kbd>
  );
}

export function Figure({ children, caption }: { children?: ReactNode; caption?: unknown }) {
  const note = text(caption);
  return (
    <figure className="min-w-0">
      <div className="rounded-lg border border-line bg-surface-card p-4">{children}</div>
      {note ? <figcaption className="mt-1.5 text-center text-2xs text-ink-3">{note}</figcaption> : null}
    </figure>
  );
}
