import { ARTIFACT_PREVIEW_DEFAULT_WIDTH, useActiveWorkspace, useShell, type InspectorTab } from "../shellStore";
import { useWorkspace } from "../../../lib/store";
import { useDragResize } from "../../../shared/hooks/useDragResize";
import { ResizeHandle } from "../chrome";
import { FileTree } from "../files/FileTree";
import { GitChangesPanel } from "../../source-control/ui/GitChangesPanel";
import { ArtifactReader } from "../../artifacts/ui/ArtifactReader";
import { useRootScope } from "../../../lib/active-root";
import { useGitHead } from "../../source-control/hooks/useGitHead";
import { GitHistoryGraph } from "../../source-control/ui/GitHistoryGraph";

const WIDTH_MIN = 200;
const WIDTH_MAX = 420;
const WIDTH_DEFAULT = 260;
const ARTIFACT_WIDTH_MIN = 280;
const ARTIFACT_MAX_VIEWPORT_SHARE = 70;
const WORKSPACE_WIDTH_RESERVED = 520;
const artifactMaxWidth = () => Math.max(ARTIFACT_WIDTH_MIN, Math.min(
  Math.floor(window.innerWidth * ARTIFACT_MAX_VIEWPORT_SHARE / 100),
  window.innerWidth - WORKSPACE_WIDTH_RESERVED,
));

function ArtifactPreview({ id, onClose }: { id: string; onClose: () => void }) {
  const width = useShell((state) => state.artifactPreviewWidth);
  const setWidth = useShell((state) => state.setArtifactPreviewWidth);
  const resize = useDragResize({
    direction: "left",
    min: ARTIFACT_WIDTH_MIN,
    max: artifactMaxWidth,
    defaultWidth: ARTIFACT_PREVIEW_DEFAULT_WIDTH,
    initial: width,
    onCommit: setWidth,
  });

  return (
    <aside
      ref={resize.setPaneRef}
      aria-label="产物"
      className={`body-glass relative flex h-full min-h-0 min-w-0 shrink-0 flex-col border-l border-stroke ${
        resize.dragging ? "[&_iframe]:pointer-events-none" : ""
      }`}
      style={{
        maxWidth: `clamp(${ARTIFACT_WIDTH_MIN}px, calc(100vw - ${WORKSPACE_WIDTH_RESERVED}px), ${ARTIFACT_MAX_VIEWPORT_SHARE}vw)`,
      }}
    >
      <ResizeHandle
        side="left"
        label="调整产物预览宽度"
        dragging={resize.dragging}
        onPointerDown={resize.onPointerDown}
        onDoubleClick={resize.onDoubleClick}
      />
      <ArtifactReader id={id} onClose={onClose} />
    </aside>
  );
}

/**
 * 右侧检视栏（monocode 新布局的右栏）：文件和历史共用一栏，分段切换。
 *
 * 两个分段各自都是一个完整的工作面，不是「附加信息」：文件树和提交历史
 * 原来分别挤在左侧会话栏的「文件 / 变更」标签里，而它们在读代码时是**一直
 * 想看着**的东西，和会话列表抢同一块屏幕才是最挤的。分出来之后左侧只剩会话，
 * 右侧只剩项目状态。
 *
 * 这一栏属于窗口而不属于工作区：它看的是这个项目，切会话、切 pane 不该让它
 * 消失或重挂。
 */
