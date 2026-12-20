import { readLocalState, writeLocalState } from "./local-state"
import { isLegacyShadowWorktreePath, owningProject } from "./worktree-projects"
import { create } from "zustand"

export type Project = {
  path: string
  name: string
  /** 附加目录：项目主目录之外，同一个会话也能读写 / 引用的其它 root。 */
  roots?: string[]
  /** 项目外观（monocode 的每项目外观）：色板索引 / 自定义色 / 置顶 / Logo 图片。 */
  colorIndex?: number
  customColor?: string
  pinned?: boolean
  logoPath?: string
  /** 存在即已归档：不出现在项目列表，可从「已归档」里恢复。 */
  archivedAt?: number
}

/** Chrome 风格项目色板；[0] 是「未设置」的灰。 */
/*
 * 项目色板：都在同一档亮度与彩度里（OKLCH L≈0.72 / C≈0.1），所以一排项目点放在
 * 一起不会有一个跳出来，也不再有 280° 那种「AI 紫」。第一格是中性的默认色。
 */
export const PROJECT_PALETTE = [
  "oklch(0.65 0.01 255)",
  "oklch(0.72 0.11 255)",
  "oklch(0.72 0.12 30)",
  "oklch(0.78 0.11 85)",
  "oklch(0.74 0.11 155)",
  "oklch(0.72 0.11 195)",
  "oklch(0.72 0.11 330)",
  "oklch(0.72 0.1 300)",
  "oklch(0.75 0.11 55)",
] as const

/** 未设置颜色时的稳定派生色：同一路径永远同一颜色。 */
export function derivedProjectColor(path: string): string {
  let hash = 0
  for (let index = 0; index < path.length; index++) {
    hash = (hash * 31 + path.charCodeAt(index)) >>> 0
  }
  return PROJECT_PALETTE[(hash % (PROJECT_PALETTE.length - 1)) + 1]
}

/** 项目颜色：显式设置优先，否则返回 null（调用方决定用默认还是派生色）。 */
export function projectColor(project: Project): string | null {
  if (project.customColor && /^#[0-9a-fA-F]{6}$/.test(project.customColor)) return project.customColor
  if (project.colorIndex != null && project.colorIndex >= 1 && project.colorIndex < PROJECT_PALETTE.length) {
    return PROJECT_PALETTE[project.colorIndex]
  }
  return null
}

/** 置顶优先的稳定排序。 */
export function sortPinnedFirst(projects: Project[]): Project[] {
  return [...projects].sort((a, b) => Number(b.pinned ?? false) - Number(a.pinned ?? false))
}

/** 在列表里的项目 = 未归档。 */
export function activeProjects(projects: Project[]): Project[] {
  return projects.filter(project => project.archivedAt == null)
}

export function archivedProjects(projects: Project[]): Project[] {
  return projects.filter(project => project.archivedAt != null)
}

const PROJECTS_KEY = "pi-gui.projects.v1"
const LEGACY_PROJECTS_KEY = ["pi-gui", "projects"].join(".")

/** 去掉尾部斜杠，分隔符与大小写原样保留：用于存储和交给系统的路径。 */
function trimPath(value: string): string {
  if (/^[A-Za-z]:[\\/]+$/.test(value)) return `${value[0]}:${value.includes("\\") ? "\\" : "/"}`
  return value.replace(/[\\/]+$/, "") || value
}

/**
 * 路径比较键：去尾斜杠，统一正斜杠，并把 Windows 盘符统一为大写。
 *
 * 会话文件 header 里的 cwd 是 `D:\\adny\\orbit` 或 `d:\\adny\\orbit`（pi 原样写入），
 * 而侧栏注册的项目是 `D:/adny/orbit`（目录选择器给的）。统一分隔符与盘符大小写后，
 * 同一路径的不同写法始终落在同一个比较键上。
 */
export function normalizeProjectPath(value: string): string {
  const plain = value.replace(/^\\\\\?\\UNC\\/i, "\\\\").replace(/^\\\\\?\\/, "")
  const rawSlashed = plain.replace(/\\/g, "/")
  // 折叠连续重复分隔符（保留 UNC 前导 `//`），防止 `D:\\foo` 与 `D:/foo` 落到不同比较键。
  const slashed = rawSlashed.startsWith("//")
    ? `//${rawSlashed.slice(2).replace(/\/+/g, "/")}`
    : rawSlashed.replace(/\/+/g, "/")
  if (/^[a-zA-Z]:\/+$/.test(slashed)) return `${slashed[0]!.toUpperCase()}:/`
  const trimmed = slashed.replace(/\/+$/, "") || "/"
  return /^[a-z]:(?=\/|$)/.test(trimmed)
    ? `${trimmed[0]!.toUpperCase()}${trimmed.slice(1)}`
    : trimmed
}

/**
 * 会话文件路径的比较键。列表里的 path 来自 Rust（`read_dir` 原样拼出来），live 的 path 来自 Pi 的
 * `state.sessionFile`（`path.resolve`），两边分隔符与 Windows 盘符大小写可能不同。
 */
export function sessionPathKey(path: string): string {
  return path ? normalizeProjectPath(path) : ""
}

/** 路径最后一段目录名；同时认 `/` 和 `\\`，Windows 路径不会退回整条路径。 */
export function pathFolderName(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).at(-1) || "/"
}

