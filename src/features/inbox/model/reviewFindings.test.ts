import { expect, test } from "vitest";
import { assistantText, countBySeverity, lastAssistantText, normalizeSeverity, parseReviewReport, sortFindings } from "./reviewFindings";

/**
 * The findings block is the contract between the agent's report and the pane.
 * Parsing has to be forgiving about how reviewers word severities (Critical,
 * Blocker, pre_existing) and strict about nonsense: a finding with no file is
 * dropped, never invented.
 */

const block = (findings: unknown[], summary = "可以合并") =>
  `## 结论\n\n${summary}\n\n\`\`\`json\n${JSON.stringify({ summary, findings })}\n\`\`\``;

test("parses findings and keeps severity meaning", () => {
  const report = parseReviewReport(
    block([
      { severity: "important", file: "src/a.ts", line: 42, issue: "竞态", why: "两个 await 之间状态会变", impact: "丢更新", fix: "加锁" },
      { severity: "critical", file: "src/b.ts", line: "7", issue: "越权", why: "没有校验 tenant", impact: "跨租户读取", fix: "scope 查询" },
      { severity: "trivial", file: "src/c.ts", issue: "命名", why: "", impact: "", fix: "重命名" },
    ]),
  );
  expect(report?.summary).toBe("可以合并");
  expect(report?.findings.map((finding) => finding.severity)).toEqual(["important", "important", "nit"]);
  expect(report?.findings[1]?.line).toBe(7);
  expect(report?.findings[2]?.line).toBeNull();
});

test("a finding without a file or an issue is dropped, not invented", () => {
  const report = parseReviewReport(block([{ severity: "important", issue: "无路径" }, { severity: "nit", file: "a.ts" }, { file: "b.ts", issue: "ok" }]));
  expect(report?.findings).toHaveLength(1);
  expect(report?.findings[0]?.file).toBe("b.ts");
});

test("pre-existing is a severity of its own", () => {
  for (const word of ["pre-existing", "pre_existing", "Preexisting", "existing"]) {
    expect(normalizeSeverity(word)).toBe("pre-existing");
  }
});

test("no findings is a valid report, not a parse failure", () => {
  const report = parseReviewReport(block([]));
  expect(report).not.toBeNull();
  expect(report?.findings).toEqual([]);
});

test("the last block wins when a review restates its findings", () => {
  const text = `${block([{ severity: "important", file: "a.ts", issue: "旧" }])}\n\n修好了：\n${block([{ severity: "nit", file: "b.ts", issue: "新" }], "还剩一条")}`;
  const report = parseReviewReport(text);
  expect(report?.summary).toBe("还剩一条");
  expect(report?.findings.map((finding) => finding.file)).toEqual(["b.ts"]);
});

test("a bare trailing object is accepted", () => {
  const report = parseReviewReport('done\n{"summary":"ok","findings":[{"severity":"major","file":"x.ts","line":3,"issue":"boom"}]}');
  expect(report?.findings[0]?.severity).toBe("important");
});

test("prose without a block yields null", () => {
  expect(parseReviewReport("看起来没问题。")).toBeNull();
  expect(parseReviewReport("```json\n{not json}\n```")).toBeNull();
});

test("sorting is Important → Pre-existing → Nit", () => {
  const sorted = sortFindings([
    { severity: "nit", file: "a", line: 1, issue: "n", why: "", impact: "", fix: "" },
    { severity: "pre-existing", file: "b", line: 1, issue: "p", why: "", impact: "", fix: "" },
    { severity: "important", file: "c", line: 1, issue: "i", why: "", impact: "", fix: "" },
  ]);
  expect(sorted.map((finding) => finding.severity)).toEqual(["important", "pre-existing", "nit"]);
});

test("counts reflect the three levels", () => {
  expect(countBySeverity(sortFindings([]))).toEqual({ important: 0, "pre-existing": 0, nit: 0 });
});

test("transcript helpers read text out of either message shape", () => {
  expect(assistantText({ role: "assistant", content: "hi" })).toBe("hi");
  expect(assistantText({ role: "assistant", content: [{ type: "text", text: "a" }, { type: "tool" } as never, { type: "text", text: "b" }] })).toBe("a\nb");
  const messages = [
    { id: "1", message: { role: "assistant", content: "第一份" } },
    { id: "2", message: { role: "user", content: "再改" } },
    { id: "3", message: { role: "assistant", content: "第二份" } },
  ];
  expect(lastAssistantText(messages)).toBe("第二份");
});
