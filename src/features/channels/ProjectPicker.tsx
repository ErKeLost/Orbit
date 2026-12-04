import { useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { Select } from "../../shared/ui/controls";
import { FolderPlus } from "../../shared/ui/icons";
import { activeProjects, normalizeProjectPath, projectFromSelection, projectRoots, useProjects } from "../../lib/projects";
import { desktopRuntime, report } from "../../lib/rpc";
import { toast } from "../../shared/ui/toast";

const OPEN_FOLDER = "__open_folder__";

/**
 * 选一个项目：和侧栏「项目」那一栏同一个口径——从 Orbit 的项目列表里选，或者「打开文件夹…」
 * 现场加一个（加进项目列表，多选时第一个是主目录、其余是附加 root）。钉钉的群、抖音的作品
 * 绑定项目都用它；不在列表里的旧值也会显示出来，不会被吞掉。
 */
export function ProjectPicker({ value, onChange, label = "项目", className = "max-w-64", disabled = false }: { value: string; onChange: (path: string) => void; label?: string; className?: string; disabled?: boolean }) {
  const { projects, update } = useProjects();
  const [busy, setBusy] = useState(false);
  const list = activeProjects(projects);
  const current = value ? normalizeProjectPath(value) : "";
  const options = [
    { value: "", label: "选择项目…", disabled: true },
    ...list.map((project) => ({ value: project.path, label: projectRoots(project).length > 1 ? `${project.name || project.path}（${projectRoots(project).length} 个目录）` : project.name || project.path })),
    ...(current && !list.some((project) => project.path === current) ? [{ value: current, label: `${current.split("/").filter(Boolean).at(-1) || current}（不在项目列表里）` }] : []),
    { value: OPEN_FOLDER, label: "打开文件夹…" },
  ];

  const pick = async (next: string) => {
    if (!next || next === OPEN_FOLDER) {
      if (next !== OPEN_FOLDER) return;
      if (!desktopRuntime()) {
        report("请在电脑端选择文件夹");
        return;
      }
      setBusy(true);
      try {
        const selected = await open({ directory: true, multiple: true, title: "打开项目（可多选，第一个为主目录）", defaultPath: current || undefined });
        if (!selected) return;
        const picked = (Array.isArray(selected) ? selected : [selected]).map((path) => normalizeProjectPath(path));
        const project = projectFromSelection(projects, picked);
        if (!project) return;
        update(project);
        toast.success(`已打开 ${project.name}`, { description: projectRoots(project).length > 1 ? `${projectRoots(project).length} 个目录` : undefined, showTimestamp: false });
        onChange(project.path);
      } catch (error) {
        report(error);
      } finally {
        setBusy(false);
      }
      return;
    }
    onChange(next);
  };

  return (
    <Select
      label={label}
      value={options.some((option) => option.value === current) ? current : ""}
      options={options.map((option) => (option.value === OPEN_FOLDER ? { ...option, icon: <FolderPlus className="size-3.5" strokeWidth={1.75} /> } : option))}
      onChange={(next) => void pick(next)}
      className={className}
      disabled={disabled || busy}
    />
  );
}