/** 一个项目 = 主目录 + 附加 root，去重且主目录永远在第一位。 */
export function projectRoots(project: Project): string[] {
  const seen = new Set<string>()
  return [project.path, ...(project.roots ?? [])].flatMap(value => {
    const path = trimPath(value)
    const key = normalizeProjectPath(path)
    if (seen.has(key)) return []
    seen.add(key)
    return [path]
  })
}

/** 主目录之外的附加 root。 */
export function projectExtraRoots(project: Project): string[] {
  return projectRoots(project).slice(1)
}

/** Resolve a binding from the same multi-root registry the project sidebar edits. */
export function configuredExtraRoots(cwd: string): string[] {
  const project = configuredProject(cwd)
  return project ? projectExtraRoots(project) : []
}

/** Look up the project registry entry for a scope, including a managed worktree scope. */
export function configuredProject(cwd: string): Project | undefined {
  const projects = useProjects.getState().projects
  const wanted = normalizeProjectPath(cwd)
  return projects.find(item => normalizeProjectPath(item.path) === wanted)
    ?? projects.find(item => normalizeProjectPath(item.path) === normalizeProjectPath(owningProject(cwd)))
}

function normalizeProject(project: Project): Project {
  // 存下来的 `path` 保持原样（目录选择器 / Rust 端给的格式），比较统一走
  // `normalizeProjectPath`；这里只去掉尾部斜杠。
  const path = trimPath(project.path)
  const roots = projectRoots({ ...project, path })
  // 早期 Windows 上 `name` 曾因为只按 `/` 切而退化成整条路径；已经存下来的那份
  // 在加载时修回来，否则老项目会一直顶着路径当名字。
  const saved = project.name.trim()
  const name = !saved || saved === project.path || saved === path ? pathFolderName(path) : saved
  return {
    path,
    name,
    ...(roots.length > 1 ? { roots } : {}),
    // 外观字段（颜色 / Logo / 置顶）原样保留，未设置就不写入。
    ...(project.colorIndex != null ? { colorIndex: project.colorIndex } : {}),
    ...(project.customColor ? { customColor: project.customColor } : {}),
    ...(project.pinned ? { pinned: true } : {}),
    ...(project.logoPath ? { logoPath: project.logoPath } : {}),
    ...(project.archivedAt != null ? { archivedAt: project.archivedAt } : {}),
  }
}

/**
 * 一次多选目录的结果：第一个是项目主目录，其余作为**同一个**项目的附加 root。
 *
 * 「勾两个目录 → 两个项目」曾经是个说出来谁都皱眉的结果：多选是「这一个项目
 * 由这几个目录组成」，不是「顺手注册两个项目」。已有项目会复用名字与外观，
 * roots 并进去并去重；返回值可以直接交给 `update`（upsert）。
 */
export function projectFromSelection(projects: Project[], paths: string[]): Project | null {
  const picked = [...new Set(paths.map(normalizeProjectPath).filter(Boolean))]
  const [primary, ...extra] = picked
  if (!primary) return null
  const existing = projects.find(project => normalizeProjectPath(project.path) === primary)
  const roots = projectRoots({ path: primary, name: existing?.name ?? "", roots: [...(existing?.roots ?? []), ...extra] })
  return {
    ...existing,
    path: primary,
    name: existing?.name ?? pathFolderName(primary),
    roots,
  }
}

