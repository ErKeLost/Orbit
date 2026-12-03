import { beforeEach, describe, expect, test } from "bun:test"
import { HOME_WORKSPACE_ID, rememberRecent, useShell } from "../src/features/shell/shellStore"

/**
 * 切走后哪些标签页的面板还保持挂载，看的是 shell store 的「最近使用」表。
 * 它必须永远是「新的在前、不重复、有上限」，并且和 activeWorkspaceId 同步。
 */
describe("recentWorkspaces：切走的标签页按最近使用保留", () => {
  test("新的在前、不重复、有上限", () => {
    expect(rememberRecent([], "a")).toEqual(["a"])
    expect(rememberRecent(["a"], "a")).toEqual(["a"])
    expect(rememberRecent(["a", "b", "c"], "a")).toEqual(["a", "b", "c"])
    expect(rememberRecent(["a", "b", "c"], "b")).toEqual(["b", "a", "c"])
    expect(rememberRecent(["a", "b", "c", "d"], "e", 3)).toEqual(["e", "a", "b"])
  })

  test("activateWorkspace / newWorkspace / promoteHomeWorkspace / closeWorkspace 都维护它", () => {
    useShell.setState({
      workspaces: [{ id: HOME_WORKSPACE_ID, cwd: "/p", connectionId: "", layout: { kind: "leaf", id: "chat" }, panes: {}, sessions: { chat: { connectionId: "" } }, activePane: "chat" } as never],
      activeWorkspaceId: HOME_WORKSPACE_ID,
      activeByProject: {},
      recentWorkspaces: [HOME_WORKSPACE_ID],
    })
    const a = useShell.getState().newWorkspace("/p", "/p#a")
    expect(useShell.getState().recentWorkspaces[0]).toBe(a.id)
    const b = useShell.getState().newWorkspace("/p", "/p#b", { background: true })
    // 后台开的标签页不抢焦点，也不进「最近使用」的前面
    expect(useShell.getState().recentWorkspaces[0]).toBe(a.id)
    useShell.getState().activateWorkspace(b.id)
    expect(useShell.getState().recentWorkspaces.slice(0, 2)).toEqual([b.id, a.id])
    useShell.getState().activateWorkspace(a.id)
    expect(useShell.getState().recentWorkspaces.slice(0, 2)).toEqual([a.id, b.id])
    useShell.getState().closeWorkspace(a.id)
    expect(useShell.getState().recentWorkspaces).not.toContain(a.id)
    expect(useShell.getState().recentWorkspaces[0]).toBe(b.id)
  })
})
