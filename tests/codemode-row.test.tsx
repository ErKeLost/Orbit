import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ActivityPhases } from "../src/features/chat/Transcript";
import { codemodeTitle, projectTurn, toolLabel, workSummaryLine } from "../src/features/chat/turnModel";
import type { DisplayMessage, Part, Tool } from "../src/lib/protocol";

const call = (id: string, code: string): Part => ({ type: "toolCall", id, name: "codemode", arguments: { code } });

/**
 * codemode 的每一次调用都是一段脚本。界面上它是一行「Run code 标题」：标题取脚本
 * 的第一行注释（gui-extension 的 `CODEMODE_TITLE_GUIDELINE` 让模型写上它），没有注释
 * 时退回脚本调用的工具名；含 codemode 的阶段默认摊开，不用点就能看到每一行。
 */
describe("codemode row titles", () => {
  test("reads the first comment, after the @options line", () => {
    expect(codemodeTitle({ code: '// @options: {"max_output_tokens": 2000}\n// 核查 Gemini API 条款\nconst r = await tools.web_search({ query: "x" });' })).toBe("核查 Gemini API 条款");
    expect(codemodeTitle({ code: "// 核实官方 CLI 现状\nreturn 1" })).toBe("核实官方 CLI 现状");
    expect(codemodeTitle({ code: "/* 追查第三方 Agent 试点 */\nreturn 1" })).toBe("追查第三方 Agent 试点");
    expect(codemodeTitle({ code: "/* 核实官方 CLI 现状 */ const r = await tools.bash({ command: \"pi --version\" });" })).toBe("核实官方 CLI 现状");
    expect(codemodeTitle({ code: "/**\n * 阅读试点脚注\n */\nreturn 1" })).toBe("阅读试点脚注");
    // 模型有时会自己加上「标题：」的前缀，去掉它。
    expect(codemodeTitle({ code: "// 标题：核对 Google One 帮助\nreturn 1" })).toBe("核对 Google One 帮助");
    // 注释太长时截断，整行仍放在 title 属性里。
    expect(codemodeTitle({ code: `// ${"很长的标题".repeat(20)}\nreturn 1` }).endsWith("…")).toBe(true);
  });

  test("a script that opens on code is named by the tools it calls", () => {
    const code = "const [a, b] = await Promise.all([tools.web_search({ query: 'x' }), tools.mcp__github__get_me()]);\nreturn [a, b, tools.read({ path: 'a' }), tools.bash({ command: 'ls' })];";
    expect(codemodeTitle({ code })).toBe("web_search · github.get_me · read");
    expect(codemodeTitle({ code: "return 1 + 1" })).toBe("");
    expect(codemodeTitle(undefined)).toBe("");
    expect(codemodeTitle({ code: 42 })).toBe("");
  });

  test("the row reads 'Run code <title>'", () => {
    expect(toolLabel(call("c1", "// 核查 Gemini API 条款\nreturn 1"), {})).toEqual({ action: "Run code", target: "核查 Gemini API 条款", file: false });
    expect(toolLabel(call("c1", "return 1"), {})).toEqual({ action: "Run code", target: "", file: false });
  });
});

describe("codemode phases", () => {
  const items: DisplayMessage[] = [
    {
      id: "m1",
      message: { role: "assistant", stopReason: "toolUse", content: [call("c1", "// 核查 Gemini API 条款\nreturn 1"), call("c2", "// 查询 Antigravity 条款\nreturn 2")] },
    },
  ];
  const tools: Record<string, Tool> = {
    c1: { name: "codemode", running: false, result: "Script completed\nWall time 0.1 seconds\nOutput:\nok" },
    c2: { name: "codemode", running: false, result: "Script failed\nWall time 0.2 seconds\nOutput:\nScript error:\nboom", isError: true },
  };

  test("open by default, every script titled", () => {
    const html = renderToStaticMarkup(<ActivityPhases steps={projectTurn(items, tools, false).work} tools={tools} done />);
    expect(html).toContain('aria-label="收起 调用了 2 个工具 · 1 个失败 的步骤"');
    expect(html).toContain("核查 Gemini API 条款");
    expect(html).toContain("查询 Antigravity 条款");
    expect(html).toContain("Run code");
    expect(html).not.toContain('aria-label="展开 ');
  });

  test("the summary counts the failures", () => {
    expect(workSummaryLine(projectTurn(items, tools, false).work, tools)).toBe("调用了 2 个工具 · 1 个失败");
    const settled: Record<string, Tool> = { ...tools, c2: { name: "codemode", running: false, result: "ok" } };
    expect(workSummaryLine(projectTurn(items, settled, false).work, settled)).toBe("调用了 2 个工具");
  });
});
