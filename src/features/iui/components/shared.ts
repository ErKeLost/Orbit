import type { CSSProperties } from "react";

/**
 * 组件库内部的公共小函数：色调、数值转换、选项归一化。
 *
 * 所有组件只消费 Orbit 的 token（`--ink-*`、`--line`、`--fill-*`、`--accent`、
 * `--surface-card`、`--positive/negative/warning`），不引入新变量——这样聊天区、
 * 设置页和这里的控件看起来是同一套东西。
 */

type Tone = "default" | "muted" | "accent" | "positive" | "negative" | "warning";

const TONE_VAR: Record<Tone, string> = {
  default: "var(--ink-1)",
  muted: "var(--ink-2)",
  accent: "var(--accent-ink)",
  positive: "var(--positive)",
  negative: "var(--negative)",
  warning: "var(--warning)",
};

function isTone(value: unknown): value is Tone {
  return typeof value === "string" && value in TONE_VAR;
}

export function toneStyle(tone: unknown): CSSProperties {
  return { color: TONE_VAR[isTone(tone) ? tone : "default"] };
}

/** 同色调的浅底：`color-mix` 12%，暗亮主题都成立。 */
export function softStyle(tone: unknown): CSSProperties {
  return { background: `color-mix(in srgb, ${TONE_VAR[isTone(tone) ? tone : "default"]} 12%, transparent)` };
}

export function toneVar(tone: unknown): string {
  return TONE_VAR[isTone(tone) ? tone : "default"];
}

/** 模型给的数可能是字符串；拿不到就用默认值，绝不抛错。 */
export function num(value: unknown, fallback: number): number {
  if (typeof value === "number") return Number.isFinite(value) ? value : fallback;
  if (typeof value === "string" && value.trim() && Number.isFinite(Number(value))) return Number(value);
  return fallback;
}

export function text(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (Array.isArray(value)) return value.map(text).join("");
  if (typeof value === "object") return "";
  return String(value);
}

export function bool(value: unknown): boolean {
  return value === true || value === "true";
}

export function px(value: unknown): number | undefined {
  return value === undefined || value === null || value === "" ? undefined : num(value, NaN) || undefined;
}

export function entriesOf<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

type Option = { value: string | number; label: string };

/** `options` 允许 `["a", 2]`、`[{ value, label }]`、`[{ label }]` 三种写法。 */
export function optionsOf(value: unknown): Option[] {
  return entriesOf<unknown>(value).map((option) => {
    if (option !== null && typeof option === "object" && !Array.isArray(option)) {
      const record = option as Record<string, unknown>;
      const label = text(record.label ?? record.title ?? record.name);
      const raw = record.value ?? label;
      return { value: typeof raw === "number" ? raw : text(raw), label: label || text(raw) };
    }
    return typeof option === "number" ? { value: option, label: String(option) } : { value: text(option), label: text(option) };
  });
}

export function sameOption(a: unknown, b: unknown): boolean {
  return text(a) === text(b);
}
