import { workspaceRootName } from "../../lib/workspace-roots";
import { useRootScope } from "../../lib/active-root";
import { useWorkspace } from "../../lib/store";
import { Folder } from "../../shared/ui/icons";
import { BranchPicker } from "./BranchPicker";

/**
 * Composer 头部的工作范围行（多 root 版）。
 *
 * 一个项目可以有好几个目录（主目录 + 附加 root），每个目录又各自在不同的仓库
 * 分支上。所以这里把**每一颗 root 都摊开**：文件夹名在前，它自己的分支入口在
 * 后；分支在各自目录上切换 / 新建，互不影响（git 命令的 cwd 就是这颗 root 的
 * 绝对路径）。
 *
 * 名字是个开关：点一下把它设成工作区当前的 root，右侧文件树、搜索范围、变更 /
 * 提交面板和终端的新 shell 一起跟过去（见 `lib/active-root.ts`）。被选中的那颗
 * 用强调色描边，一眼看出「现在看的是哪个目录」。
 *
 * 主目录名字在空会话里由 `ProjectPicker` 负责（那里点一下能换项目），所以
 * `hidePrimaryName` 打开时这里只画它的分支，避免同一个名字出现两次。
 */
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

  if (!projectFolder) return null;
  // 主目录模式没有项目 root，只剩主目录自己的分支入口。
  if (!inProject) return <BranchPicker key={projectFolder} cwd={projectFolder} />;

  return (
    <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-1 gap-y-1" data-workspace-roots>
      {roots.map((root) => {
        const primary = root === projectFolder;
        const selected = root === active;
        // 空会话里主目录名字由 ProjectPicker 画，这里只补分支入口——除非当前看的
        // 是别的 root，那就把「主目录」摆出来，否则没有路回到它。
        if (primary && hidePrimaryName && selected) {
          return <BranchPicker key={root} cwd={root} scope={workspaceRootName(root)} />;
        }
        const label = primary && hidePrimaryName ? "主目录" : workspaceRootName(root);
        return (
          <span key={root} data-workspace-root data-workspace-root-primary={primary ? "true" : "false"} className="flex h-6 min-w-0 max-w-72 items-center gap-1.5">
            <button
              type="button"
              title={`${root}\n点击切换文件树 / 搜索 / 变更 / 终端到这颗 root`}
              aria-pressed={selected}
              data-root-active={selected ? "true" : "false"}
              onClick={() => select(root)}
              className={`flex h-6 min-w-0 max-w-40 items-center gap-1.5 rounded-md px-1.5 text-xs transition-colors ${
                selected
                  ? "bg-fill-strong text-ink-1"
                  : "bg-fill text-ink-3 hover:bg-fill-strong hover:text-ink-1"
              }`}
            >
              <Folder className={`size-3.5 shrink-0 ${selected ? "text-accent" : ""}`} strokeWidth={1.75} />
              <span className="min-w-0 truncate">{label}</span>
            </button>
            <BranchPicker cwd={root} scope={label} />
          </span>
        );
      })}
    </div>
  );
}
