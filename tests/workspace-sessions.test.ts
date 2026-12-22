import { beforeEach, describe, expect, mock, test } from "bun:test"
import { useWorkspace } from "../src/lib/store"

/**
 * 「每个会话都能后台跑」的守卫。
 *
 * 这里的 RPC 层用一张内存表替代：连接 id → cwd / 会话文件 / 是否在跑，以及
 * `projectActive` / `sessionOwners` 两个映射。控制器（`use-workspace-tabs.ts`）
 * 是唯一的被测对象——它决定什么时候开一条连接、什么时候关一条连接。
 *
 * 关键断言：打开/切换会话永远不会关掉另一条已经有内容的连接。
 */

type Snap = { connection: string; transcript: { messages: unknown[]; running: boolean; compacting: boolean }; dialogs: { id: string }[]; state: { sessionFile: string; messageCount?: number } | null }
type Model = {
  connections: Map<string, { cwd: string }>
  snapshots: Map<string, Snap>
  projectActive: Map<string, string>
  sessionOwners: Map<string, string>
  closed: string[]
  opened: string[]
  /** 模拟真实实现在会话还跑着时的 abort 窗口（`closeConnection` 先 abort 才摘连接）。 */
  deferClose: boolean
  releaseClose: (() => void) | null
  /** 把 `openWorkspaceConnection` 停在进程拉起之前，用来复现「首页还在初始化时点开会话」。 */
  deferOpen: boolean
  returnHostId?: boolean
  openGates: Array<() => void>
  /** 模拟进程起不来：真实实现里 `startConnection` 先登记连接、失败再摘掉并标 offline。 */
  failOpen: boolean
  /** 只让特定 cwd 起不来（模拟不存在的旧目录）。 */
  failCwd?: string
  reported: unknown[]
  unreadableSession?: string
  emptySession?: string
  missingFile?: string
  unconfirmedPreview?: string
  failPrompt?: boolean
  /** 正在关闭的连接（closeConnection 从发起到收尾）。 */
  closing: Map<string, Promise<void>>
}

const model: Model = { connections: new Map(), snapshots: new Map(), projectActive: new Map(), sessionOwners: new Map(), closed: [], opened: [], deferClose: false, releaseClose: null, deferOpen: false, openGates: [], failOpen: false, reported: [], closing: new Map() }
const fresh = (): Snap => ({ connection: "offline", transcript: { messages: [], running: false, compacting: false }, dialogs: [], state: null })
const snap = (id: string) => model.snapshots.get(id) ?? fresh()
const patch = (id: string, value: Partial<Snap>) => model.snapshots.set(id, { ...snap(id), ...value })
let currentCwd = "/p"

