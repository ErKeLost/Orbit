import { describe, expect, test } from "vitest";
import { turnChangeTotals, turnFileChanges } from "./turnChangeSummary";

const user = (text: string) => ({ message: { role: "user", content: text } });
const toolCall = (id: string, name: string, args: unknown) => ({ message: { role: "assistant", content: [{ type: "toolCall", id, name, arguments: args }] } });

describe("本轮改动汇总", () => {
  test("同一个文件改两次合成一行，行数相加，diff 依次保留", () => {
    const messages = [
      user("改一下"),
      toolCall("a", "edit", { path: "src/a.ts", oldText: "1", newText: "2" }),
      toolCall("b", "edit", { path: "src/a.ts", oldText: "3", newText: "4" }),
    ];
    const tools = { a: {}, b: {} };
    const files = turnFileChanges(messages, tools);
    expect(files).toHaveLength(1);
    expect(files[0]?.path).toBe("src/a.ts");
    expect(files[0]?.changes).toHaveLength(2);
    expect(files[0]?.additions).toBe(2);
    expect(files[0]?.deletions).toBe(2);
  });

  test("只看最后一条用户消息之后的改动，之前那轮的变更不重复出现", () => {
    const messages = [
      user("第一轮"),
      toolCall("old", "edit", { path: "src/old.ts", oldText: "a", newText: "b" }),
      user("第二轮"),
      toolCall("new", "edit", { path: "src/new.ts", oldText: "c", newText: "d" }),
    ];
    const files = turnFileChanges(messages, { old: {}, new: {} });
    expect(files.map((file) => file.path)).toEqual(["src/new.ts"]);
  });

  test("命令输出里的 patch 和读取的内容不算改动", () => {
    const messages = [
      user("看一下"),
      toolCall("bash", "bash", { command: "git diff" }),
      toolCall("read", "read", { path: "src/read.ts" }),
    ];
    const files = turnFileChanges(messages, {
      bash: { details: { patch: "diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b" } },
      read: { details: undefined },
    });
    expect(files).toEqual([]);
  });

  test("概览把每个文件加起来", () => {
    const files = [
      { path: "a", additions: 3, deletions: 1, changes: [] },
      { path: "b", additions: 5, deletions: 0, changes: [] },
    ];
    expect(turnChangeTotals(files)).toEqual({ additions: 8, deletions: 1 });
  });
});