export function mergeProjects(existing: Project[], paths: string[]): Project[] {
  const all = new Map(existing.map(project => {
    const normalized = normalizeProject(project)
    return [normalizeProjectPath(normalized.path), normalized]
  }))
  for (const raw of paths) {
    const path = trimPath(raw)
    if (!path || isLegacyShadowWorktreePath(path)) continue
    const key = normalizeProjectPath(path)
    if (!all.has(key)) all.set(key, normalizeProject({ path, name: pathFolderName(path) }))
  }
  return [...all.values()]
}

/** Repair project entries saved before managed checkout ownership was available. */
export function reconcileWorktreeProjects(projects: Project[]): Project[] {
  const originals = new Map(projects.map(project => [normalizeProjectPath(project.path), project]))
  const resolved = new Map<string, Project>()
  for (const project of projects) {
    const owner = owningProject(project.path)
    if (isLegacyShadowWorktreePath(owner)) continue
    const key = normalizeProjectPath(owner)
    if (resolved.has(key)) continue
    resolved.set(key, originals.get(key) ?? {
      ...project,
      path: owner,
      name: owner === project.path ? project.name : pathFolderName(owner),
    })
  }
  const next = [...resolved.values()]
  return next.length === projects.length && next.every((project, index) => project === projects[index]) ? projects : next
}

export function replaceProject(projects: Project[], nextProject: Project): Project[] {
  const next = normalizeProject(nextProject)
  const key = normalizeProjectPath(next.path)
  return projects.some(project => normalizeProjectPath(project.path) === key)
    ? projects.map(project => normalizeProjectPath(project.path) === key ? next : project)
    : [...projects, next]
}

export function removeProject(projects: Project[], path: string): Project[] {
  const key = normalizeProjectPath(path)
  return projects.filter(project => normalizeProjectPath(project.path) !== key)
}

/** Reorder projects to match `paths`; unknown or duplicate paths are ignored. */
export function reorderProjects(projects: Project[], paths: string[]): Project[] {
  const byPath = new Map(projects.map(project => [normalizeProjectPath(project.path), project]))
  const next: Project[] = []
  const seen = new Set<string>()
  for (const path of paths) {
    const key = normalizeProjectPath(path)
    const project = byPath.get(key)
    if (!project || seen.has(key)) continue
    seen.add(key)
    next.push(project)
  }
  for (const project of projects) {
    if (!seen.has(normalizeProjectPath(project.path))) next.push(project)
  }
  return next
}

function persist(projects: Project[]): Project[] {
  writeLocalState(PROJECTS_KEY, JSON.stringify(projects))
  return projects
}

function load(): Project[] {
  try {
    const value = JSON.parse(readLocalState(PROJECTS_KEY) ?? readLocalState(LEGACY_PROJECTS_KEY) ?? "[]")
    if (!Array.isArray(value)) return []
    const parsed = value
      .filter((item): item is Project => Boolean(item && typeof item.path === "string" && typeof item.name === "string"))
      .map(normalizeProject)
    const cleaned = parsed.filter(project => !isLegacyShadowWorktreePath(project.path))
    if (cleaned.length !== parsed.length) persist(cleaned)
    return cleaned
  } catch {
    return []
  }
}

export const useProjects = create<{
  projects: Project[]
  add: (paths: string[]) => void
  update: (project: Project) => void
  remove: (path: string) => void
  reorder: (paths: string[]) => void
  reconcileWorktrees: () => void
}>(set => ({
  projects: load(),
  add: paths => set(state => ({ projects: persist(mergeProjects(state.projects, paths)) })),
  update: project => set(state => ({ projects: persist(replaceProject(state.projects, project)) })),
  remove: path => set(state => ({ projects: persist(removeProject(state.projects, path)) })),
  reorder: paths => set(state => ({ projects: persist(reorderProjects(state.projects, paths)) })),
  reconcileWorktrees: () => set(state => {
    const projects = reconcileWorktreeProjects(state.projects)
    return projects === state.projects ? state : { projects: persist(projects) }
  }),
}))
