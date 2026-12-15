import type { Change } from "../../lib/changes";
import { collectChanges } from "../../lib/changes";
import { buildUnifiedFile } from "../source-control/model/unifiedDiff";
import { parsePrPatch } from "../source-control/model/prDiff";

/**
 * 「本轮改了什么」——挂在会话末尾的那张汇总卡。
 *
 * 工具卡里已经有每一次 edit/write 的 diff，但那是逐次调用、默认折叠的；一轮下来
 * 想知道「一共动了几个文件、各几行」得自己数。这里把**当前这一轮**（最后一条用户
 * 消息之后）的工具改动收拢：同一个文件被改多次合成一行，行数相加，展开时把每次的
 * diff 依次排出来。
 *
 * 只统计真的改了文件的调用。命令输出里夹带的 patch（`command-output.diff`）和
 * 认不出路径的改动不算：那不是用户要 review 的对象。
 */

type TurnFileChange = {
  path: string;
  additions: number;
  deletions: number;
  changes: Change[];
};

export type TurnDiffFile = { path: string; additions: number; deletions: number; patch: string };

/** 工具卡里的合成名字，不是文件。 */
const SYNTHETIC = new Set(["command-output.diff", "修改文件", "terminal-output.log", "command.sh"]);

function changeCounts(change: Change): { additions: number; deletions: number } {
  if (change.kind === "patch") {
    const files = parsePrPatch(change.patch);
    if (files.length) return {
      additions: files.reduce((sum, file) => sum + file.additions, 0),
      deletions: files.reduce((sum, file) => sum + file.deletions, 0),
    };
    return { additions: 0, deletions: 0 };
  }
  if (change.kind === "snippet") {
    const built = buildUnifiedFile(change.before, change.after);
    return { additions: built.additions, deletions: built.deletions };
  }
  // `file` 是读取/命令输出，不是变更。
  return { additions: 0, deletions: 0 };
}

/** 这些消息里所有工具调用的 id。 */
function toolIds(messages: readonly { message?: { content?: unknown; role?: string } }[]): Set<string> {
  const ids = new Set<string>();
  for (const item of messages) {
    const content = item.message?.content;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (!part || typeof part !== "object" || (part as { type?: string }).type !== "toolCall") continue;
      const id = (part as { id?: string }).id;
      if (id) ids.add(id);
    }
  }
  return ids;
}

/**
 * 一轮的改动。`messages` 就是这一轮自己的消息（assistant turn 的 items）：
 * 历史里的每一轮都按自己的消息算，谁也不会显示成「最后一轮」的改动。
 */
export function turnFileChanges(
  messages: readonly { message?: { content?: unknown; role?: string } }[],
  tools: Record<string, { details?: unknown } | undefined>,
): TurnFileChange[] {
  const ids = toolIds(messages);
  if (!ids.size) return [];
  const byPath = new Map<string, TurnFileChange>();
  for (const { id, change } of collectChanges(messages as never, tools as never)) {
    if (!ids.has(id)) continue;
    // A blocked/failed edit/write never changed the file; do not paint its
    // requested old/new text as a successful diff.
    if ((tools[id] as { isError?: boolean } | undefined)?.isError) continue;
    const path = change.name.trim();
    if (!path || SYNTHETIC.has(path) || change.kind === "file") continue;
    const row = byPath.get(path) ?? { path, additions: 0, deletions: 0, changes: [] };
    const counts = changeCounts(change);
    // 空 diff 的写入（内容没变）不该在卡上占一行。
    if (counts.additions === 0 && counts.deletions === 0 && row.changes.length === 0) continue;
    row.additions += counts.additions;
    row.deletions += counts.deletions;
    row.changes.push(change);
    byPath.set(path, row);
  }
  return [...byPath.values()];
}

export function turnChangeTotals(files: readonly TurnFileChange[]): { additions: number; deletions: number } {
  return files.reduce(
    (sum, file) => ({ additions: sum.additions + file.additions, deletions: sum.deletions + file.deletions }),
    { additions: 0, deletions: 0 },
  );
}

/** 展开/收起用的稳定键：路径 + 改动次数，文件被再改一次时行会重新折叠。 */
export function turnFileKey(file: TurnFileChange): string {
  return `${file.path}\u0000${file.changes.length}\u0000${file.additions}\u0000${file.deletions}`;
}


function absoluteKey(path: string, cwd: string): string {
  const normalized = path.replace(/\\/g, "/").replace(/\/+$/, "");
  const base = cwd.replace(/\\/g, "/").replace(/\/+$/, "");
  if (normalized.startsWith("/") || /^[A-Za-z]:\//.test(normalized)) return normalized.toLowerCase();
  return `${base}/${normalized}`.toLowerCase();
}

/** Shadow checkpoint tree diff → the same card model used for tool-derived changes. */
export function checkpointTurnFileChanges(files: readonly TurnDiffFile[]): TurnFileChange[] {
  return files.map((file) => ({
    path: file.path,
    additions: file.additions,
    deletions: file.deletions,
    changes: file.patch ? [{ kind: "patch", patch: file.patch, name: file.path }] : [],
  }));
}

/** Checkpoint diff is authoritative; keep tool-derived rows only for files the checkpoint never saw (e.g. ignored). */
export function mergeTurnFileChanges(
  checkpoint: readonly TurnFileChange[],
  tool: readonly TurnFileChange[],
  cwd: string,
): TurnFileChange[] {
  if (!checkpoint.length) return [...tool];
  const seen = new Set(checkpoint.map((file) => absoluteKey(file.path, cwd)));
  return [...checkpoint, ...tool.filter((file) => !seen.has(absoluteKey(file.path, cwd)))];
}
