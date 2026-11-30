import { useWorkspaceRoots, workspaceRootName } from "../../lib/workspace-roots";
import { useWorkspace } from "../../lib/store";
import { Folder } from "../../shared/ui/icons";
import { BranchPicker } from "./BranchPicker";

/**
 * Composer 头部的工作范围行（多 root 版）。
 *
 * 一个项目可以有好几个目录（主目录 + 附加 root），每个目录又各自在不同的仓库
 * 分支上。所以这里把**每一颗 root 都摊开**：文件夹名在前，它自己的分支入口在
 * 后；分支在各自目录上切换 / 新建，互不影响（git 命令的 cwd 就是这颗 root 的
 * 绝对路径）。单 root 时看起来和以前一样，只是把分支入口并进了同一行。
 *
 * 主目录名字在空会话里由 `ProjectPicker` 负责（那里点一下能换项目），所以
 * `hidePrimaryName` 打开时这里只画它的分支，避免同一个名字出现两次。
 *
 * root 列表来自 `useWorkspaceRoots`：会话状态优先、项目配置兜底，所以编辑项目
 * roots 后立刻可见，不等下一次同步。
 */
export function WorkspaceRoots({
  projectFolder,
  homeDir,
  hidePrimaryName = false,
}: {
  projectFolder?: string | null;
  /** 主目录模式要认的那个 home；省略时取会话状态。 */
  homeDir?: string | null;
  hidePrimaryName?: boolean;
}) {
  const storeHome = useWorkspace((state) => state.homeDir);
  const home = homeDir ?? storeHome;
  const roots = useWorkspaceRoots(projectFolder, home);
  const inProject = Boolean(projectFolder) && projectFolder !== home;

  if (!projectFolder) return null;
  if (!inProject) return <BranchPicker key={projectFolder} cwd={projectFolder} />;

  return (
    <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-1 gap-y-1" data-workspace-roots>
      {roots.map((root) => {
        const primary = root === projectFolder;
        const label = workspaceRootName(root);
        // 空会话里主目录名字由 ProjectPicker 画，这里只补分支入口。
        if (primary && hidePrimaryName) return <BranchPicker key={root} cwd={root} scope={label} />;
        return (
          <span
            key={root}
            data-workspace-root
            data-workspace-root-primary={primary ? "true" : "false"}
            className="flex h-6 min-w-0 max-w-72 items-center gap-1.5"
          >
            <span
              title={root}
              className="flex h-6 min-w-0 max-w-40 items-center gap-1.5 rounded-md bg-fill px-1.5 text-xs text-ink-3"
            >
              <Folder className="size-3.5 shrink-0" strokeWidth={1.75} />
              <span className="min-w-0 truncate">{label}</span>
            </span>
            <BranchPicker cwd={root} scope={label} />
          </span>
        );
      })}
    </div>
  );
}
