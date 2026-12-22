import { useMemo } from "react";
import { useRootScope } from "../../lib/active-root";
import { useWorkspace } from "../../lib/store";
import { workspaceRootName } from "../../lib/workspace-roots";
import { Select } from "../../shared/ui/controls";
import { Folder } from "../../shared/ui/icons";
import { BranchPicker } from "./BranchPicker";

/** The active App Root scopes workspace tools and the adjacent branch picker. */
export function WorkspaceRoots({
  projectFolder,
  homeDir,
  hidePrimaryName = false,
}: {
  projectFolder?: string | null;
  homeDir?: string | null;
  hidePrimaryName?: boolean;
}) {
  const storeHome = useWorkspace((state) => state.homeDir);
  const home = homeDir ?? storeHome;
  const inProject = Boolean(projectFolder) && projectFolder !== home;
  const { roots, active, select } = useRootScope(inProject ? projectFolder : null);
  const options = useMemo(() => roots.map((root) => ({
    value: root,
    label: root === projectFolder && hidePrimaryName ? "主目录" : workspaceRootName(root),
    description: root,
    icon: <Folder className="size-3.5 text-accent" strokeWidth={1.75} />,
  })), [roots, projectFolder, hidePrimaryName]);

  if (!projectFolder) return null;
  if (!inProject) return <BranchPicker key={projectFolder} cwd={projectFolder} />;

  const name = workspaceRootName(active);
  return (
    <div className="flex min-w-0 flex-1 items-center gap-1.5" data-workspace-roots>
      {roots.length > 1 ? (
        <Select
          label={`App Root · ${name}`}
          title={active}
          value={active}
          options={options}
          onChange={select}
          variant="compact"
          className="min-w-0 max-w-44 shrink"
        />
      ) : !hidePrimaryName ? (
        <span title={active} className="flex h-6.5 min-w-0 max-w-44 items-center gap-1.5 rounded-sm bg-fill-weak px-2 text-xs text-ink-1">
          <Folder className="size-3.5 shrink-0 text-accent" strokeWidth={1.75} />
          <span className="min-w-0 truncate">{name}</span>
        </span>
      ) : null}
      <BranchPicker key={active} cwd={active} scope={name} />
    </div>
  );
}
