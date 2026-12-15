import { memo, useEffect, useMemo, useState } from "react";
import { normalizeProjectPath } from "../../lib/projects";
import { useWorkspace } from "../../lib/store";
import { useShell } from "../shell/shellStore";
import { ChevronRight, ExternalLink, Eye, FileDiff } from "../../shared/ui/icons";
import { buildFilePathMenuItems, openContextMenu } from "../../shared/ui/contextMenu";
import { checkpointTurnFileChanges, mergeTurnFileChanges, turnChangeTotals, turnFileChanges, turnFileKey, type TurnDiffFile } from "./turnChangeSummary";
import type { PiMessage, Tool } from "../../lib/protocol";
import { openTurnDiff } from "./turnDiffTab";
import { invoke } from "../../lib/native";

/** 列表里显示相对项目目录的路径（`src/App.tsx`），不在项目下的照旧全路径。 */
function displayPath(path: string, cwd: string) {
  const root = normalizeProjectPath(cwd).replace(/\/+$/, "");
  const normalized = normalizeProjectPath(path);
  return root && normalized.startsWith(`${root}/`) ? normalized.slice(root.length + 1) : path;
}

/**
 * 这一轮改了什么（`N 个文件改动 +X −Y`）。
 *
 * 居中贴在输入框正上方，默认收成紧凑单行胶囊；点开时向上展开相对路径文件列表，
 * 底部切换栏位置不变。点文件在右侧编辑面板打开「本轮改动」标签页；这一轮没碰文件就
 * 整块不渲染，不留空行。
 */
export const TurnChangesCard = memo(function TurnChangesCard({ items, tools, sessionId, sinceMs, running }: {
  items: readonly { id?: string; message: PiMessage }[];
  tools: Record<string, Tool>;
  sessionId?: string;
  sinceMs?: number;
  running?: boolean;
}) {
  const cwd = useWorkspace((state) => state.cwd);
  const runtimeTarget = useWorkspace((state) => state.runtimeTarget);
  const toolFiles = useMemo(() => turnFileChanges(items, tools), [items, tools]);
  const [checkpointFiles, setCheckpointFiles] = useState<TurnDiffFile[]>([]);
  const lastItemKey = items.at(-1)?.id ?? "";
  useEffect(() => {
    if (!sessionId || runtimeTarget === "mobile" || running) {
      if (!sessionId || runtimeTarget === "mobile") setCheckpointFiles([]);
      return;
    }
    let cancelled = false;
    void invoke<TurnDiffFile[]>("shadow_git_turn_changes", { sessionId, sinceMs: sinceMs ?? 0 })
      .then((files) => {
        if (!cancelled) setCheckpointFiles(Array.isArray(files) ? files : []);
      })
      .catch(() => {
        if (!cancelled) setCheckpointFiles([]);
      });
    return () => {
      cancelled = true;
    };
  }, [sessionId, sinceMs, running, lastItemKey, runtimeTarget]);
  const files = useMemo(
    () => mergeTurnFileChanges(checkpointTurnFileChanges(checkpointFiles), toolFiles, cwd),
    [checkpointFiles, toolFiles, cwd],
  );
  const totals = useMemo(() => turnChangeTotals(files), [files]);
  const [open, setOpen] = useState(false);

  if (!files.length) return null;
  const review = () => {
    const shell = useShell.getState();
    shell.setSessionSidebarOpen(true);
    shell.setSidebarTab("changes");
    shell.openWorkbenchPanel("inspector", { inspectorTab: "history" });
  };

  return (
    <div
      className="transcript-turn-changes mx-auto flex w-full max-w-4xl justify-center px-1.5 pb-1.5"
      data-turn-changes
      data-open={open ? "" : undefined}
    >
      <div
        className={`overflow-hidden rounded-lg border border-line bg-fill-weak backdrop-blur-sm ${
          open ? "w-full max-w-[420px]" : "w-fit max-w-full"
        }`}
      >
        {open ? (
          <ul className="max-h-52 overflow-y-auto overscroll-contain border-b border-line">
            {files.map((file) => (
              <li key={turnFileKey(file)} className="border-b border-line/70 last:border-b-0">
                <button
                  type="button"
                  title={`在右侧打开 ${file.path} 的本轮改动`}
                  onClick={() => openTurnDiff(file)}
                  onContextMenu={(event) => {
                    openContextMenu(event, {
                      label: "本轮改动文件操作",
                      width: 224,
                      items: [
                        {
                          label: "查看本轮改动 (Diff)",
                          icon: <FileDiff strokeWidth={1.75} />,
                          onSelect: () => openTurnDiff(file),
                        },
                        { type: "separator" },
                        ...buildFilePathMenuItems({
                          path: file.path,
                          cwd,
                          onOpen: () => useShell.getState().openFile(file.path, { pin: true }),
                        }),
                      ],
                    });
                  }}
                  className="group flex min-h-7 w-full min-w-0 items-center gap-2 px-2.5 text-left transition-colors duration-150 hover:bg-fill-strong"
                >
                  <span className="min-w-0 flex-1 truncate font-mono text-2xs text-ink-2 transition-colors duration-150 group-hover:text-ink-1">
                    {displayPath(file.path, cwd)}
                  </span>
                  <span className="shrink-0 font-mono text-2xs tabular-nums text-diff-add-fg">+{file.additions}</span>
                  <span className="shrink-0 font-mono text-2xs tabular-nums text-diff-del-fg">−{file.deletions}</span>
                  <ExternalLink
                    className="size-3 shrink-0 text-ink-3 opacity-0 transition-opacity duration-150 group-hover:opacity-100"
                    strokeWidth={1.75}
                  />
                </button>
              </li>
            ))}
          </ul>
        ) : null}
        <div className="flex h-7 items-center">
          <button
            type="button"
            aria-expanded={open}
            title={open ? "收起文件列表" : "展开文件列表"}
            onClick={() => setOpen((value) => !value)}
            className={`group flex h-7 min-w-0 items-center gap-1.5 px-2.5 text-left transition-colors duration-150 hover:bg-fill-strong ${
              open ? "flex-1" : ""
            }`}
          >
            <FileDiff className="size-3 shrink-0 text-ink-3" strokeWidth={1.75} />
            <span className="shrink-0 font-sans text-xs text-ink-1">{files.length} 个文件改动</span>
            <span className="shrink-0 font-sans text-xs tabular-nums text-diff-add-fg">+{totals.additions}</span>
            <span className="shrink-0 font-sans text-xs tabular-nums text-diff-del-fg">−{totals.deletions}</span>
            <ChevronRight
              className={`size-3 shrink-0 text-ink-3 transition-transform duration-150 ${open ? "ml-auto rotate-90" : "-rotate-90"}`}
              strokeWidth={1.75}
            />
          </button>
          <span aria-hidden className="h-3.5 w-px shrink-0 bg-line" />
          <button
            type="button"
            onClick={review}
            title="在源码管理的「变更」里查看"
            className="flex h-7 shrink-0 items-center gap-1 px-2 font-sans text-2xs text-ink-3 transition-colors duration-150 hover:bg-fill-strong hover:text-ink-1"
          >
            <Eye className="size-3" strokeWidth={1.75} />
            查看改动
          </button>
        </div>
      </div>
    </div>
  );
});
