import { describe, expect, test } from "vitest";
import { checkpointTurnFileChanges, mergeTurnFileChanges, turnChangeTotals, turnFileChanges } from "./turnChangeSummary";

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

  test("只算传进来的这一轮：卡片拿的是 AssistantTurn 自己的 items", () => {
    // 历史里每一轮的卡片只传自己那几条消息，所以不会显示成「最后一轮」的改动。
    const thisTurn = [toolCall("new", "edit", { path: "src/new.ts", oldText: "c", newText: "d" })];
    const files = turnFileChanges(thisTurn, { new: {} });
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

describe("checkpoint turn changes", () => {
  test("checkpoint files become patch changes for the card", () => {
    const files = checkpointTurnFileChanges([
      { path: "/repo/src/a.ts", additions: 2, deletions: 1, patch: "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-a\n+b" },
    ]);
    expect(files).toEqual([{
      path: "/repo/src/a.ts",
      additions: 2,
      deletions: 1,
      changes: [{ kind: "patch", name: "/repo/src/a.ts", patch: "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-a\n+b" }],
    }]);
  });

  test("checkpoint rows win over tool rows for the same file, tool-only rows survive", () => {
    const checkpoint = checkpointTurnFileChanges([
      { path: "/repo/src/a.ts", additions: 1, deletions: 0, patch: "diff --git a/src/a.ts b/src/a.ts\n" },
    ]);
    const tool = [
      { path: "src/a.ts", additions: 9, deletions: 9, changes: [] },
      { path: "src/ignored.ts", additions: 1, deletions: 0, changes: [] },
    ];
    const merged = mergeTurnFileChanges(checkpoint, tool, "/repo");
    expect(merged.map((file) => file.path)).toEqual(["/repo/src/a.ts", "src/ignored.ts"]);
    expect(merged[0]?.additions).toBe(1);
  });

  test("fallback to tool rows when there is no checkpoint diff", () => {
    const tool = [{ path: "src/a.ts", additions: 1, deletions: 1, changes: [] }];
    expect(mergeTurnFileChanges([], tool, "/repo")).toEqual(tool);
  });
});

describe("failed or blocked tool changes", () => {
  test("a blocked edit is not counted as a green diff", () => {
    const messages = [
      user("改一下"),
      toolCall("blocked", "edit", { path: "src/a.ts", oldText: "old", newText: "new" }),
    ];
    const tools = {
      blocked: {
        name: "edit",
        isError: true,
        result: JSON.stringify({ code: "WORKSPACE_BUSY", message: "busy", retryable: true }),
      },
    };
    expect(turnFileChanges(messages, tools)).toEqual([]);
  });
});
