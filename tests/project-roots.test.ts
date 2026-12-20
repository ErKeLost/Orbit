import { describe, expect, test } from "bun:test"
import { sameRemoteProjects, useRemoteWorkspace } from "../src/lib/remote-workspace"
import {
  mergeProjects,
  reconcileWorktreeProjects,
  normalizeProjectPath,
  pathFolderName,
  removeProject,
  replaceProject,
  projectExtraRoots,
  projectFromSelection,
  projectRoots,
  sessionPathKey,
  type Project,
} from "../src/lib/projects"
import {
  isLegacyShadowWorktreePath,
  isManagedWorktree,
  owningProject,
  rememberWorktreeProjects,
  useWorktreeProjects,
} from "../src/lib/worktree-projects"

test("saved worktree projects recover the original project and its settings", () => {
  const previous = useWorktreeProjects.getState()
  try {
    rememberWorktreeProjects([{ cwd: "/shadow/274bdf", project: "/work/Orbit" }])
    const owner = { path: "/work/Orbit", name: "My Orbit", pinned: true, roots: ["/api"] }
    const checkout = { path: "/shadow/274bdf", name: "274bdf" }
    expect(reconcileWorktreeProjects([checkout, owner])).toEqual([owner])
    expect(reconcileWorktreeProjects([checkout])).toEqual([{ path: "/work/Orbit", name: "Orbit" }])
    const unchanged = [owner]
    expect(reconcileWorktreeProjects(unchanged)).toBe(unchanged)
  } finally {
    useWorktreeProjects.setState(previous, true)
  }
})

test("worktree ownership matches Windows verbatim paths, slashes, and drive casing", () => {
  const previous = useWorktreeProjects.getState()
  try {
    rememberWorktreeProjects([
      { cwd: "\\\\?\\d:\\Users\\Dev\\.pi\\agent\\worktrees\\proj\\id-1\\", project: "\\\\?\\d:\\Work\\Orbit\\" },
    ])
    expect(isManagedWorktree("D:/users/dev/.pi/agent/worktrees/proj/id-1")).toBe(true)
    expect(owningProject("D:\\Users\\Dev\\.pi\\agent\\worktrees\\proj\\id-1")).toBe("D:/Work/Orbit")
    expect(isManagedWorktree("D:/Work/Orbit")).toBe(false)
    expect(owningProject("D:/Work/Orbit")).toBe("D:/Work/Orbit")
  } finally {
    useWorktreeProjects.setState(previous, true)
  }
})

test("legacy shadow-git worktree paths are detected and stripped from project registries", () => {
  const macShadow = "/Users/erkelost/Library/Application Support/ai.pi.gui/shadow-git/v3/worktrees/b2eb5776/90fc2570f2241936"
  const winShadow = "C:\\Users\\dev\\AppData\\Roaming\\ai.pi.gui\\shadow-git\\v3\\worktrees\\b2eb5776\\90fc2570f2241936"
  expect(isLegacyShadowWorktreePath(macShadow)).toBe(true)
  expect(isLegacyShadowWorktreePath(winShadow)).toBe(true)
  expect(isLegacyShadowWorktreePath("/Users/work/pi-gui")).toBe(false)
  expect(isLegacyShadowWorktreePath("/Users/erkelost/.pi/agent/worktrees/bucket/id")).toBe(false)

  const existing = [{ path: "/Users/work/pi-gui", name: "pi-gui" }]
  expect(mergeProjects(existing, [macShadow, winShadow])).toEqual(existing)
  expect(reconcileWorktreeProjects([...existing, { path: macShadow, name: "90fc2570f2241936" }])).toEqual(existing)
})

const project = (path: string, roots?: string[]): Project => ({
  path,
  name: path.split("/").pop()!,
  ...(roots ? { roots } : {}),
})

