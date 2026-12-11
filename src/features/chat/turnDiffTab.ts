import type { Change } from "../../lib/changes";
import { useShell } from "../shell/shellStore";

/**
 * 会话末尾「这一轮改了什么」卡片的行点开的是右边编辑面板里的一个标签页，
 * 不是卡片里的行内展开。标签页里放的是**那一刻的快照**：一轮的改动是当时的事实，
 * 下一轮开始后卡片换成新的，文件之后被 commit / 继续改，标签页里这份都不该跟着变。
 *
 * 快照只在内存里（shell store 不持久化编辑面板）；万一面板是从别处恢复的、
 * 快照找不到，`TurnDiffView` 会退回到这个文件当前的工作区差异。
 */
type TurnDiffSnapshot = { path: string; additions: number; deletions: number; changes: Change[] };

const snapshots = new Map<string, TurnDiffSnapshot>();
let sequence = 0;

/** 在右侧编辑面板里打开这一轮对这个文件的改动。没有编辑面板时就地分出一个。 */
export function openTurnDiff(snapshot: TurnDiffSnapshot) {
  const key = `turn:${++sequence}`;
  snapshots.set(key, snapshot);
  useShell.getState().openFile(snapshot.path, { turn: key });
}

export function turnDiffSnapshot(key: string): TurnDiffSnapshot | undefined {
  return snapshots.get(key) ?? undefined;
}
