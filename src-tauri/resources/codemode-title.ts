/**
 * codemode 的每一次调用在界面上是「Run code + 标题」一行，标题取脚本的第一行注释
 * （见前端 `turnModel.codemodeTitle`）。
 *
 * 模型不会自发写这行注释，所以在 codemode 自己的工具规则里明确要求一次。写在
 * `toolGuidelines.codemode`（按工具名分组）而不是全局 `promptGuidelines`：pi 只把
 * 已选工具的规则拼进系统提示，codemode 没激活时这条就不会出现。
 *
 * `// @options:` 行按 pi 的语法只能是第一行，所以标题注释紧随其后（没有 options 时
 * 它就是第一行）；前端取标题时也会跳过 options 行。
 */
export const CODEMODE_TITLE_GUIDELINE =
  "调用 codemode 时，脚本开头先用一行注释概括这段脚本要做的事（例如 `// 核查 Gemini API 条款`）：用用户的语言，不超过 20 个字，写成短语而不是句子；有 `// @options:` 行时紧随其后。这一行会作为标题显示在界面上。";

/** Puts the title rule on the codemode tool's guidelines, once per run. */
export function addCodemodeTitleGuideline(options: { toolGuidelines: Record<string, string[]> }) {
  const lines = options.toolGuidelines.codemode ?? (options.toolGuidelines.codemode = [])
  if (!lines.includes(CODEMODE_TITLE_GUIDELINE)) lines.push(CODEMODE_TITLE_GUIDELINE)
}