describe("multi-root projects", () => {
  test("一个项目的 roots 去重、主目录永远排第一", () => {
    const value: Project = { path: "/work/app/", name: "app", roots: ["/work/app", "/work/api/", "/work/api", "/work/web"] }
    expect(projectRoots(value)).toEqual(["/work/app", "/work/api", "/work/web"])
    expect(projectExtraRoots(value)).toEqual(["/work/api", "/work/web"])
  })

  test("remote snapshots notify on root-only edits and keep the same reference on an identical refresh", () => {
    const { setProjects } = useRemoteWorkspace.getState()
    const original = [project("/work/app", ["/api", "/web"])]
    setProjects(original)
    const first = useRemoteWorkspace.getState().projects
    setProjects([project("/work/app", ["/api", "/web"])])
    expect(useRemoteWorkspace.getState().projects).toBe(first)
    const reordered = [project("/work/app", ["/web", "/api"])]
    expect(sameRemoteProjects(original, reordered)).toBe(false)
    setProjects(reordered)
    expect(useRemoteWorkspace.getState().projects).toEqual(reordered)
    setProjects([project("/work/app")])
    expect(useRemoteWorkspace.getState().projects[0].roots).toBeUndefined()
  })

  test("只有一个目录时不写 roots（主目录已经是它了）", () => {
    expect(projectRoots({ path: "/work/app", name: "app" })).toEqual(["/work/app"])
    expect(projectExtraRoots({ path: "/work/app", name: "app" })).toEqual([])
  })

  test("多选两个目录 = 一个项目，而不是两个项目", () => {
    const selected = projectFromSelection([], ["/work/create-x-backend", "/work/create-x-studio"])
    expect(selected).toMatchObject({
      path: "/work/create-x-backend",
      name: "create-x-backend",
      roots: ["/work/create-x-backend", "/work/create-x-studio"],
    })
    // 落到注册表里也只有一条：`update`（replaceProject）是 upsert，不是 add。
    const registry = replaceProject([], selected!)
    expect(registry).toHaveLength(1)
  })

  test("多选时第二个目录不会另立门户", () => {
    const registry = replaceProject([], projectFromSelection([], ["/work/app", "/work/api"])!)
    expect(registry.map(item => item.path)).toEqual(["/work/app"])
    expect(projectExtraRoots(registry[0]!)).toEqual(["/work/api"])
  })

  test("已经注册过的目录复用名字与外观，roots 并进去不重复", () => {
    const existing: Project = { path: "/work/app", name: "我的产品", customColor: "#3b82f6", pinned: true, roots: ["/work/app", "/work/api"] }
    const next = projectFromSelection([existing], ["/work/app", "/work/api/", "/work/web"])
    expect(next).toMatchObject({ name: "我的产品", customColor: "#3b82f6", pinned: true })
    expect(projectExtraRoots(next!)).toEqual(["/work/api", "/work/web"])
  })

  test("选同一个目录两次仍然是一个 root", () => {
    const next = projectFromSelection([], ["/work/app/", "/work/app"])
    expect(projectRoots(next!)).toEqual(["/work/app"])
  })

  test("没有选中任何目录时什么都不做", () => {
    expect(projectFromSelection([], [])).toBeNull()
  })
})

describe("windows paths", () => {
  test("比较键统一分隔符与盘符大小写：d:\\adny\\orbit 与 D:/adny/orbit 是同一个项目", () => {
    expect(normalizeProjectPath("D:\\adny\\orbit")).toBe(normalizeProjectPath("D:/adny/orbit"))
    expect(normalizeProjectPath("d:\\adny\\orbit")).toBe("D:/adny/orbit")
    expect(normalizeProjectPath("D:\\adny\\orbit\\")).toBe("D:/adny/orbit")
    expect(normalizeProjectPath("d:\\")).toBe("D:/")
    expect(normalizeProjectPath("/")).toBe("/")
    expect(sessionPathKey("d:\\Users\\Alice\\.pi\\sessions\\a.jsonl")).toBe(
      sessionPathKey("D:/Users/Alice/.pi/sessions/a.jsonl"),
    )
  })

  test("项目名是目录名而不是整条路径（反斜杠 cwd）", () => {
    // 目录选择器给的是正斜杠；pi 会话 header 里的 cwd 是反斜杠。
    const [project] = mergeProjects([], ["D:\\adny\\orbit"])
    expect(project.name).toBe("orbit")
    expect(project.path).toBe("D:\\adny\\orbit")
    expect(pathFolderName("D:\\adny\\orbit")).toBe("orbit")
    expect(pathFolderName("/work/app")).toBe("app")
  })

  test("已经存成路径的名字在加载时修回目录名", () => {
    const fixed = replaceProject([], { path: "D:\\adny\\orbit", name: "D:\\adny\\orbit" })
    expect(fixed[0].name).toBe("orbit")
    // 用户自己起的名字不动。
    const named = replaceProject([], { path: "D:\\adny\\orbit", name: "Orbit 主仓" })
    expect(named[0].name).toBe("Orbit 主仓")
  })

  test("增删改按比较键匹配，分隔符不同的同一路径不会变成两条", () => {
    const list = replaceProject([], { path: "D:/adny/orbit", name: "orbit" })
    const again = replaceProject(list, { path: "D:\\adny\\orbit", name: "改名了" })
    expect(again).toHaveLength(1)
    expect(again[0].name).toBe("改名了")
    expect(removeProject(again, "D:\\adny\\orbit\\")).toEqual([])
    // 多选目录并入同一个项目，而不是另立一条。
    const merged = mergeProjects(list, ["D:\\adny\\orbit"])
    expect(merged).toHaveLength(1)
  })

  test("roots 保持原有分隔符，只按比较键去重", () => {
    const value: Project = { path: "D:\\adny\\orbit", name: "orbit", roots: ["D:/adny/orbit", "D:\\adny\\api\\"] }
    expect(projectRoots(value)).toEqual(["D:\\adny\\orbit", "D:\\adny\\api"])
  })
})