mock.module("../src/lib/rpc", () => ({
  cachedPreviewTranscript: () => undefined,
  cachedTranscript: () => undefined,
  async changeSession(command: { type: string; sessionPath?: string }) {
    const active = useWorkspace.getState().connectionId || currentCwd
    if (command.type === "switch_session") {
      if (useWorkspace.getState().state?.sessionFile === command.sessionPath) return
      const owner = model.sessionOwners.get(command.sessionPath!)
      if (owner && model.connections.has(owner)) {
        useWorkspace.getState().set({ ...snap(owner), connectionId: owner, connection: "online" } as never)
        return
      }
    }
    const swaps = command.type === "new_session" || command.type === "switch_session"
    if (swaps && snap(active).transcript.running) {
      // 正在跑：换一条新连接，旧连接留在后台继续跑。
      const id = `${currentCwd}#swap-${model.opened.length}`
      model.snapshots.set(active, { ...snap(active) })
      model.connections.set(id, { cwd: currentCwd })
      model.opened.push(id)
      if (command.sessionPath) {
        patch(id, { connection: "online", state: { sessionFile: command.sessionPath } })
        model.sessionOwners.set(command.sessionPath, id)
      }
      useWorkspace.getState().set({ ...fresh(), connectionId: id } as never)
      return
    }
    const s = snap(active)
    s.connection = "online"
    if (command.sessionPath) { s.state = { sessionFile: command.sessionPath }; model.sessionOwners.set(command.sessionPath, active) }
    model.snapshots.set(active, s)
  },
  async closeWorkspaceConnection(id: string) {
    if (!model.connections.has(id)) return
    model.closed.push(id)
    const task = (async () => {
      // 真实实现里会话还在跑时会先 abort（最长 60s）才从 `connections` 里摘掉。
      // `deferClose` 把这段窗口显式拉长，好检查窗口里的对账。
      if (model.deferClose) await new Promise<void>((resolve) => { model.releaseClose = resolve })
      model.connections.delete(id)
    })().finally(() => { model.closing.delete(id) })
    model.closing.set(id, task)
    await task
  },
  connectionCwd: (id: string) => model.connections.get(id)?.cwd ?? null,
  connectionOwningSession: (path: string) => { const owner = model.sessionOwners.get(path); return owner && model.connections.has(owner) ? owner : "" },
  connectionSnapshot: (id: string) => model.snapshots.get(id) ?? null,
  focusWorkspaceConnection(id: string, cwd: string) {
    if (!model.connections.has(id)) { model.projectActive.set(cwd, id); return }
    model.projectActive.set(cwd, id)
    useWorkspace.getState().set({ ...snap(id), cwd, connectionId: id, connection: "online" })
  },
  forgetPersistedSession() {},
  hasWorkspaceConnection: (id: string) => Boolean(id) && model.connections.has(id),
  async openWorkspaceConnection(cwd: string, id: string, options?: { sessionPath?: string }) {
    model.connections.set(id, { cwd })
    model.opened.push(id)
    if (model.deferOpen) await new Promise<void>((resolve) => { model.openGates.push(resolve) })
    if (model.failOpen || model.failCwd === cwd) {
      model.connections.delete(id)
      patch(id, { connection: "offline" } as Partial<Snap>)
      throw new Error(model.failCwd === cwd ? "工作目录不可用：No such file or directory (os error 2)" : "连接失败")
    }
    const s = snap(id)
    s.connection = "online"
    if (options?.sessionPath) {
      const sessionFile = model.unreadableSession === options.sessionPath ? `${cwd}/new-unused.jsonl` : options.sessionPath
      const hasMessages = sessionFile === options.sessionPath && model.emptySession !== sessionFile
      s.state = { sessionFile, messageCount: hasMessages ? 1 : 0 }
      model.sessionOwners.set(sessionFile, id)
    }
    model.snapshots.set(id, s)
    if (model.returnHostId) {
      const actual = `host:${id}`
      model.connections.set(actual, { cwd })
      model.snapshots.set(actual, s)
      model.connections.delete(id)
      return actual
    }
  },
  patchConnectionSnapshot: (id: string, value: Partial<Snap>) => patch(id, value),
  primeConnectionSnapshot: (id: string) => { if (!model.snapshots.has(id)) model.snapshots.set(id, fresh()) },
  primeProjection: async () => undefined,
  restoreProjectRoute(cwd: string, id: string) { if (model.connections.has(id)) model.projectActive.set(cwd, id) },
  isConnectionHandoff: () => false,
  isSessionReplacing: () => false,
  // 真实实现里 closeConnection 从发起就登记在 closingConnections 里，收尾才摘。
  isClosingConnection: (id: string) => model.closing.has(id),
  whenConnectionClosed: (id: string) => model.closing.get(id),
  retireSession: mock(async (_path: string) => {}),
  async sessionStamp(path: string) {
    if (model.missingFile === path) throw new Error("会话文件不存在")
    return { size: 100, mtimeMs: 0 }
  },
  setDesktopScope(cwd: string, mode: string) {
    currentCwd = cwd
    useWorkspace.getState().set({ cwd, workspaceMode: mode })
  },
  async closeConnection() {},
  async listSessions() { return [] },
  async sendPrompt(command: { type: string; message: string }, target: string) {
    if (model.failPrompt) throw new Error("发送失败")
    // 模拟一次真实投递：把这条用户消息写进该连接的 transcript。
    const s = snap(target)
    s.transcript.messages = [...s.transcript.messages, { id: "live-user", message: { role: "user", content: command.message } }]
    model.snapshots.set(target, s)
    return { disposition: "started" }
  },
  firstUserTitle: (transcript?: { messages: { message: { role: string; content?: unknown } }[] }) =>
    transcript?.messages.find(item => item.message.role === "user")?.message.content as string | undefined,
  workspaceConnectionIds: () => [...model.connections.keys()],
  transcriptOwner: (id: string) => model.unconfirmedPreview === id ? { pending: true } : undefined,
  report(error: unknown) { model.reported.push(error) },
  async connect() {},
  async syncConfiguredProjectRoots() {},
  mobileRuntime: () => false,
}))

const { MAX_LIVE_CONNECTIONS, useWorkspaceTabs } = await import("../src/features/shell/use-workspace-tabs")
const { useShell, HOME_WORKSPACE_ID, newHomeWorkspace } = await import("../src/features/shell/shellStore")

function reset(cwd = "/p") {
  model.connections.clear(); model.snapshots.clear(); model.projectActive.clear(); model.sessionOwners.clear(); model.closing.clear(); model.closed.length = 0; model.opened.length = 0
  model.deferClose = false; model.releaseClose = null; model.deferOpen = false; model.openGates = []; model.failOpen = false; model.failCwd = undefined; model.reported.length = 0; model.returnHostId = false
  model.unreadableSession = undefined; model.emptySession = undefined; model.missingFile = undefined; model.failPrompt = false; model.unconfirmedPreview = undefined
  currentCwd = cwd
  useShell.setState({
    workspaces: [newHomeWorkspace(cwd)],
    activeWorkspaceId: HOME_WORKSPACE_ID,
    activeByProject: {},
    browserTabs: [],
  })
  useWorkspace.getState().set({ cwd, connectionId: "", connection: "online", workspaceMode: "project", state: null } as never)
}

const alive = () => [...model.connections.keys()]
const tabsFor = (connectionId: string) => useShell.getState().workspaces.filter((w) => w.connectionId === connectionId).map((w) => w.id)

beforeEach(() => reset())

