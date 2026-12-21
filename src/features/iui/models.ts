/**
 * 「富回答」按模型分级。
 *
 * - `auto`（默认）：当前模型在支持列表里才开——前沿模型写 JSX + hooks 几乎零错误，
 *   小模型会把围栏写坏，宁可不给。
 * - `on` / `off`：用户强制。
 *
 * 列表按 model id 子串匹配（忽略大小写、按词边界），覆盖主流前沿家族；用户用虚拟
 * 模型路由时 id 可能是自定义的，那就手动 `on`。
 */

export type IntelligentUiMode = "auto" | "on" | "off";

/** 自动策略默认开启的模型家族。 */
const SUPPORTED_FAMILIES = [
  "gpt-5",
  "gpt-6",
  "gpt-4.1",
  "gpt-4o",
  "o3",
  "o4-mini",
  "claude-sonnet-4",
  "claude-opus-4",
  "claude-haiku-4",
  "claude-3-7-sonnet",
  "gemini-2.5-pro",
  "gemini-3",
  "deepseek-chat",
  "deepseek-reasoner",
  "deepseek-v3",
  "deepseek-r1",
  "grok-4",
  "grok-3",
  "kimi-k2",
  "qwen3-max",
  "qwen3-coder",
  "glm-4.5",
  "glm-4.6",
  "glm-5",
  "minimax-m2",
  "mistral-large",
  "magistral",
];

const escapeRe = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const SUPPORTED = new RegExp(`(^|[^a-z0-9])(${SUPPORTED_FAMILIES.map(escapeRe).join("|")})([^a-z0-9]|$)`, "i");

export function supportsIntelligentUi(model: { id?: string } | undefined | null): boolean {
  const id = model?.id ?? "";
  return id !== "" && SUPPORTED.test(id);
}

/** 模式 + 当前模型 → 实际开关。 */
export function resolveIntelligentUi(mode: IntelligentUiMode, model: { id?: string } | undefined | null): boolean {
  if (mode === "on") return true;
  if (mode === "off") return false;
  return supportsIntelligentUi(model);
}

export function parseIntelligentUiMode(value: string | null): IntelligentUiMode {
  return value === "on" || value === "off" ? value : "auto";
}

/** Composer 里「+」菜单的循环顺序：自动 → 开 → 关 → 自动。 */
export function nextIntelligentUiMode(mode: IntelligentUiMode): IntelligentUiMode {
  return mode === "auto" ? "on" : mode === "on" ? "off" : "auto";
}
