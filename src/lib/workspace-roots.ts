import { useMemo } from "react"
import { normalizeProjectPath, projectExtraRoots, useProjects, type Project } from "./projects"
import { useWorkspace } from "./store"

export const WORKSPACE_STATUS = "gui-workspace"

export function extraRootsFromStatus(statuses: Record<string, string>): string[] {
  const text = statuses[WORKSPACE_STATUS]
  return text ? (JSON.parse(text) as { roots: string[] }).roots : []
}

/** 状态文本可能损坏（旧版本/手改），解析失败按没有附加 root 处理。 */
function sessionRootsFromStatuses(statuses: Record<string, string>): string[] {
  try {
    return extraRootsFromStatus(statuses)
  } catch {
    return []
  }
}

/**
 * Composer 顶部要展示的附加 root 列表。
 *
 * 两个来源取并集：会话状态（`gui-workspace`，当前会话实际生效的）优先，
 * 项目配置（编辑过还没同步到会话的）兜底——这样编辑完立刻可见，同步失败
 * 也不至于消失。主 checkout 本身不算附加 root。
 */
export function workspaceExtraRootList(
  projectFolder: string,
  statuses: Record<string, string>,
  projects: Project[],
): string[] {
  const home = normalizeProjectPath(projectFolder)
  const seen = new Set([home])
  const configured = projects.find((project) => normalizeProjectPath(project.path) === home)
  const candidates = [...sessionRootsFromStatuses(statuses), ...(configured ? projectExtraRoots(configured) : [])]
  const out: string[] = []
  for (const value of candidates) {
    const path = normalizeProjectPath(value)
    if (seen.has(path)) continue
    seen.add(path)
    out.push(path)
  }
  return out
}

export function shortenPath(path: string, homeDir: string): string {
  if (!path || !homeDir) return path
  const normPath = normalizeProjectPath(path)
  const normHome = normalizeProjectPath(homeDir)
  if (normPath === normHome) return "~"
  const homePrefix = normHome.endsWith("/") ? normHome : `${normHome}/`
  return normPath.startsWith(homePrefix) ? `~/${normPath.slice(homePrefix.length)}` : path
}

/** 路径最后一段，用作目录显示名（末端斜杠会被忽略）。 */
export function workspaceRootName(path: string): string {
  return normalizeProjectPath(path).split(/[\\/]/).filter(Boolean).at(-1) ?? path
}

/**
 * 当前会话真正能读写的目录列表：主目录永远第一位，后面是附加 root。
 *
 * composer 的范围行和终端船坞的「在哪个目录开终端」共用这一份，"哪些 root"
 * 只有一个答案。主目录模式（`projectFolder === homeDir`）只有主目录自己。
 */
export function useWorkspaceRoots(projectFolder: string | null | undefined, homeDir?: string | null): string[] {
  // 只订阅参与计算的那一条状态：整个 `statuses` 每几秒换引用，订对象等于白重渲。
  const workspaceStatus = useWorkspace((state) => state.statuses?.[WORKSPACE_STATUS] ?? "")
  const storeHome = useWorkspace((state) => state.homeDir)
  const projects = useProjects((state) => state.projects)
  const home = homeDir ?? storeHome
  return useMemo(() => {
    if (!projectFolder) return []
    const path = normalizeProjectPath(projectFolder)
    if (path === normalizeProjectPath(home)) return [projectFolder]
    const statuses: Record<string, string> = workspaceStatus ? { [WORKSPACE_STATUS]: workspaceStatus } : {}
    return [projectFolder, ...workspaceExtraRootList(projectFolder, statuses, projects)]
  }, [projectFolder, home, workspaceStatus, projects])
}
