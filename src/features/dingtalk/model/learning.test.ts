import { expect, test } from "vitest";
import { DraftReads } from "./learning";
import { buildDraftMessage, buildDraftSystemPrompt, parseDraft } from "./draft";

const refs = "uni-agent/src/events.ts:8、plugin/guide.md:2 | 面板转圈时核对 idle";

function read(turn: DraftReads, id: string, path: string, offset: number, text: string, isError = false) {
  turn.observe({ type: "tool_execution_start", toolName: "read", toolCallId: id, args: { path, offset } });
  turn.observe({ type: "tool_execution_end", toolName: "read", toolCallId: id, result: { content: [{ type: "text", text }] }, isError });
}

test("citations must match complete successful reads in this turn, including attached roots", () => {
  const turn = new DraftReads("/work/plugin", ["/work/uni-agent"]);
  read(turn, "1", "/work/uni-agent/src/events.ts", 7, "start\n return idle\n\n[10 more lines in file. Use offset=9 to continue.]");
  read(turn, "2", "guide.md", 2, "Check the idle event", true);
  expect(turn.candidate(refs)).toBeNull();
  read(turn, "3", "guide.md", 2, "Check the idle event");
  expect(turn.candidate(refs)).toEqual({ method: "面板转圈时核对 idle", sources: [
    { root: "/work/uni-agent", path: "src/events.ts", line: 8, text: "return idle" },
    { root: "/work/plugin", path: "guide.md", line: 2, text: "Check the idle event" },
  ] });
  for (const bad of ["[L1] | 照做", "src/events.ts:9 | 溢出", "guide.md:1 | 没读过这一行", "guide.md:2、unknown:8 | 不完整"]) expect(turn.candidate(bad)).toBeNull();
  expect(new DraftReads("/work/plugin", []).candidate(refs)).toBeNull();
  read(turn, "4", "/work/extern/unsafe.md", 2, "unrelated");
  expect(turn.candidate("unsafe.md:2 | unrelated")).toBeNull();
  read(turn, "5", "/work/uni-agent/guide.md", 2, "Second root");
  expect(turn.candidate("guide.md:2 | ambiguity")).toBeNull();
});

test("an optional method stays in the internal basis line, and cross-group results carry only local evidence", () => {
  const text = `CONFIDENCE: 0.95\nNEEDS_ME: false\n依据：${refs}\n\n请提供插件构建号。`;
  expect(parseDraft(text)).toMatchObject({ basis: refs, body: "请提供插件构建号。" });
  const input = { group: "项目组", readonly: true, maxChars: 260, ignore: false, skills: [] };
  expect(buildDraftSystemPrompt({ ...input, learn: false })).not.toContain("适用条件和排查步骤");
  expect(buildDraftSystemPrompt({ ...input, learn: true })).toContain("适用条件和排查步骤");
  const message = buildDraftMessage({ sender: "QA", text: "面板转圈", quoted: "", context: [], lessons: [{ sources: ["uni-agent/src/events.ts:8 · return idle"] }] });
  expect(message).toContain("【排查线索】");
  expect(message).toContain("[L1] uni-agent/src/events.ts:8 · return idle");
  expect(message).not.toContain("undefined");
});
