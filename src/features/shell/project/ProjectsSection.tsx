import { useMemo, type MouseEvent as ReactMouseEvent } from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import {
  derivedProjectColor,
  normalizeProjectPath,
  projectColor,
  projectRoots,
  type Project,
} from "../../../lib/projects";
import { useAnimatedReorder } from "../../../shared/hooks/useAnimatedReorder";
import { ParallaxImage } from "../../../shared/ui/ParallaxImage";
import { Folder, FolderOpen, FolderPlus, MessageSquare, MoreHorizontal } from "../../../shared/ui/icons";
import { SectionHeader } from "./SectionHeader";
import { TerminalSpinner } from "../TerminalSpinner";

/**
 * 侧栏的「项目」段：一列可以点着切过去的项目，也是切项目的唯一入口
 * （顶部曾经还有一行项目标题菜单，现在已去掉）。
 *
 * 行内还能拖动排序、右键改名字 / Logo / 目录 / 归档。
 */

type SortableApi = ReturnType<typeof useAnimatedReorder>;

/**
 * No projects yet: one dashed tile holding a folder-plus, no sentence.
 *
 * The label was noise — a rail that says "还没有项目" in text is asking the
 * reader to interpret instead of act. The icon is the action itself when a
 * picker is available, and a quiet placeholder when it is not (a phone, where
 * the picker lives on the desktop). Centered in the section, not stretched
 * through the leftover rail — that gap was pushing 会话 to the bottom.
 */
function EmptyProjects({ onAdd }: { onAdd?: () => void }) {
  const tile =
    "grid size-12 place-items-center rounded-lg border border-dashed border-line-strong text-ink-3 transition-[border-color,background-color,color] duration-150";
  return (
    <div className="flex justify-center px-2 py-2">
      {onAdd ? (
        <button
          type="button"
          title="打开文件夹"
          aria-label="打开文件夹"
          onClick={onAdd}
          className={`${tile} hover:border-accent/50 hover:bg-hover hover:text-ink-1`}
        >
          <FolderPlus className="size-6" strokeWidth={1.75} />
        </button>
      ) : (
        <div className={tile} aria-hidden>
          <FolderPlus className="size-6" strokeWidth={1.75} />
        </div>
      )}
    </div>
  );
}

/**
 * 项目段里的一行：点一下切过去，右键改名字 / Logo / roots，按住拖动排序。
 *
 * 一个项目可能有多个 root，行尾的角标只报个数，全部路径放在 title 里——行高只有
 * 28px，塞不下第二条路径，硬塞就是把名字也挤断。
 */
