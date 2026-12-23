import { createElement, lazy, Suspense, useState, type ReactNode } from "react";
import { CameraIcon } from "lucide-react";
import { num, text } from "./shared";
import { Center, Glyph } from "./Glyph";

/**
 * 媒体与绘图。`image` 的 `query` 让宿主去找图（对应 ChatGPT 的服务端图片搜索），
 * 在宿主接入前显示占位而不是破图。`svg` 家族的属性全部接受 `{expr}`，所以图解
 * 能跟着状态动（星轨随曝光时间变长、太阳方位随日期移动）。
 */

export function Image({ src, query, alt, ratio = "16/9", fit = "cover", className = "" }: { src?: unknown; query?: unknown; alt?: unknown; ratio?: unknown; fit?: unknown; className?: string }) {
  const url = text(src);
  const [failed, setFailed] = useState(false);
  const label = text(alt) || text(query) || "图片";
  const box = (
    <div className="w-full overflow-hidden rounded-md border border-line bg-surface-card" style={{ aspectRatio: text(ratio) || "16/9" }}>
      <Center className="h-full gap-1 text-2xs text-ink-3">
        <CameraIcon size={18} aria-hidden />
        <span>{text(query) ? `正在找图：${text(query)}` : failed ? "图片加载失败" : label}</span>
      </Center>
    </div>
  );
  if (!url || failed) return <div className={className}>{box}</div>;
  return (
    <div className={className}>
      <img
        src={url}
        alt={label}
        loading="lazy"
        onError={() => setFailed(true)}
        className="block w-full rounded-md border border-line object-cover"
        style={{ aspectRatio: text(ratio) || "16/9", objectFit: text(fit) === "contain" ? "contain" : "cover" }}
      />
    </div>
  );
}

/** 彩色 emoji 与品牌 logo 的渲染连 500 KB 的 SVG 正文一起懒加载，只在这些图标第一次出现时拉。 */
const GlyphLoader = lazy(() => import("./glyphs"));

function LazyGlyph({ kind, name, size }: { kind: "emoji" | "brand"; name: string; size: number }) {
  return (
    <Suspense fallback={<span aria-hidden className="inline-block shrink-0 align-middle" style={{ width: size, height: size }} />}>
      <GlyphLoader kind={kind} name={name} size={size} />
    </Suspense>
  );
}

/**
 * `icon`：默认 lucide 线条图标（UI 语义）；`set="emoji"` 是微软 Fluent Emoji 扁平版（天气、食物、活动…）。
 * 两套名字都是闭集，规范里列给模型；不认识的退化为圆点。
 */
export function Icon({ name, size = 16, tone, set = "lucide", className = "" }: { name?: unknown; size?: unknown; tone?: unknown; set?: unknown; className?: string }) {
  const px = num(size, 16);
  if (text(set) === "emoji") return <LazyGlyph kind="emoji" name={text(name)} size={px} />;
  return <Glyph name={name} size={px} tone={tone} className={className} />;
}

/** `brand`：AI 厂商（@lobehub/icons）与开发工具 / 平台（Catppuccin）的 logo，按名字取。 */
export function Brand({ name, size = 16, className = "" }: { name?: unknown; size?: unknown; className?: string }) {
  return (
    <span className={`inline-flex shrink-0 items-center align-middle ${className}`} title={text(name) || undefined}>
      <LazyGlyph kind="brand" name={text(name)} size={num(size, 16)} />
    </span>
  );
}

/* ------------------------------------------------------------------ svg */

const SVG_ATTRS = new Set([
  "fill",
  "stroke",
  "stroke-width",
  "stroke-dasharray",
  "stroke-linecap",
  "stroke-linejoin",
  "opacity",
  "transform",
  "d",
  "cx",
  "cy",
  "r",
  "rx",
  "ry",
  "x",
  "y",
  "x1",
  "y1",
  "x2",
  "y2",
  "width",
  "height",
  "points",
  "font-size",
  "text-anchor",
  "font-weight",
]);

const SVG_ATTR_TO_REACT: Record<string, string> = {
  "stroke-width": "strokeWidth",
  "stroke-dasharray": "strokeDasharray",
  "stroke-linecap": "strokeLinecap",
  "stroke-linejoin": "strokeLinejoin",
  "font-size": "fontSize",
  "text-anchor": "textAnchor",
  "font-weight": "fontWeight",
};

function svgAttrs(props: Record<string, unknown>): Record<string, string | number> {
  const out: Record<string, string | number> = {};
  for (const [key, value] of Object.entries(props)) {
    if (!SVG_ATTRS.has(key) || value === undefined || value === null || typeof value === "object" || typeof value === "function") continue;
    const reactKey = SVG_ATTR_TO_REACT[key] ?? key;
    if (typeof value === "number") out[reactKey] = value;
    else {
      const n = Number(value);
      out[reactKey] = value !== "" && Number.isFinite(n) ? n : String(value);
    }
  }
  return out;
}

const SHAPE_DEFAULTS: Record<string, Record<string, string | number>> = {
  path: { fill: "none", stroke: "currentColor", strokeWidth: 1.5, strokeLinecap: "round" },
  line: { stroke: "currentColor", strokeWidth: 1.5, strokeLinecap: "round" },
  polyline: { fill: "none", stroke: "currentColor", strokeWidth: 1.5, strokeLinejoin: "round" },
  polygon: { fill: "none", stroke: "currentColor", strokeWidth: 1.5, strokeLinejoin: "round" },
  circle: { fill: "none", stroke: "currentColor", strokeWidth: 1.5 },
  ellipse: { fill: "none", stroke: "currentColor", strokeWidth: 1.5 },
  rect: { fill: "none", stroke: "currentColor", strokeWidth: 1.5 },
  text: { fill: "currentColor", fontSize: 11 },
};

function shape(tag: string) {
  return function Shape({ children, __className, ...rest }: Record<string, unknown> & { children?: ReactNode; __className?: string }) {
    return createElement(tag, { ...SHAPE_DEFAULTS[tag], ...svgAttrs(rest) }, children);
  };
}

export const G = shape("g");
export const Path = shape("path");
export const Circle = shape("circle");
export const Ellipse = shape("ellipse");
export const Rect = shape("rect");
export const Line = shape("line");
export const Polyline = shape("polyline");
export const Polygon = shape("polygon");
export const SvgText = shape("text");

export function Svg({ children, viewBox = "0 0 200 100", width = "100%", height, label, className = "" }: { children?: ReactNode; viewBox?: unknown; width?: unknown; height?: unknown; label?: unknown; className?: string }) {
  const name = text(label);
  return createElement(
    "svg",
    {
      viewBox: text(viewBox) || "0 0 200 100",
      width: text(width) || "100%",
      height: pxOrUndefined(height),
      role: name ? "img" : undefined,
      "aria-label": name || undefined,
      className: `block max-w-full text-ink-1 ${className}`,
    },
    children,
  );
}

function pxOrUndefined(value: unknown): number | undefined {
  return value === undefined || value === null || value === "" ? undefined : num(value, 0) || undefined;
}