describe("多 session 后台运行", () => {
  test("点击已聚焦的面板不通知工作区订阅者", () => {
    const notify = mock(() => {})
    const stop = useShell.subscribe(notify)
    try {
      useShell.getState().focusPane("chat")
      expect(notify).not.toHaveBeenCalled()
    } finally {
      stop()
    }
  })

  test("初始化还在拉首页连接时点开会话，收尾不会把画面拽回首页", async () => {
    const tabs = useWorkspaceTabs()
    model.deferOpen = true
    const homeShow = tabs.show(HOME_WORKSPACE_ID)
    expect(model.openGates).toHaveLength(1)
    const homeGate = model.openGates[0]
    // 会话这边不再堵住，让它先连上。首页那次初始化最后才收尾。
    model.deferOpen = false
    await tabs.openSession({ path: "/p/a.jsonl", cwd: "/p" })
    const active = useShell.getState().activeWorkspaceId
    const sessionConn = useWorkspace.getState().connectionId
    expect(active).not.toBe(HOME_WORKSPACE_ID)
    expect(sessionConn).toBeTruthy()

    homeGate()
    await homeShow

    expect(useShell.getState().activeWorkspaceId).toBe(active)
    expect(useWorkspace.getState().connectionId).toBe(sessionConn)
    const tab = useShell.getState().workspaces.find((item) => item.id === active)
    expect(tab?.connectionId).toBe(sessionConn)
  })

  test("重新点仍在启动的标签时立即选中它，只启动一次", async () => {
    const tabs = useWorkspaceTabs()
    const slow = useShell.getState().newWorkspace("/slow", "", { background: true })
    const other = useShell.getState().newWorkspace("/other", "", { background: true })
    useShell.getState().updateWorkspace(slow.id, { sessionPath: "/slow/slow.jsonl" })
    useShell.getState().updateWorkspace(other.id, { sessionPath: "/other/other.jsonl" })
    model.deferOpen = true
    const first = tabs.show(slow.id)
    model.deferOpen = false
    await tabs.show(other.id)
    const again = tabs.show(slow.id)
    const selected = useShell.getState().activeWorkspaceId
    model.openGates[0]()
    await Promise.all([first, again])
    expect(selected).toBe(slow.id)
    expect(useWorkspace.getState().cwd).toBe("/slow")
    expect(model.opened).toHaveLength(2)
  })

  test("首页范围 A → B → A 时，旧请求的远程 ID 不能覆盖新连接", async () => {
    const tabs = useWorkspaceTabs()
    model.returnHostId = true
    model.deferOpen = true
    const first = tabs.openScope("/a", "project")
    model.deferOpen = false
    await tabs.openScope("/b", "project")
    const latest = tabs.openScope("/a", "project")
    const started = model.opened.length
    model.openGates[0]()
    await Promise.all([first, latest])
    const expected = `host:${model.opened[2]}`
    expect(started).toBe(3)
    expect(useShell.getState().workspaces.find(tab => tab.id === HOME_WORKSPACE_ID)?.connectionId).toBe(expected)
    expect(useWorkspace.getState().connectionId).toBe(expected)
  })

  test("旧项目的连接收尾时保留用户随后选中的项目", async () => {
    const tabs = useWorkspaceTabs()
    const tab = useShell.getState().newWorkspace("/slow", "", { background: true })
    useShell.getState().updateWorkspace(tab.id, { sessionPath: "/slow/slow.jsonl" })
    model.deferOpen = true
    const slow = tabs.selectProject("/slow")
    model.deferOpen = false
    await tabs.selectProject("/other")
    model.openGates[0]()
    await slow
    expect(useWorkspace.getState().cwd).toBe("/other")
  })

  test("分屏会话启动过程中切到另一个标签，连接就绪后保留新标签的焦点", async () => {
    const tabs = useWorkspaceTabs()
    await tabs.openSession({ path: "/source/source.jsonl", cwd: "/source" })
    model.deferOpen = true
    const split = tabs.splitSession("chat", "right")
    model.deferOpen = false
    await tabs.openSession({ path: "/next/next.jsonl", cwd: "/next" })
    const projected = useWorkspace.getState().connectionId
    model.openGates[0]()
    await split
    expect(useWorkspace.getState().connectionId).toBe(projected)
    expect(useWorkspace.getState().cwd).toBe("/next")
  })

  test("打开第二个会话不会关掉正在跑的第一个会话", async () => {
    const tabs = useWorkspaceTabs()
    await tabs.show(HOME_WORKSPACE_ID)
    await tabs.openSession({ path: "/p/a.jsonl", cwd: "/p" })
    const aConn = useWorkspace.getState().connectionId
    snap(aConn).transcript.running = true
    const before = alive()

    await tabs.openSession({ path: "/p/b.jsonl", cwd: "/p" })
    const bConn = useWorkspace.getState().connectionId

    expect(bConn).not.toBe(aConn)
    expect(model.closed).toEqual([])
    expect(alive()).toContain(aConn)
    expect(alive()).toContain(bConn)
    expect(before.every((id) => alive().includes(id))).toBe(true)
    expect(tabsFor(aConn).length).toBeGreaterThan(0)
  })

  test("切回旧会话复用它的连接，不重开、不关别的会话", async () => {
    const tabs = useWorkspaceTabs()
    await tabs.show(HOME_WORKSPACE_ID)
    await tabs.openSession({ path: "/p/a.jsonl", cwd: "/p" })
    const aConn = useWorkspace.getState().connectionId
    snap(aConn).transcript.running = true
    await tabs.openSession({ path: "/p/b.jsonl", cwd: "/p" })
    const bConn = useWorkspace.getState().connectionId
    const openedBefore = model.opened.length

    await tabs.openSession({ path: "/p/a.jsonl", cwd: "/p" })

    expect(useWorkspace.getState().connectionId).toBe(aConn)
    expect(model.opened.length).toBe(openedBefore)
    expect(model.closed).toEqual([])
    expect(alive()).toContain(bConn)
  })

  test("离开首页时，首页上正在跑的会话升格成标签页而不是被关掉", async () => {
    const tabs = useWorkspaceTabs()
    await tabs.show(HOME_WORKSPACE_ID)
    const homeConn = useWorkspace.getState().connectionId
    snap(homeConn).transcript.messages = [{ message: { role: "user" } }]
    snap(homeConn).transcript.running = true

    // 打开一个真实会话标签页，首页应当被升格而不是清掉。
    await tabs.openSession({ path: "/p/a.jsonl", cwd: "/p" })

    expect(model.closed).not.toContain(homeConn)
    expect(alive()).toContain(homeConn)
    expect(tabsFor(homeConn).length).toBeGreaterThan(0)
  })

  test("点回一个已开的标签页时，首页上正在跑的会话也不会被关掉", async () => {
    const tabs = useWorkspaceTabs()
    await tabs.show(HOME_WORKSPACE_ID)
    await tabs.openSession({ path: "/p/a.jsonl", cwd: "/p" })
    const aTab = useShell.getState().workspaces.find((w) => w.connectionId === useWorkspace.getState().connectionId)!

    // 回到首页并让它真的在跑
    await tabs.create()
    const homeConn = useWorkspace.getState().connectionId
    snap(homeConn).transcript.messages = [{ message: { role: "user" } }]
    snap(homeConn).transcript.running = true

    // 点标题栏里已经开着的那个会话标签页
    await tabs.show(aTab.id)

    expect(model.closed).not.toContain(homeConn)
    expect(alive()).toContain(homeConn)
    expect(tabsFor(homeConn).length).toBeGreaterThan(0)
  })

  test("孤儿连接被收养成后台标签页（changeSession swap 不再丢会话）", async () => {
    const tabs = useWorkspaceTabs()
    await tabs.show(HOME_WORKSPACE_ID)
    await tabs.openSession({ path: "/p/a.jsonl", cwd: "/p" })
    const aConn = useWorkspace.getState().connectionId
    snap(aConn).transcript.running = true
    snap(aConn).transcript.messages = [{ message: { role: "user" } }]

    // 模拟 changeSession swap 出来的新连接：活着，但没有任何标签页持有它。
    const orphan = "/p#orphan-1"
    model.connections.set(orphan, { cwd: "/p" })
    patch(orphan, { connection: "online", state: { sessionFile: "/p/orphan.jsonl" }, transcript: { messages: [{ id: "user", message: { role: "user" } }], running: true } as never })

    // liveSessions 变化会触发 effects 里的 reconcileOrphans；测试里直接调控制器入口。
    tabs.reconcile()
    expect(useShell.getState().workspaces.some(w => w.connectionId === orphan)).toBe(true)
    // 它不该被 close，也不影响 A
    expect(model.closed).not.toContain(orphan)
    expect(alive()).toContain(aConn)
  })

  test("对账跳过空连接分配的 JSONL 路径，开始对话后才加一个标签页", async () => {
    const tabs = useWorkspaceTabs()
    await tabs.openSession({ path: "/p/current.jsonl", cwd: "/p" })
    const active = useShell.getState().activeWorkspaceId
    const ids = ["/p#unused-ask", "/p#unused-task", "/p#loading-history"]
    for (const id of ids) {
      model.connections.set(id, { cwd: "/p" })
      patch(id, { connection: "online", state: { sessionFile: `${id}.jsonl`, messageCount: 0 } })
    }
    patch(ids[1], { transcript: { messages: [{ id: "queued-preview", message: { role: "user", content: "尚未提交" } }], running: false, compacting: false } })
    model.unconfirmedPreview = ids[2]
    patch(ids[2], { transcript: { messages: [{ id: "history-preview", message: { role: "user", content: "预读的旧会话" } }], running: false, compacting: false } })
    tabs.reconcile()
    expect(useShell.getState().workspaces.map(w => w.id)).toEqual([active, HOME_WORKSPACE_ID])
    expect(alive()).toEqual(expect.arrayContaining(ids))

    patch(ids[0], { transcript: { messages: [{ id: "user", message: { role: "user", content: "分析一下" } }], running: true, compacting: false } })
    tabs.reconcile()
    tabs.reconcile()
    expect(tabsFor(ids[0])).toHaveLength(1)
    expect(tabsFor(ids[1])).toHaveLength(0)
    expect(tabsFor(ids[2])).toHaveLength(0)
    expect(useShell.getState().activeWorkspaceId).toBe(active)
  })

  test("后台任务准备期间不占标签，首条消息发送失败时回收空连接", async () => {
    const tabs = useWorkspaceTabs()
    const id = await tabs.openBackground("/p")
    expect(alive()).toContain(id)
    expect(tabsFor(id)).toHaveLength(0)

    model.failPrompt = true
    await expect(tabs.openBackground("/p", { prompt: "开始任务" })).rejects.toThrow("发送失败")
    expect(model.closed).toContain(model.opened.at(-1)!)
    expect(useShell.getState().workspaces.map(w => w.id)).toEqual([HOME_WORKSPACE_ID])
  })

  test("点到已断开且没有会话文件的旧标签，移除它并保留当前对话", async () => {
    const tabs = useWorkspaceTabs()
    await tabs.openSession({ path: "/p/current.jsonl", cwd: "/p" })
    const active = useShell.getState().activeWorkspaceId
    const connectionId = useWorkspace.getState().connectionId
    const stale = useShell.getState().newWorkspace("/p", "/p#gone", { background: true })

    await tabs.show(stale.id)

    expect(useShell.getState().workspaces.some(w => w.id === stale.id)).toBe(false)
    expect(useShell.getState().activeWorkspaceId).toBe(active)
    expect(useWorkspace.getState().connectionId).toBe(connectionId)
    expect(model.opened).toEqual([connectionId])
  })

  test.each(["退回新路径", "原路径已不存在"])("休眠标签无法恢复时移除空页（%s）", async (mode) => {
    const tabs = useWorkspaceTabs()
    await tabs.openSession({ path: "/p/current.jsonl", cwd: "/p" })
    const active = useShell.getState().activeWorkspaceId
    const connectionId = useWorkspace.getState().connectionId
    const stale = useShell.getState().newWorkspace("/p", "", { background: true })
    const missing = "/p/missing.jsonl"
    if (mode === "退回新路径") model.unreadableSession = missing
    else {
      model.emptySession = missing
      model.missingFile = missing
    }
    useShell.getState().updateWorkspace(stale.id, { sessionPath: missing })

    await expect(tabs.show(stale.id)).rejects.toThrow("无法打开原会话")

    expect(useShell.getState().workspaces.some(w => w.id === stale.id)).toBe(false)
    expect(useShell.getState().activeWorkspaceId).toBe(active)
    expect(useWorkspace.getState().connectionId).toBe(connectionId)
    expect(alive()).toEqual([connectionId])
  })

  test("可以打开已落盘但尚未发消息的独立工作树会话", async () => {
    const tabs = useWorkspaceTabs()
    const path = "/sessions/empty-worktree.jsonl"
    model.emptySession = path
    await tabs.openSession({ path, cwd: "/worktree" })
    const active = useShell.getState().workspaces.find(w => w.id === useShell.getState().activeWorkspaceId)!
    expect(active.sessionPath).toBe(path)
    expect(snap(active.connectionId).state).toEqual({ sessionFile: path, messageCount: 0 })
  })

  test("后台接回已有历史时复用休眠标签页，不创建重复标签", async () => {
    const tabs = useWorkspaceTabs()
    const path = "/p/earlier.jsonl"
    const dormant = useShell.getState().newWorkspace("/p", "", { background: true })
    useShell.getState().updateWorkspace(dormant.id, { sessionPath: path })

    const connectionId = await tabs.openBackground("/p", { sessionPath: path })
    tabs.reconcile()

    expect(tabsFor(connectionId)).toEqual([dormant.id])
    expect(useShell.getState().workspaces.find(w => w.id === dormant.id)?.sessions.chat.connectionId).toBe(connectionId)
    expect(useShell.getState().activeWorkspaceId).toBe(HOME_WORKSPACE_ID)
  })

  test("关掉的标签页不会被对账当成孤儿再收养回来（连接还在 abort 时也一样）", async () => {
    const tabs = useWorkspaceTabs()
    await tabs.show(HOME_WORKSPACE_ID)
    await tabs.openSession({ path: "/p/a.jsonl", cwd: "/p" })
    const aConn = useWorkspace.getState().connectionId
    snap(aConn).transcript.messages = [{ message: { role: "user" } }]
    snap(aConn).transcript.running = true
    const aTab = useShell.getState().workspaces.find(w => w.connectionId === aConn)!
    // 前台在另一条会话上：关掉 a 时它已经不在任何标签页里，连接却还在（abort 中）。
    await tabs.openSession({ path: "/p/b.jsonl", cwd: "/p" })

    model.deferClose = true
    const pending = tabs.close(aTab.id)
    expect(useShell.getState().workspaces.some(w => w.id === aTab.id)).toBe(false)

    // 这段窗口里对账跑一次：已经关掉的连接不能再被收养成一个新标签页，
    // 否则点一次 × 就换回来一个同样的标签页——「标签页永远关不完」。
    tabs.reconcile()
    expect(useShell.getState().workspaces.some(w => w.connectionId === aConn)).toBe(false)

    model.releaseClose?.()
    model.deferClose = false
    await pending
    expect(model.closed).toContain(aConn)
    expect(alive()).not.toContain(aConn)
  })

  test("连接预算：超过上限时空闲后台连接被休眠，标签页保留 sessionPath", async () => {
    const tabs = useWorkspaceTabs()
    await tabs.show(HOME_WORKSPACE_ID)
    // 直接塞 MAX_LIVE_CONNECTIONS + 2 条空闲、有正文的连接（超过 MAX_LIVE_CONNECTIONS）
    const ids: string[] = []
    for (let i = 0; i < MAX_LIVE_CONNECTIONS + 2; i += 1) {
      const id = `/p#idle-${i}`
      model.connections.set(id, { cwd: "/p" })
      patch(id, { connection: "online", state: { sessionFile: `/p/idle-${i}.jsonl` }, transcript: { messages: [{ id: "user", message: { role: "user" } }], running: false } as never })
      const w = useShell.getState().newWorkspace("/p", id, { background: true })
      ids.push(id); void w
    }
    // reconcile 会顺带执行连接预算（生产里由 effects 在 liveSessions 变化时触发）
    tabs.reconcile()
    const dormant = ids.filter(id => !alive().includes(id))
    expect(dormant.length).toBeGreaterThan(0)
    for (const id of dormant) {
      const w = useShell.getState().workspaces.find(item => item.sessionPath?.includes(id.split("#")[1].replace("idle-", "idle-")))
      void w
    }
    // 休眠后：标签页还在（连接已摘除），sessionPath 留着以便复活
    const dormantTabs = useShell.getState().workspaces.filter(w => !w.connectionId && w.sessionPath)
    expect(dormantTabs.length).toBeGreaterThanOrEqual(dormant.length)
  })

  test("连接预算回收空白标签时不把预分配的路径存成历史会话", async () => {
    const tabs = useWorkspaceTabs()
    await tabs.openSession({ path: "/p/current.jsonl", cwd: "/p" })
    const active = useShell.getState().activeWorkspaceId
    const blankId = "/p#unused"
    model.connections.set(blankId, { cwd: "/p" })
    patch(blankId, { connection: "online", state: { sessionFile: "/p/unused.jsonl", messageCount: 0 } })
    const blank = useShell.getState().newWorkspace("/p", blankId, { background: true })
    for (let i = 0; i < MAX_LIVE_CONNECTIONS; i++) {
      const id = `/p#busy-${i}`
      model.connections.set(id, { cwd: "/p" })
      patch(id, { connection: "online", transcript: { messages: [], running: true, compacting: false } })
    }

    tabs.reconcile()
    expect(model.closed).toEqual([blankId])
    expect(useShell.getState().workspaces.some(w => w.id === blank.id)).toBe(false)
    expect(useShell.getState().activeWorkspaceId).toBe(active)
  })

  test("openBackground：自动化后台会话不抢焦点、能收 prompt", async () => {
    const tabs = useWorkspaceTabs()
    await tabs.show(HOME_WORKSPACE_ID)
    await tabs.openSession({ path: "/p/a.jsonl", cwd: "/p" })
    const before = useShell.getState().activeWorkspaceId

    const conn = await tabs.openBackground("/p", { prompt: "跑个任务" })

    expect(alive()).toContain(conn)
    expect(useShell.getState().activeWorkspaceId).toBe(before)
    // 新后台标签页存在且拿到 prompt
    const tab = useShell.getState().workspaces.find(w => w.connectionId === conn)
    expect(tab).toBeTruthy()
    expect(snap(conn).transcript.messages.some(m => (m as { message: { content?: string } }).message.content === "跑个任务")).toBe(true)
  })

  test("休眠标签页激活时按 sessionPath 复活原会话", async () => {
    const tabs = useWorkspaceTabs()
    await tabs.show(HOME_WORKSPACE_ID)
    await tabs.openSession({ path: "/p/a.jsonl", cwd: "/p" })
    const aConn = useWorkspace.getState().connectionId
    const aTab = useShell.getState().workspaces.find(w => w.connectionId === aConn)!

    // 模拟休眠：连接死了，sessionPath 留在标签页上
    model.connections.delete(aConn)
    useShell.getState().updateWorkspace(aTab.id, { connectionId: "", sessionPath: "/p/a.jsonl" })
    useShell.getState().bindWorkspaceConnection(aTab.id, aConn)

    await tabs.show(aTab.id)

    // 复活：按 sessionPath 重连，而不是开一个空白新会话
    const revived = useShell.getState().workspaces.find(w => w.id === aTab.id)!
    expect(revived.sessionPath).toBe("/p/a.jsonl")
    // 连接被重新打开（同 id 重连也算复活：pi 进程重新拉起、会话按文件接回）
    expect(model.connections.has(aConn)).toBe(true)
    expect(useWorkspace.getState().connectionId).toBe(aConn)
  })

  test("新建会话（+）不影响任何已在跑的会话，并立即连上新 Pi 会话", async () => {
    const tabs = useWorkspaceTabs()
    await tabs.show(HOME_WORKSPACE_ID)
    await tabs.openSession({ path: "/p/a.jsonl", cwd: "/p" })
    const aConn = useWorkspace.getState().connectionId
    snap(aConn).transcript.running = true

    await tabs.create()

    expect(model.closed).toEqual([])
    expect(alive()).toContain(aConn)
    const home = useShell.getState().workspaces.find(w => w.id === HOME_WORKSPACE_ID)!
    expect(home.connectionId.startsWith("/p#")).toBe(true)
    expect(useWorkspace.getState().connection).toBe("online")
  })

  test("切项目带出那个项目上次的会话（header 上的会话是挂项目的）", async () => {
    const tabs = useWorkspaceTabs()
    await tabs.show(HOME_WORKSPACE_ID)
    await tabs.openSession({ path: "/p/a.jsonl", cwd: "/p" })
    const aConn = useWorkspace.getState().connectionId
    const aTab = useShell.getState().workspaces.find(w => w.connectionId === aConn)!

    // 切到另一个项目：没有该项目的会话，落到它的新会话首页。
    await tabs.selectProject("/q", "project")
    expect(useWorkspace.getState().cwd).toBe("/q")
    expect(useShell.getState().activeWorkspaceId).toBe(HOME_WORKSPACE_ID)

    // 切回项目 p：应带回 a 的标签页，复用连接、不重开。
    const openedBefore = model.opened.length
    await tabs.selectProject("/p", "project")
    expect(useShell.getState().activeWorkspaceId).toBe(aTab.id)
    expect(useWorkspace.getState().connectionId).toBe(aConn)
    expect(model.opened.length).toBe(openedBefore)
    expect(model.closed).not.toContain(aConn)
  })

  test("新建会话落在当前项目，而不是首页残留的旧范围", async () => {
    const tabs = useWorkspaceTabs()
    await tabs.show(HOME_WORKSPACE_ID)
    await tabs.openSession({ path: "/p/a.jsonl", cwd: "/p" })

    // 模拟：首页的 cwd 是别的项目（上次切项目留下的），当前在 /p 的会话里。
    useShell.getState().setWorkspaceCwd(HOME_WORKSPACE_ID, "/q")
    useShell.getState().bindWorkspaceConnection(HOME_WORKSPACE_ID, "")
    useWorkspace.getState().set({ cwd: "/p" })

    await tabs.create()

    const home = useShell.getState().workspaces.find(w => w.id === HOME_WORKSPACE_ID)!
    expect(home.cwd).toBe("/p")
    expect(useShell.getState().activeWorkspaceId).toBe(HOME_WORKSPACE_ID)
    expect(useWorkspace.getState().cwd).toBe("/p")
  })

  test("标签页被改到别的项目范围后，复活不会拿旧连接 id 去重起进程", async () => {
    const tabs = useWorkspaceTabs()
    await tabs.show(HOME_WORKSPACE_ID)
    await tabs.openSession({ path: "/p/a.jsonl", cwd: "/p" })
    const aConn = useWorkspace.getState().connectionId
    const aTab = useShell.getState().workspaces.find(w => w.connectionId === aConn)!
    snap(aConn).transcript.running = true

    // 复现「全局投影被 connect() 切到别的项目、标签页 cwd 跟着改掉」留下的不一致：
    // 标签页现在说自己在 /q，却还绑着 /p 里正在跑的 aConn。
    useShell.getState().setWorkspaceCwd(aTab.id, "/q")
    useShell.getState().updateWorkspace(aTab.id, { sessionPath: "/p/a.jsonl" })
    const openedBefore = model.opened.length

    await tabs.show(aTab.id)

    // Rust 的 pi_connect 对同一个 id 会先 stop_project：拿 aConn 去 pi_connect 就是把正在跑的会话杀掉。
    const newConn = useShell.getState().workspaces.find(w => w.id === aTab.id)!.connectionId
    expect(newConn).toBeTruthy()
    expect(newConn).not.toBe(aConn)
    expect(model.opened.length).toBe(openedBefore + 1)
    expect(model.opened.at(-1)).toBe(newConn)
    expect(model.connections.get(newConn)?.cwd).toBe("/q")
    // 旧会话原封不动：没被关、没被重起，留给对账收养。
    expect(model.closed).not.toContain(aConn)
    expect(alive()).toContain(aConn)
    expect(snap(aConn).transcript.running).toBe(true)
    // /p 的会话文件不能被拿到 /q 的进程里去打开。
    expect(snap(newConn).state).toBeNull()
    expect(useWorkspace.getState().connectionId).toBe(newConn)
  })

  test("标签页绑着同项目的活连接时，cwd 仍跟着投影走（写法差别不算换项目）", async () => {
    const tabs = useWorkspaceTabs()
    await tabs.show(HOME_WORKSPACE_ID)
    await tabs.openSession({ path: "/p/a.jsonl", cwd: "/p" })
    const aConn = useWorkspace.getState().connectionId
    const aTab = useShell.getState().workspaces.find(w => w.connectionId === aConn)!

    await tabs.show(aTab.id)

    expect(useShell.getState().workspaces.find(w => w.id === aTab.id)!.connectionId).toBe(aConn)
    expect(useWorkspace.getState().connectionId).toBe(aConn)
    expect(model.opened.filter(id => id === aConn).length).toBe(1)
  })

  test("tabMayFollowScope：只有绑着别的项目的活连接时不跟", async () => {
    const { tabMayFollowScope } = await import("../src/features/shell/use-workspace-tabs")
    // 没绑连接 / 绑的连接已经不在：跟（休眠标签页、刚被关掉的面）
    expect(tabMayFollowScope({ connectionId: "" }, "/q")).toBe(true)
    expect(tabMayFollowScope({ connectionId: "/p#gone" }, "/q")).toBe(true)
    // 绑着本范围的活连接：跟（只是路径写法不同）
    await useWorkspaceTabs().openSession({ path: "/p/a.jsonl", cwd: "/p" })
    const aConn = useWorkspace.getState().connectionId
    expect(tabMayFollowScope({ connectionId: aConn }, "/p")).toBe(true)
    expect(tabMayFollowScope({ connectionId: aConn }, "/p/")).toBe(true)
    // 绑着 /p 的活连接，全局投影却切到了 /q：不跟 —— 跟了就是拿 aConn 去 /q 重起进程。
    expect(tabMayFollowScope({ connectionId: aConn }, "/q")).toBe(false)
  })

  test("openSession 的进程起不来时关掉为它开的标签页，不停在空的离线会话上", async () => {
    const tabs = useWorkspaceTabs()
    await tabs.show(HOME_WORKSPACE_ID)
    await tabs.openSession({ path: "/p/a.jsonl", cwd: "/p" })
    const aConn = useWorkspace.getState().connectionId
    const aTabId = useShell.getState().activeWorkspaceId

    model.failOpen = true
    await expect(tabs.openSession({ path: "/p/b.jsonl", cwd: "/p" })).rejects.toThrow("连接失败")

    // 为 b 开的标签页不在了，画面回到 a。
    expect(useShell.getState().workspaces.some(w => w.sessionPath === "/p/b.jsonl")).toBe(false)
    expect(useShell.getState().activeWorkspaceId).toBe(aTabId)
    expect(useWorkspace.getState().connectionId).toBe(aConn)
    expect(alive()).toEqual([aConn])
  })

  test("openSession 遇到失效目录时回滚原项目范围，不留下幽灵项目也不重复报错", async () => {
    const tabs = useWorkspaceTabs()
    await tabs.show(HOME_WORKSPACE_ID)
    model.opened.length = 0
    model.failCwd = "/missing/ghost-project"

    await expect(
      tabs.openSession({ path: "/p/broken.jsonl", cwd: "/missing/ghost-project" }),
    ).rejects.toThrow("工作目录不可用")

    expect(useWorkspace.getState().cwd).toBe("/p")
    expect(useShell.getState().activeWorkspaceId).toBe(HOME_WORKSPACE_ID)
    expect(useShell.getState().workspaces.some(w => w.cwd === "/missing/ghost-project")).toBe(false)
    // 只尝试过一次失效目录连接，回滚不会对失效目录再次起连接或重复 report。
    expect(model.opened.filter(id => id.startsWith("/missing/ghost-project#"))).toHaveLength(1)
    expect(model.reported).toEqual([])
  })

  test("openSession 遇到旧版 shadow-git 工作树路径时自动回落到当前项目", async () => {
    const tabs = useWorkspaceTabs()
    const legacy = "/Users/erkelost/Library/Application Support/ai.pi.gui/shadow-git/v3/worktrees/b2eb5776/90fc2570f2241936"
    await tabs.openSession({ path: "/p/legacy.jsonl", cwd: legacy })

    expect(useWorkspace.getState().cwd).toBe("/p")
    expect(model.opened.every(id => id.startsWith("/p#"))).toBe(true)
  })

  test("openBackground 不把别的项目的连接写成这个项目的路由", async () => {
    const tabs = useWorkspaceTabs()
    await tabs.show(HOME_WORKSPACE_ID)
    await tabs.openSession({ path: "/p/a.jsonl", cwd: "/p" })
    const aConn = useWorkspace.getState().connectionId
    expect(model.projectActive.get("/p")).toBe(aConn)

    const conn = await tabs.openBackground("/q", { prompt: "跑个任务" })
    void conn
    expect(model.projectActive.get("/q")).not.toBe(aConn)
    expect(model.projectActive.get("/q")).toBeUndefined()
    expect(model.projectActive.get("/p")).toBe(aConn)
  })

  test("刚关掉的标签页还在 abort 时又点开它：等它关完再起进程，同一个会话不会有两个写者", async () => {
    const tabs = useWorkspaceTabs()
    await tabs.show(HOME_WORKSPACE_ID)
    await tabs.openSession({ path: "/p/a.jsonl", cwd: "/p" })
    const aConn = useWorkspace.getState().connectionId
    const aTabId = useShell.getState().activeWorkspaceId
    snap(aConn).transcript.running = true

    // 关标签页：真实实现里会话在跑，closeConnection 要先 abort（这里拉长这段窗口）。
    model.deferClose = true
    const closing = tabs.close(aTabId)
    for (let i = 0; i < 100 && !model.closing.has(aConn); i += 1) await new Promise((resolve) => setTimeout(resolve, 5))
    expect(model.closing.has(aConn)).toBe(true)
    expect(alive()).toContain(aConn)

    // 窗口里再点开同一个会话：不能现在就起第二个进程写 a.jsonl。
    const reopening = tabs.openSession({ path: "/p/a.jsonl", cwd: "/p" })
    await new Promise((resolve) => setTimeout(resolve, 10))
    // 窗口里没有任何新进程打开 a.jsonl（首页自己起一条空连接是另一回事）。
    const writers = [...model.connections.keys()].filter((id) => model.snapshots.get(id)?.state?.sessionFile === "/p/a.jsonl")
    expect(writers).toEqual([aConn])
    expect(model.sessionOwners.get("/p/a.jsonl")).toBe(aConn)

    model.releaseClose!()
    await closing
    await reopening
    // 关完之后才复活：新进程接的是 a.jsonl，旧的已经不在了。
    expect(alive()).not.toContain(aConn)
    const reopened = useWorkspace.getState().connectionId
    expect(reopened).toBeTruthy()
    expect(reopened).not.toBe(aConn)
    expect(model.sessionOwners.get("/p/a.jsonl")).toBe(reopened)
  })

  test("休眠标签页记的会话已经活在别的连接上时，直接接上那条连接，不起第二个进程", async () => {
    const tabs = useWorkspaceTabs()
    await tabs.show(HOME_WORKSPACE_ID)
    await tabs.openSession({ path: "/p/a.jsonl", cwd: "/p" })
    const aConn = useWorkspace.getState().connectionId
    snap(aConn).transcript.running = true
    const openedBefore = model.opened.length

    // 另一个标签页指向同一个会话，但它的连接已经没了（swap 的进程没起来 / 预算休眠）。
    const staleTab = useShell.getState().newWorkspace("/p", "/p#dead")
    useShell.getState().updateWorkspace(staleTab.id, { connectionId: "/p#dead", sessionPath: "/p/a.jsonl" })

    await tabs.show(staleTab.id)

    // 没有新进程，没有第二个写者：标签页接回 aConn。
    expect(model.opened.length).toBe(openedBefore)
    expect(useShell.getState().workspaces.find(w => w.id === staleTab.id)!.connectionId).toBe(aConn)
    expect(useWorkspace.getState().connectionId).toBe(aConn)
    expect(model.closed).toEqual([])
    expect(snap(aConn).transcript.running).toBe(true)
  })

  test("从空闲首页打开历史会话时先同步升格标签页（带标题），避免切换完成后卸载重挂闪屏", async () => {
    const tabs = useWorkspaceTabs()
    await tabs.show(HOME_WORKSPACE_ID)
    const homeConn = useWorkspace.getState().connectionId

    await tabs.openSession({ path: "/p/history.jsonl", cwd: "/p", title: "历史会话标题" })

    const activeId = useShell.getState().activeWorkspaceId
    expect(activeId).not.toBe(HOME_WORKSPACE_ID)
    const activeTab = useShell.getState().workspaces.find(w => w.id === activeId)!
    expect(activeTab.connectionId).toBe(homeConn)
    expect(activeTab.sessionPath).toBe("/p/history.jsonl")
    expect(activeTab.title).toBe("历史会话标题")
  })
})
