import { normalizeProjectPath } from "../../../lib/projects";
import { useWorkspace } from "../../../lib/store";
import { useRootScope } from "../../../lib/active-root";
import { useGitHead } from "../../source-control/hooks/useGitHead";

/**
 * 当前工作区 checkout 的 diff 索引。顶栏的「有未提交改动」点和右栏的变更数
 * 读同一份轮询，所以这个 checkout 只有一个 git 进程在跑。目录跟着 composer
 * 里选中的那颗 root 走，和变更面板是同一个 checkout。
 */
export function useWorkspaceDiff() {
  const cwd = useWorkspace((state) => state.cwd);
  const homeDir = useWorkspace((state) => state.homeDir);
  const online = useWorkspace((state) => state.connection === "online");
  const project = cwd && (!homeDir || normalizeProjectPath(cwd) !== normalizeProjectPath(homeDir)) ? cwd : "";
  const { active: root } = useRootScope(project);
  return useGitHead(root, Boolean(root) && online);
}