export function InspectorPanel({ visible, online }: { visible: boolean; online: boolean }) {
  const cwd = useWorkspace((state) => state.cwd);
  const homeDir = useWorkspace((state) => state.homeDir);
  const tab = useShell((state) => state.inspectorTab);
  const setTab = useShell((state) => state.setInspectorTab);
  const open = useShell((state) => state.inspectorOpen);
  const setOpen = useShell((state) => state.setInspectorOpen);
  const width = useShell((state) => state.inspectorWidth);
  const setWidth = useShell((state) => state.setInspectorWidth);
  const openFile = useShell((state) => state.openFile);
  const readingArtifact = useShell((state) => state.inspectorArtifact);
  const setReadingArtifact = useShell((state) => state.setInspectorArtifact);
  // 历史里正在看的那个 commit：它可能是在别处（左栏「变更」、搜索、命令面板）
  // 打开的，所以从打开的文件反推，而不是各自记一份选中状态。
  const activeFile = useActiveWorkspace((workspace) => {
    const pane = workspace.panes[workspace.activePane];
    if (pane) return pane.activeFile;
    // With a single editor, its current file is still visible while chatting.
    const editors = Object.values(workspace.panes);
    return editors.length === 1 ? editors[0].activeFile : null;
  });
  const openCommit = activeFile?.startsWith("commit:") ? activeFile.slice("commit:".length) : undefined;

  const project = cwd && cwd !== homeDir ? cwd : "";
  // 文件树 / 变更 / 历史都跟着工作区选中的那颗 root 走：在 composer 里点一下
  // 另一颗目录，右栏整栏换过去，而不是永远盯着主目录。
  const { active: root } = useRootScope(project);
  // 徽章和顶栏的 chip 共用一份轮询：同一个 checkout 只有一个 git 进程。
  const index = useGitHead(root, open && Boolean(root) && online);
  const changed = index?.files.length ?? 0;

  const resize = useDragResize({
    direction: "left",
    min: WIDTH_MIN,
    max: () => WIDTH_MAX,
    defaultWidth: WIDTH_DEFAULT,
    initial: width,
    onCommit: setWidth,
  });

  if (!visible || !open) return null;

  // 对话里的产物卡片点了过来：这一栏先当读者页用，关掉回到分段。
  if (readingArtifact) return <ArtifactPreview id={readingArtifact} onClose={() => setReadingArtifact(null)} />;

  const items: { id: InspectorTab; label: string }[] = [
    { id: "explorer", label: "文件" },
    { id: "history", label: "历史" },
  ];

  return (
    <aside
      ref={resize.setPaneRef}
      aria-label="项目检视栏"
      className="body-glass relative flex h-full min-h-0 shrink-0 flex-col border-l border-stroke"
    >
      <ResizeHandle
        side="left"
        label="调整检视栏宽度"
        dragging={resize.dragging}
        onPointerDown={resize.onPointerDown}
        onDoubleClick={resize.onDoubleClick}
      />
      <div
        role="tablist"
        aria-label="项目"
        className="flex h-9 shrink-0 items-center gap-px border-b border-stroke px-2"
      >
        {items.map((item) => {
          const active = tab === item.id;
          const badge = item.id === "explorer" && changed > 0 ? changed : 0;
          return (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={active}
              data-tauri-drag-region="false"
              title={item.id === "explorer" && changed > 0 ? `${changed} 个文件有变更` : undefined}
              onClick={() => {
                // 再点一次当前分段就收起这一栏，和侧栏的开关手感一致。
                if (active) setOpen(false);
                else setTab(item.id);
              }}
              className={`flex h-6 min-w-0 flex-1 items-center justify-center gap-1 self-center rounded-md px-2 text-xs leading-none ${
                active ? "bg-selection text-ink-1" : "text-ink-3 hover:bg-fill hover:text-ink-1"
              }`}
            >
              <span className="block truncate leading-label">{item.label}</span>
              {badge > 0 ? (
                <span className="shrink-0 text-2xs font-medium tabular-nums text-accent">+{badge}</span>
              ) : null}
            </button>
          );
        })}
      </div>

      <div className={`flex min-h-0 flex-1 flex-col overflow-hidden ${tab === "explorer" ? "" : "hidden"}`}>
        {root ? (
          <FileTree key={root} cwd={root} activeFile={activeFile} visible={visible && tab === "explorer"} />
        ) : (
          <p className="px-3 py-2 text-xs text-ink-3">没有项目文件夹</p>
        )}
      </div>

      <div className={`flex min-h-0 flex-1 flex-col overflow-hidden ${tab === "history" ? "" : "hidden"}`}>
        {project ? (
          <>
            {/* 变更在历史上面：提交框、待提交文件的暂存/取消，和下面的提交历史
                是同一件事的两端——写一次提交，它立刻出现在下面那条时间线上。 */}
            <div className="flex max-h-[58%] min-h-0 shrink-0 flex-col overflow-hidden border-b border-stroke">
              <GitChangesPanel
                cwd={root}
                enabled={visible && tab === "history" && online}
                onOpenFile={(path, kind, pin) => openFile(path, { pin: pin ?? true, diff: kind })}
                onOpenAllChanges={(kind) =>
                  openFile(`changes:${kind}`, {
                    pin: true,
                    diff: kind,
                    changes: true,
                    name: kind === "staged" ? "已暂存的变更" : "未暂存的变更",
                  })
                }
              />
            </div>
            <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
              <GitHistoryGraph
                key={root}
                cwd={root}
                enabled={visible && tab === "history" && online}
                expanded
                headerless
                selectedSha={openCommit}
                onToggleExpanded={() => setTab("explorer")}
                onOpenCommit={(commit, pin) => {
                  openFile(`commit:${commit.sha}`, {
                    pin: pin ?? true,
                    commit: { sha: commit.sha, shortSha: commit.shortSha, subject: commit.subject },
                    name: commit.subject,
                  });
                }}
              />
            </div>
          </>
        ) : (
          <p className="px-3 py-2 text-xs text-ink-3">没有项目文件夹</p>
        )}
      </div>
    </aside>
  );
}
