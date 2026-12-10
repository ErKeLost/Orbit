/**
 * ```diff 围栏 → 一行一个分类，给聊天里的 diff 上色。
 *
 * 这里不解析 hunk 边界，也不重算增删行数：围栏里写的就是一份已经排好的 diff，
 * 读的人要的是「哪几行红了、哪几行绿了」。真正带行号、能折叠、能从两边取的 diff
 * 走源码管理面板那套 `UnifiedDiffView`（工具卡里也是它）。
 */

export type DiffFenceKind = "add" | "del" | "hunk" | "meta" | "context";

export type DiffFenceLine = { kind: DiffFenceKind; text: string };

/** `--- a/x` / `+++ b/x` 和 `diff --git` 这类是文件头，不是增删行。 */
const META = /^(diff --git |index |new file mode |deleted file mode |old mode |new mode |similarity index |rename (from|to) |Binary files )/;

/**
 * 顺序有讲究：`+++`/`---` 必须在 `+`/`-` 之前判，否则每个文件头都会被当成增删
 * 行；`@@` 单独一类，因为 hunk 头既不是内容也不是文件头。
 */
export function diffFenceLines(code: string): DiffFenceLine[] {
  return code.split("\n").map((text) => {
    if (META.test(text) || text.startsWith("+++") || text.startsWith("---")) return { kind: "meta", text };
    if (text.startsWith("@@")) return { kind: "hunk", text };
    if (text.startsWith("+")) return { kind: "add", text };
    if (text.startsWith("-")) return { kind: "del", text };
    return { kind: "context", text };
  });
}

/** Codex 那种「+12 −3」的概览；围栏里的行数就是它自己说的。 */
export function diffFenceStat(lines: readonly DiffFenceLine[]): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  for (const line of lines) {
    if (line.kind === "add") additions += 1;
    else if (line.kind === "del") deletions += 1;
  }
  return { additions, deletions };
}

/** 这份围栏该不该按 diff 渲染。 */
export function isDiffFence(language: string | undefined): boolean {
  const key = (language ?? "").toLowerCase();
  return key === "diff" || key === "patch";
}
