import { beforeEach, describe, expect, mock, test } from "bun:test"

/**
 * 「缓存只是加速，不是数据」（docs/ARCHITECTURE.md）。
 *
 * 项目 → 会话文件这张表写在 `localStorage` 里，而 `refresh()` 每轮结束、每次连接都会写它。
 * WebView 存储满了或被禁用时 `setItem` 会抛 QuotaExceededError / SecurityError：
 * 以前这个异常从 `refresh()` 一路抛到 `loadMessages` 的 catch，于是存储一满，
 * 每次打开会话都以一条红条收场，历史也装不上。现在写失败只影响磁盘副本。
 */

const throwing = { getItem: () => null, setItem: () => { throw new DOMException("The quota has been exceeded.", "QuotaExceededError") }, removeItem: () => {} }
const readable = new Map<string, string>()
const working = {
  getItem: (key: string) => readable.get(key) ?? null,
  setItem: (key: string, value: string) => { readable.set(key, value) },
  removeItem: (key: string) => { readable.delete(key) },
}

mock.module("../src/lib/native", () => ({
  invoke: async (command: string, args?: Record<string, unknown>) => {
    if (command === "pi_send") {
      const rpc = args!.command as { id: string; type: string }
      const project = args!.project as string
      const data = rpc.type === "get_state"
        ? { sessionFile: "/s/a.jsonl", sessionId: "s1", messageCount: 1, isStreaming: false, isCompacting: false, model: { provider: "p", id: "m" } }
        : undefined
      const core = await import("../src/lib/rpc-core")
      core.dispatch({ type: "response", id: rpc.id, success: true, command: rpc.type, data } as never, project)
      return
    }
    throw new Error(`unexpected invoke: ${command}`)
  },
}))

const cwd = "/proj"
const id = "conn"

const core = await import("../src/lib/rpc-core")

beforeEach(() => {
  readable.clear()
  core.connections.set(id, { token: Symbol("token"), cwd })
  core.projectActive.set(cwd, id)
  core.snapshots.set(id, core.fresh())
  // 每个用例从干净的那张表开始：先清掉内存缓存（通过一次可用的读取）。
  Object.assign(globalThis, { localStorage: working })
  core.writeSessionFiles({})
})

describe("localStorage 写不进去时，会话装载照常进行", () => {
  test("refresh() 不因为 setItem 抛错而 reject，内存里的表仍然更新", async () => {
    Object.assign(globalThis, { localStorage: throwing })
    const state = await core.refresh(id)
    expect(state.sessionFile).toBe("/s/a.jsonl")
    expect(core.persistedSessionFile(cwd)).toBe("/s/a.jsonl")
  })
})
