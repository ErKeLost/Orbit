import type { ReactNode } from "react";
import { CATPPUCCIN_BRANDS, EMOJI_ICONS, type IconBody } from "./iconData";
import { LOBEHUB_BRANDS } from "./brandIcons";

/**
 * 彩色图标与品牌 logo 的实际渲染。整个文件（连同 500 KB 的 SVG 正文）只在回答里
 * 第一次出现 `icon set="emoji"` 或 `<brand>` 时才懒加载；普通回答不付这个代价。
 */

export function svgFromIcon(icon: IconBody, size: number): ReactNode {
  return (
    <svg
      viewBox={`${icon.left} ${icon.top} ${icon.width} ${icon.height}`}
      width={size}
      height={size}
      className="shrink-0"
      aria-hidden
      dangerouslySetInnerHTML={{ __html: icon.body }}
    />
  );
}

/** 名字不认识时的占位：一个小圆点，和 lucide 的兜底一致。 */
export function MissingGlyph({ size }: { size: number }) {
  const dot = Math.max(4, Math.round(size / 3));
  return <span aria-hidden className="inline-block shrink-0 rounded-full bg-current align-middle" style={{ width: dot, height: dot }} />;
}

export function EmojiGlyph({ name, size }: { name: string; size: number }) {
  const icon = EMOJI_ICONS[name];
  return icon ? svgFromIcon(icon, size) : <MissingGlyph size={size} />;
}

export function CatppuccinGlyph({ name, size }: { name: string; size: number }) {
  const icon = CATPPUCCIN_BRANDS[name];
  return icon ? svgFromIcon(icon, size) : <MissingGlyph size={size} />;
}

export function LobeBrandGlyph({ name, size }: { name: string; size: number }) {
  const Component = LOBEHUB_BRANDS[name];
  return Component ? <Component size={size} /> : <MissingGlyph size={size} />;
}

/** `media.tsx` 的 `Icon` / `Brand` 通过 `lazy()` 进来的入口。 */
export default function GlyphLoader({ kind, name, size }: { kind: "emoji" | "brand"; name: string; size: number }) {
  if (kind === "emoji") return <EmojiGlyph name={name} size={size} />;
  if (LOBEHUB_BRANDS[name]) return <LobeBrandGlyph name={name} size={size} />;
  return <CatppuccinGlyph name={name} size={size} />;
}
