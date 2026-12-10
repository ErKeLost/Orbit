import { describe, expect, test } from "vitest";
import { diffFenceLines, diffFenceStat, isDiffFence } from "./diff-fence";

describe("聊天里的 diff 围栏", () => {
  test("文件头不算增删行，否则每个 +++ b/ 都会被涂成绿的一行", () => {
    const lines = diffFenceLines(["diff --git a/x.ts b/x.ts", "index 1a2b3c..4d5e6f", "--- a/x.ts", "+++ b/x.ts", "@@ -1 +1 @@"].join("\n"));
    expect(lines.map((line) => line.kind)).toEqual(["meta", "meta", "meta", "meta", "hunk"]);
  });

  test("加号和减号就是加减号，内容里的 + 不算", () => {
    const lines = diffFenceLines(["+ const a = 1 + 2;", "- const a = 1;", " context"].join("\n"));
    expect(lines.map((line) => line.kind)).toEqual(["add", "del", "context"]);
    expect(lines[0]?.text).toBe("+ const a = 1 + 2;");
  });

  test("概览只数增删行", () => {
    const lines = diffFenceLines(["+a", "+b", "-c", "@@ -1 +1 @@", " x"].join("\n"));
    expect(diffFenceStat(lines)).toEqual({ additions: 2, deletions: 1 });
  });

  test("只有 diff / patch 两种围栏走这条路", () => {
    expect(isDiffFence("diff")).toBe(true);
    expect(isDiffFence("Patch")).toBe(true);
    expect(isDiffFence("typescript")).toBe(false);
    expect(isDiffFence(undefined)).toBe(false);
  });
});
