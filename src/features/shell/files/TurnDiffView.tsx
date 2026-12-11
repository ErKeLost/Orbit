import { CodeChange } from "../../../components/LazyCodeChange";
import { useLockOverscroll } from "../../../shared/hooks/useLockOverscroll";
import { FileDiff } from "../../../shared/ui/icons";
import { turnDiffSnapshot } from "../../chat/turnDiffTab";
import { useShell } from "../shellStore";

/**
 * 编辑面板里的「本轮改动」标签页：会话末尾那张卡的某一行点开后落到这里。
 *
 * 画的是打开时拍的快照（`turnDiffTab`），和工具卡、源码管理面板同一个
 * `UnifiedDiffView`——不另画一套。一轮里同一个文件被改了几次，就依次排几段；
 * 整个面板是一个滚动根，不在每段里再套滚动条。
 */
export function TurnDiffView({ path, relative, turn }: { path: string; relative: string; turn: string }) {
  const snapshot = turnDiffSnapshot(turn);
  const openFile = useShell((state) => state.openFile);
  const lockOverscroll = useLockOverscroll<HTMLDivElement>();
  // 快照是当时的事实；想看这个文件现在相对 Git 的样子，另开工作区差异。
  const workingTree = () => openFile(path, { diff: "unstaged" });

  if (!snapshot) {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 px-6 text-center">
        <p className="text-xs text-ink-3">这一轮的改动记录已经不在了（应用重载过）。</p>
        <button
          type="button"
          onClick={workingTree}
          className="rounded-md border border-stroke px-2 py-1 text-xs text-ink-2 transition-colors duration-150 hover:bg-fill-strong hover:text-ink-1"
        >
          看这个文件现在的工作区差异
        </button>
      </div>
    );
  }

  const several = snapshot.changes.length > 1;
  return (
    <div className="flex min-h-0 flex-1 flex-col" data-turn-diff-view>
      <div className="flex h-9 shrink-0 items-center gap-2 border-b border-stroke px-3">
        <FileDiff className="size-3.5 shrink-0 text-ink-3" strokeWidth={1.75} />
        <span className="min-w-0 flex-1 truncate font-mono text-xs text-ink-1" title={path}>{relative}</span>
        <span className="shrink-0 font-mono text-xs tabular-nums text-diff-add-fg">+{snapshot.additions}</span>
        <span className="shrink-0 font-mono text-xs tabular-nums text-diff-del-fg">−{snapshot.deletions}</span>
        <span className="shrink-0 font-sans text-2xs text-ink-3">本轮改动</span>
        <button
          type="button"
          onClick={workingTree}
          title="把这个标签页换成该文件现在相对 Git 的工作区差异（想回来再从卡片点一次）"
          className="shrink-0 rounded-md px-1.5 py-1 font-sans text-xs text-ink-3 transition-colors duration-150 hover:bg-fill-strong hover:text-ink-1"
        >
          工作区差异
        </button>
      </div>
      <div ref={lockOverscroll} className="file-view flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain">
        {snapshot.changes.map((change, index) => (
          <div key={index} className={several ? "border-b border-stroke pb-2 last:border-b-0" : "pb-2"}>
            {several ? (
              <div className="px-3 pt-2 font-sans text-2xs text-ink-3">第 {index + 1} 次改动 · 共 {snapshot.changes.length} 次</div>
            ) : null}
            <CodeChange change={change} />
          </div>
        ))}
      </div>
    </div>
  );
}
