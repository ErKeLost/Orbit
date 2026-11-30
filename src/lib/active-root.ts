import { useCallback } from "react";
import { create } from "zustand";
import { useWorkspaceRoots } from "./workspace-roots";

/**
 * 工作区当前「在看」哪一颗 root。
 *
 * 多 root 项目里，文件树、搜索、变更 / 提交、终端各自都需要一个目录答案。以前
 * 它们统统用会话 cwd（= 主目录），附加 root 就只能靠手动翻路径。现在只有**一个**
 * 选择：项目路径 → 选中的 root 绝对路径。composer 顶部点一下 root 名，右边文件树、
 * 搜索范围、变更面板和终端的新 shell 一起换成那颗目录。
 *
 * 选择只活在内存里：root 被删掉、或者换项目回来时选了不存在的目录，都会落回
 * 主目录（见 `activeRootIn`），不会留下一个指向已消失路径的状态。
 */
export const useActiveRoot = create<{
  picks: Record<string, string>;
  select: (project: string, root: string) => void;
}>((set) => ({
  picks: {},
  select: (project, root) =>
    set((state) => (state.picks[project] === root ? state : { picks: { ...state.picks, [project]: root } })),
}));

/** 事件处理里用：不订阅 store。 */
export function selectActiveRoot(project: string, root: string) {
  useActiveRoot.getState().select(project, root);
}

/** 选中过的那颗 root 还在列表里就用它，否则回到主目录。 */
export function activeRootIn(project: string | null | undefined, roots: string[]): string {
  if (!project) return "";
  const picked = useActiveRoot.getState().picks[project];
  return picked && roots.includes(picked) ? picked : roots[0] ?? project;
}

/** 组件里用：这个项目的 root 列表、当前 root、以及切换它的入口。 */
export function useRootScope(project: string | null | undefined) {
  const roots = useWorkspaceRoots(project);
  const picked = useActiveRoot((state) => (project ? state.picks[project] : undefined));
  const active = !project ? "" : picked && roots.includes(picked) ? picked : roots[0] ?? project;
  const select = useCallback(
    (root: string) => {
      if (project) selectActiveRoot(project, root);
    },
    [project],
  );
  return { roots, active, select };
}

const trimEnd = (path: string) => path.replace(/[\\/]+$/, "");

/**
 * 这个文件属于哪颗 root：取最长前缀匹配。
 *
 * 一个 pane 里可以同时开主目录和附加 root 的文件。diff / 提交视图要拿「文件所在
 * 的那个仓库」跑 git，用会话 cwd 去 diff 另一颗 root 的文件只会得到一条报错。
 */
export function rootForPath(path: string, roots: string[], fallback: string): string {
  const normalized = path.replace(/\\/g, "/");
  let match: string | null = null;
  let matchLength = -1;
  for (const root of roots) {
    const base = trimEnd(root).replace(/\\/g, "/");
    if (!base) continue;
    if (normalized !== base && !normalized.startsWith(`${base}/`)) continue;
    if (base.length > matchLength) {
      match = root;
      matchLength = base.length;
    }
  }
  return match ?? fallback;
}
