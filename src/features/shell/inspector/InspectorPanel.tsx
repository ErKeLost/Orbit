import type { PointerEvent as ReactPointerEvent } from "react";
import { ARTIFACT_PREVIEW_DEFAULT_WIDTH, useActiveWorkspace, useShell, type InspectorTab } from "../shellStore";
import { currentShortcut, shortcutLabel } from "../../../lib/keybindings";
import { normalizeProjectPath } from "../../../lib/projects";
import { useWorkspace } from "../../../lib/store";
import { useDragResize } from "../../../shared/hooks/useDragResize";
import { GripVertical, X } from "../../../shared/ui/icons";
import { ResizeHandle } from "../chrome";
import { FileTree } from "../files/FileTree";
import { GitChangesPanel } from "../../source-control/ui/GitChangesPanel";
import { ArtifactReader } from "../../artifacts/ui/ArtifactReader";
import { useRootScope } from "../../../lib/active-root";
import { useGitHead } from "../../source-control/hooks/useGitHead";
import { GitHistoryGraph } from "../../source-control/ui/GitHistoryGraph";
import { useActiveTeamRoom } from "../../team/useActiveTeamRoom";
import { TeamMembersPanel } from "../../team/ui/TeamMembersPanel";
import { TeamArtifactsPanel, TeamTasksPanel } from "../../team/ui/TeamTasksPanel";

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
 * 独立产物预览面板：纳入统一 `WorkbenchLayout` 自由拖拽与分屏，不再覆盖顶替文件树栏。
 */
export function ArtifactPanel({
  showGrip = false,
  onPaneDragStart,
}: {
  showGrip?: boolean;
  onPaneDragStart?: (event: ReactPointerEvent<HTMLElement>) => void;
}) {
  const readingArtifact = useShell((state) => state.inspectorArtifact);
  const closeArtifact = useShell((state) => state.closeWorkbenchPanel);
  if (!readingArtifact) return null;
  return (
    <aside
      aria-label="产物"
      data-artifact-panel=""
      className="body-glass relative flex h-full w-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
    >
      <ArtifactReader
        id={readingArtifact}
        embedded
        showGrip={showGrip}
        onPaneDragStart={onPaneDragStart}
        onClose={() => closeArtifact("artifact")}
      />
    </aside>
  );
}

/**
 * 项目检视栏（文件树 + 变更/提交历史）：
 * 在统一 `WorkbenchLayout` 中以 `embedded` 模式常驻挂载（收起时仅 `hidden`，保留滚动位置与展开目录），
 * 支持抓着顶栏把手拖到工作台任意上 / 下 / 左 / 右分屏位置。
 */