function ProjectRow({
  project,
  selected,
  busy,
  canDrag,
  sortable,
  onSelect,
  onOpenMenu,
}: {
  project: Project;
  selected: boolean;
  busy: boolean;
  canDrag: boolean;
  sortable: SortableApi;
  onSelect: (path: string) => void;
  onOpenMenu: (project: Project, x: number, y: number) => void;
}) {
  const roots = projectRoots(project);
  const color = projectColor(project) ?? derivedProjectColor(project.path);
  const title = roots.length > 1 ? `${project.name}\n${roots.join("\n")}` : `${project.name}\n${project.path}`;
  return (
    <div
      ref={(node) => sortable.setItemRef(project.path, node)}
      data-selected={selected || undefined}
      data-project-row={project.path}
      data-project-roots={roots.length}
      className={`reorder-item group relative flex h-8 cursor-default touch-none select-none items-center rounded-control border transition-[background-color,border-color,color] duration-150 ${
        selected
          ? "border-active-line bg-active font-medium text-ink-1"
          : "border-transparent text-ink-2 hover:bg-hover hover:text-ink-1"
      }`}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        if ((event.target as HTMLElement | null)?.closest("[data-no-drag]")) return;
        if (canDrag) sortable.onItemPointerDown(project.path, event);
      }}
      onClick={(event) => {
        if ((event.target as HTMLElement | null)?.closest("[data-no-drag]")) return;
        if (sortable.consumeClick()) return;
        onSelect(project.path);
      }}
      onContextMenu={(event: ReactMouseEvent) => {
        event.preventDefault();
        onOpenMenu(project, event.clientX, event.clientY);
      }}
    >
      <button
        type="button"
        title={title}
        aria-label={project.name}
        aria-current={selected ? "true" : undefined}
        className="flex h-full min-w-0 flex-1 cursor-default items-center gap-2 pl-2 pr-7 text-left"
      >
        {/* Logo 优先，否则文件夹（选中 = 打开态），颜色按项目派生。 */}
        {project.logoPath ? (
          <ParallaxImage deferUntilHover src={convertFileSrc(project.logoPath)} alt="" className="size-4 shrink-0 rounded object-cover" />
        ) : (
          <span className="shrink-0" style={{ color }}>
            {selected ? (
              <FolderOpen className="size-4 opacity-70" strokeWidth={1.75} aria-hidden />
            ) : (
              <Folder className="size-4 opacity-70" strokeWidth={1.75} aria-hidden />
            )}
          </span>
        )}
        <span className={`min-w-0 flex-1 truncate text-ui leading-tight ${selected ? "font-medium" : ""}`}>{project.name}</span>
        {busy ? <TerminalSpinner className="text-accent group-hover:hidden" /> : null}
      </button>
      <button
        type="button"
        data-no-drag
        title="项目选项"
        aria-label={`${project.name} 项目选项`}
        aria-haspopup="menu"
        onClick={(event) => {
          event.stopPropagation();
          onOpenMenu(project, event.clientX, event.clientY);
        }}
        className="absolute right-1 top-1/2 hidden size-6 -translate-y-1/2 place-items-center rounded-keycap text-ink-3 transition-[background-color,color] duration-120 hover:bg-hover-strong hover:text-ink-1 group-hover:grid group-data-[selected]:grid"
      >
        <MoreHorizontal className="size-4" strokeWidth={1.75} />
      </button>
    </div>
  );
}

export function ProjectsSection({
  projects,
  currentPath,
  busyPath,
  runningPaths = [],
  onSelect,
  onOpenMenu,
  onReorder,
  onAdd,
  onHome,
}: {
  /** 已注册、未归档、已按置顶排好序的项目。 */
  projects: Project[];
  /** 当前项目；首页（不在任何项目里）时不给，于是没有一行是选中的。 */
  currentPath?: string;
  /** 正在切过去的那个项目：行尾转圈。 */
  busyPath?: string;
  /** 有会话正在跑的项目：同样转圈，切走之前就知道它还活着。 */
  runningPaths?: string[];
  onSelect: (path: string) => void;
  onOpenMenu: (project: Project, x: number, y: number) => void;
  onReorder: (paths: string[]) => void;
  onAdd?: () => void;
  onHome?: () => void;
}) {
  const paths = useMemo(() => projects.map((project) => project.path), [projects]);
  const sortable = useAnimatedReorder(paths, (ids) => onReorder(ids), "y");
  const running = useMemo(() => new Set(runningPaths), [runningPaths]);
  return (
    <section
      aria-label="项目"
      className="mb-2 shrink-0"
    >
      <SectionHeader
        label="项目"
        onAdd={onAdd}
        extraItem={onHome ? { label: "不在文件夹里工作", icon: <MessageSquare strokeWidth={1.75} />, onClick: onHome } : undefined}
      />
      {projects.length === 0 ? <EmptyProjects onAdd={onAdd} /> : null}
      <div role="list" aria-label="项目列表" className="flex flex-col gap-px px-2">
        {projects.map((project) => (
          <ProjectRow
            key={project.path}
            project={project}
            selected={currentPath ? normalizeProjectPath(project.path) === normalizeProjectPath(currentPath) : false}
            busy={busyPath === project.path || running.has(project.path)}
            canDrag={projects.length > 1}
            sortable={sortable}
            onSelect={onSelect}
            onOpenMenu={onOpenMenu}
          />
        ))}
      </div>
    </section>
  );
}
