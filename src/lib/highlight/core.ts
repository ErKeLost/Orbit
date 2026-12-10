import { codeToHtml, codeToTokens } from "shiki";
import type { HighlightResult, HighlightToken } from "./types";
import { ORBIT_SYNTAX_THEME } from "./theme";

/**
 * 真正跑 shiki 的地方。这里不碰 DOM、不读 `document`，所以既能在 Worker 里跑，
 * 也能在测试里直接调（`tests/highlight.test.ts` 用它验证产出）。
 *
 * 只用**一个**主题（见 `theme.ts`）：它的颜色全是 `var(--syntax-*)`，所以
 * 明暗方案、工作区主题、强调色切换都不需要重新 tokenize，也不需要为每个
 * token 存一份「深色版」。
 */

/** 超过这个长度，一次 pass 的时间已经长过读者愿意等的程度。 */
export const MAX_HIGHLIGHT_CHARS = 400_000;

export async function highlightHtml(code: string, lang: string): Promise<string> {
  if (!code || code.length > MAX_HIGHLIGHT_CHARS) return "";
  return codeToHtml(code, { lang: lang as never, theme: ORBIT_SYNTAX_THEME });
}

/**
 * 逐行 token 形态，给 diff 用：diff 的每一行是自己画的 `<span>`，不是 shiki
 * 生成的 `<pre>`，所以只能要 token，不能要 HTML。
 */
export async function highlightLines(
  code: string,
  lang: string,
): Promise<HighlightToken[][]> {
  if (!code.trim() || code.length > MAX_HIGHLIGHT_CHARS) return [];
  const { tokens } = await codeToTokens(code, {
    lang: lang as never,
    theme: ORBIT_SYNTAX_THEME,
  });
  return tokens.map((line) =>
    line.map((token) => toToken(token.content, token.color)),
  );
}

function toToken(text: string, color: string | undefined): HighlightToken {
  return color ? { text, color } : { text };
}

export function runHighlight(
  kind: HighlightResult["kind"],
  code: string,
  lang: string,
): Promise<HighlightResult> {
  return kind === "html"
    ? highlightHtml(code, lang).then((html) => ({ kind: "html", html }) as const)
    : highlightLines(code, lang).then((lines) => ({ kind: "lines", lines }) as const);
}