export function InspectorPanel({
  visible = true,
  online,
  embedded = false,
  showGrip = false,
  onPaneDragStart,
}: {
  visible?: boolean;
  online: boolean;
  embedded?: boolean;
  showGrip?: boolean;
  onPaneDragStart?: (event: ReactPointerEvent<HTMLElement>) => void;
}) {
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
  const terminalOpen = useShell((state) => state.terminalOpen);
  const teamRoom = useActiveTeamRoom();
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

  const project = cwd && (!homeDir || normalizeProjectPath(cwd) !== normalizeProjectPath(homeDir)) ? cwd : "";
  // 文件树 / 变更 / 历史都跟着工作区选中的那颗 root 走：在 composer 里点一下
  // 另一颗目录，右栏整栏换过去，而不是永远盯着主目录。
  const { active: root } = useRootScope(project);
  const shown = visible && open;
  // 徽章和顶栏的 chip 共用一份轮询：同一个 checkout 只有一个 git 进程。
  const index = useGitHead(root, shown && Boolean(root) && online);
  const changed = index?.files.length ?? 0;

  const resize = useDragResize({
    direction: "left",
    min: WIDTH_MIN,
    max: () => WIDTH_MAX,
    defaultWidth: WIDTH_DEFAULT,
    initial: width,
    onCommit: setWidth,
  });

  if (!embedded) {
    if (!shown) return null;
    if (readingArtifact) return <ArtifactPreview id={readingArtifact} onClose={() => setReadingArtifact(null)} />;
  }

  const effectiveTab: InspectorTab = teamRoom
    ? tab
    : tab === "history"
      ? "history"
      : "explorer";

  const items: { id: InspectorTab; label: string }[] = teamRoom
    ? [
        { id: "members", label: "成员" },
        { id: "tasks", label: "任务" },
        { id: "artifacts", label: "产物" },
        { id: "explorer", label: "文件" },
      ]
    : [
        { id: "explorer", label: "文件" },
        { id: "history", label: "历史" },
      ];

  return (
    <aside
      ref={embedded ? undefined : resize.setPaneRef}
      aria-label="项目检视栏"
      data-inspector-panel=""
      hidden={embedded ? !shown : undefined}
      className={
        embedded
          ? `relative flex h-full w-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden ${teamRoom ? "bg-[var(--team-sidebar)]" : "body-glass"}`
          : `relative flex h-full min-h-0 shrink-0 flex-col border-l border-stroke ${teamRoom ? "bg-[var(--team-sidebar)]" : "body-glass"}`
      }
    >
      {embedded ? null : (
        <ResizeHandle
          side="left"
          label="调整检视栏宽度"
          dragging={resize.dragging}
          onPointerDown={resize.onPointerDown}
          onDoubleClick={resize.onDoubleClick}
        />
      )}
      <div
        role="tablist"
        aria-label="项目"
        data-window-controls-pad={!embedded ? "" : undefined}
        className={`flex h-9 shrink-0 select-none items-center gap-1 border-b px-2 ${
          teamRoom ? "border-[var(--team-border)] bg-[var(--team-sidebar)]" : "border-stroke"
        } ${onPaneDragStart ? "cursor-grab touch-none active:cursor-grabbing" : ""}`}
        onPointerDown={(event) => {
          if (event.button !== 0 || !onPaneDragStart) return;
          if ((event.target as HTMLElement | null)?.closest("[data-no-drag]")) return;
          onPaneDragStart(event);
        }}
      >
        {showGrip && onPaneDragStart ? (
          <GripVertical className="size-3.5 shrink-0 text-ink-3" strokeWidth={1.75} />
        ) : null}
        {items.map((item) => {
          const active =
            item.id === "explorer" && teamRoom
              ? effectiveTab === "explorer" || effectiveTab === "history"
              : effectiveTab === item.id;
          const badge = item.id === "explorer" && changed > 0 ? changed : 0;
          return (
            <button
              key={item.id}
              type="button"
              role="tab"
              data-no-drag
              aria-selected={active}
              data-tauri-drag-region="false"
              title={item.id === "explorer" && changed > 0 ? `${changed} 个文件有变更` : undefined}
              onClick={() => {
                // 再点一次当前分段就收起这一栏，和侧栏的开关手感一致。
                if (active && !(item.id === "explorer" && teamRoom && effectiveTab === "history")) {
                  setOpen(false);
                } else {
                  setTab(item.id);
                }
              }}
              className={`flex h-6 min-w-0 flex-1 items-center justify-center gap-1 self-center rounded-md px-2 text-xs leading-none ${
                active
                  ? teamRoom
                    ? "bg-[var(--team-canvas)] font-semibold text-[var(--team-ink)] ring-1 ring-[var(--team-border)]"
                    : "bg-selection text-ink-1"
                  : "text-ink-3 hover:bg-fill hover:text-ink-1"
              }`}
            >
              <span className="block truncate leading-label">{item.label}</span>
              {badge > 0 ? (
                <span className="shrink-0 text-2xs font-medium tabular-nums text-accent">+{badge}</span>
              ) : null}
            </button>
          );
        })}
        {teamRoom ? (
          <button
            type="button"
            data-no-drag
            data-tauri-drag-region="false"
            onClick={() => useShell.getState().toggleWorkbenchPanel("terminal")}
            className={`flex h-6 min-w-0 flex-1 items-center justify-center rounded-md px-2 text-xs leading-none ${
              terminalOpen
                ? "bg-[var(--team-canvas)] font-semibold text-[var(--team-ink)] ring-1 ring-[var(--team-border)]"
                : "text-ink-3 hover:bg-fill hover:text-ink-1"
            }`}
          >
            <span className="block truncate leading-label">终端</span>
          </button>
        ) : null}
        {embedded ? (
          <button
            type="button"
            data-no-drag
            title={`收起检视栏 (${shortcutLabel(currentShortcut("Panel: Toggle Inspector"))})`}
            aria-label="收起检视栏"
            onClick={() => setOpen(false)}
            className="grid size-6.5 shrink-0 place-items-center rounded-md text-ink-3 hover:bg-fill-strong hover:text-ink-1"
          >
            <X className="size-3.5" strokeWidth={1.75} />
          </button>
        ) : null}
      </div>

      {teamRoom && effectiveTab === "members" ? <TeamMembersPanel room={teamRoom} /> : null}
      {teamRoom && effectiveTab === "tasks" ? <TeamTasksPanel room={teamRoom} /> : null}
      {teamRoom && effectiveTab === "artifacts" ? (
        <TeamArtifactsPanel projectCwd={teamRoom.projectCwd} />
      ) : null}

      {teamRoom && (effectiveTab === "explorer" || effectiveTab === "history") ? (
        <div className="flex shrink-0 items-center gap-1 border-b border-[var(--team-border)] px-2.5 py-1.5">
          <button
            type="button"
            onClick={() => setTab("explorer")}
            className={`rounded-[5px] px-2 py-0.5 text-[11px] font-medium ${
              effectiveTab === "explorer"
                ? "bg-[var(--team-canvas)] text-[var(--team-ink)] ring-1 ring-[var(--team-border)]"
                : "text-[var(--team-muted)]"
            }`}
          >
            文件树
          </button>
          <button
            type="button"
            onClick={() => setTab("history")}
            className={`rounded-[5px] px-2 py-0.5 text-[11px] font-medium ${
              effectiveTab === "history"
                ? "bg-[var(--team-canvas)] text-[var(--team-ink)] ring-1 ring-[var(--team-border)]"
                : "text-[var(--team-muted)]"
            }`}
          >
            Git 变更与历史
          </button>
        </div>
      ) : null}

      <div className={`flex min-h-0 flex-1 flex-col overflow-hidden ${effectiveTab === "explorer" ? "" : "hidden"}`}>
        {root ? (
          <FileTree key={root} cwd={root} activeFile={activeFile} visible={shown && effectiveTab === "explorer"} />
        ) : (
          <p className="px-3 py-2 text-xs text-ink-3">没有项目文件夹</p>
        )}
      </div>

      <div className={`flex min-h-0 flex-1 flex-col overflow-hidden ${effectiveTab === "history" ? "" : "hidden"}`}>
        {project ? (
          <>
            {/* 变更在历史上面：提交框、待提交文件的暂存/取消，和下面的提交历史
                是同一件事的两端——写一次提交，它立刻出现在下面那条时间线上。 */}
            <div className="flex max-h-[58%] min-h-0 shrink-0 flex-col overflow-hidden border-b border-stroke">
              <GitChangesPanel
                cwd={root}
                enabled={shown && effectiveTab === "history" && online}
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
                enabled={shown && effectiveTab === "history" && online}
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
