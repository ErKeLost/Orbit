import { beforeEach, describe, expect, mock, test } from "bun:test"
import { hydrate, reduceEvent, type Transcript } from "../src/lib/protocol"
import { useWorkspace } from "../src/lib/store"

/**
 * 「屏幕上这份消息属于哪个会话」的守卫（`rpc-core` 的 transcriptOwners / loadMessages 代际）。
 *
 * RPC 层在这里用一份可控的假 pi 代替：`pi_send` 按 pi 的顺序回答 `get_state`，`session_project`
 * 按会话文件给出一份消息。要复现的是「切换会话时各路异步各走各的」：
 *
 * 1. `get_state` 回来说 pi 已经在另一个会话上了，而新会话的历史还没放上来 —— 旧消息不能
 *    冒充新会话，更不能写进新会话的缓存（下次打开它就是错的内容、错的标题）；
 * 2. 切换前先画上的缓存正文不能写进**旧**会话的缓存条目；
 * 3. A 的装载在飞时切到 B：B 的装载不能被 A 的 promise 吞掉，最后留在连接上的必须是 B。
 */

type RpcState = { sessionFile: string; messageCount: number; isStreaming: boolean; isCompacting: boolean; model: { provider: string; id: string } }
type Script = {
  /** 每次回答 `get_state` 时 pi 在哪个会话上。 */
  session: string
  /** 会话文件 → 第一条用户消息的文本。 */
  files: Map<string, string>
  /** 把第 n 次 `get_state` 的回答压住，直到放开（模拟 pi 还在加载）。 */
  holdGetState: number
  release: (() => void) | null
  getStates: number
  /** The active Pi branch, when the file has multiple equal-length leaves. */
  branch?: string
  stampVersion: number
  onProject?: () => void
  /** 发到 pi 的命令：type，prompt 再带上正文。 */
  sent: string[]
}

const script: Script = { session: "", files: new Map(), holdGetState: 0, release: null, getStates: 0, stampVersion: 1, sent: [] }
const A = "/s/a.jsonl"
const B = "/s/b.jsonl"

mock.module("../src/lib/native", () => ({
  invoke: async (command: string, args?: Record<string, unknown>) => {
    if (command === "pi_send") {
      const rpc = args!.command as { id: string; type: string; message?: string }
      const project = args!.project as string
      script.sent.push(rpc.type === "prompt" ? `prompt ${rpc.message}` : rpc.type)
      // pi 按顺序处理命令：答案在收到命令那一刻就定了，只是可以晚一点才回来。
      const data = rpc.type === "get_state" ? state() : rpc.type === "get_messages"
        ? { messages: [{ role: "user", content: script.branch, timestamp: 1 }] } : undefined
      if (rpc.type === "get_state") {
        script.getStates += 1
        if (script.holdGetState === script.getStates) await new Promise<void>((resolve) => { script.release = resolve })
      }
      const core = await import("../src/lib/rpc-core")
      core.dispatch({ type: "response", id: rpc.id, success: true, command: rpc.type, data } as never, project)
      return
    }
    if (command === "session_stamp") return { size: 1, mtimeMs: script.stampVersion }
    if (command === "session_project") {
      script.onProject?.()
      const text = script.files.get(args!.sessionPath as string)
      if (text === undefined) return { messages: [], count: 0, exact: false }
      const message = { role: "user", content: text, timestamp: 1 }
      return { messages: [message], count: 1, exact: script.branch === undefined }
    }
    throw new Error(`unexpected invoke: ${command}`)
  },
}))

function state(): RpcState {
  return { sessionFile: script.session, messageCount: 1, isStreaming: false, isCompacting: false, model: { provider: "p", id: "m" } }
}

const core = await import("../src/lib/rpc-core")

const firstText = (transcript: Transcript) => {
  const first = transcript.messages[0]?.message.content
  return typeof first === "string" ? first : ""
}
const snapshot = (id: string) => core.snapshots.get(id)!
const seed = (id: string, sessionFile: string, text: string) => {
  core.snapshots.set(id, { ...core.fresh(), state: state(), transcript: hydrate([{ role: "user", content: text, timestamp: 1 }]) })
  core.snapshots.get(id)!.state!.sessionFile = sessionFile
  core.ownTranscript(id, sessionFile)
}

beforeEach(() => {
  core.snapshots.clear()
  core.transcriptOwners.clear()
  core.transcriptCache.clear()
  core.forgetCachedTranscript(A)
  core.forgetCachedTranscript(B)
  core.syncedModes.clear()
  script.session = A
  script.files = new Map([[A, "A 的消息"], [B, "B 的消息"]])
  script.holdGetState = 0
  script.release = null
  script.getStates = 0
  script.branch = undefined
  script.onProject = undefined
  script.stampVersion = 1
  script.sent = []
})

describe("patch：pi 换了会话，旧消息不冒充新会话", () => {
  test("登记过的 transcript 在会话变更好之后被换成骨架屏，归属作废", () => {
    seed("c", A, "A 的消息")
    core.patch("c", { state: { ...state(), sessionFile: B } })
    expect(snapshot("c").transcript.messages).toHaveLength(0)
    expect(snapshot("c").transcript.loading).toBe(true)
    expect(core.transcriptOwner("c")).toBeUndefined()
  })

  test("从没登记过归属的连接维持原样（启动后只靠事件长出来的会话）", () => {
    core.snapshots.set("d", { ...core.fresh(), transcript: hydrate([{ role: "user", content: "x", timestamp: 1 }]) })
    core.patch("d", { state: { ...state(), sessionFile: B } })
    expect(firstText(snapshot("d").transcript)).toBe("x")
  })

  test("切换前先画上的缓存正文（pending）不会被这次状态落点换掉；落到同一个会话就算确认", () => {
    seed("c", A, "A 的消息")
    core.ownTranscript("c", B, { pending: true })
    core.patch("c", { transcript: hydrate([{ role: "user", content: "B 的消息", timestamp: 1 }]) })
    // 状态还在 A 上：预告留着
    core.patch("c", { state: { ...state(), sessionFile: A } })
    expect(firstText(snapshot("c").transcript)).toBe("B 的消息")
    // 状态落到 B：确认
    core.patch("c", { state: { ...state(), sessionFile: B } })
    expect(firstText(snapshot("c").transcript)).toBe("B 的消息")
    expect(core.transcriptOwner("c")).toEqual({ sessionFile: B, pending: false })
  })

  test("预告是给 B 的，状态却落到了第三个会话：预告作废", () => {
    seed("c", A, "A 的消息")
    core.ownTranscript("c", B, { pending: true })
    core.patch("c", { transcript: hydrate([{ role: "user", content: "B 的消息", timestamp: 1 }]) })
    core.patch("c", { state: { ...state(), sessionFile: "/s/c.jsonl" } })
    expect(snapshot("c").transcript.messages).toHaveLength(0)
  })
})

describe("patch：transcript 缓存只收属于自己的会话", () => {
  test("切换前先画上的新会话正文不会写进旧会话的缓存条目", () => {
    const a = hydrate([{ role: "user", content: "A 的消息", timestamp: 1 }])
    const b = hydrate([{ role: "user", content: "B 的消息", timestamp: 1 }])
    core.rememberTranscript(A, a, undefined, 1)
    core.rememberTranscript(B, b, undefined, 1)
    seed("c", A, "A 的消息")
    // changeSessionOnce 的预画：此时 pi 的状态还在 A
    const pre = hydrate([{ role: "user", content: "B 的消息", timestamp: 1 }])
    core.ownTranscript("c", B, { pending: true })
    core.patch("c", { transcript: pre, error: null })
    expect(firstText(core.cachedTranscript(A)!)).toBe("A 的消息")
    expect(core.transcriptCache.get(A)!.dirty).toBe(false)
    // 状态落到 B 之后，B 的缓存跟着连接走
    core.patch("c", { state: { ...state(), sessionFile: B } })
    core.patch("c", { transcript: reduceEvent(snapshot("c").transcript, { type: "prompt_submitted" }) })
    expect(core.cachedTranscript(B)).toBe(snapshot("c").transcript)
  })

  test("被换成骨架屏的孤儿不会把空内容写进新会话的缓存", () => {
    const b = hydrate([{ role: "user", content: "B 的消息", timestamp: 1 }])
    core.rememberTranscript(B, b, undefined, 1)
    seed("c", A, "A 的消息")
    core.patch("c", { state: { ...state(), sessionFile: B } })
    expect(firstText(core.cachedTranscript(B)!)).toBe("B 的消息")
    expect(core.transcriptCache.get(B)!.dirty).toBe(false)
  })
})

describe("loadMessages：后到的装载接管，而不是被前一个吞掉", () => {
  test("A 的装载被压在 get_state 上时切到 B，连接最后停在 B", async () => {
    seed("c", A, "A 的消息")
    // A 那次装载的 get_state 会被压住，回来时说的是 A（发出时的事实）。
    script.holdGetState = 1
    const loadA = core.loadMessages("c", A).catch(() => undefined)
    // 等 A 的装载走到 get_state（primeProjection → refresh）
    await waitFor(() => script.getStates === 1 && script.release !== null)
    script.session = B
    const loadB = core.loadMessages("c", B)
    script.release!()
    await Promise.all([loadA, loadB])

    expect(snapshot("c").state?.sessionFile).toBe(B)
    expect(firstText(snapshot("c").transcript)).toBe("B 的消息")
    expect(core.transcriptOwner("c")).toEqual({ sessionFile: B, pending: false })
  })
})

describe("disk projection cache", () => {
  test("an equal-count sibling in the same unchanged file still comes from the active worker", async () => {
    script.branch = "first leaf"
    await core.loadMessages("c", A)
    expect(firstText(snapshot("c").transcript)).toBe("first leaf")
    script.branch = "other leaf"
    await core.loadMessages("c", A)
    expect(firstText(snapshot("c").transcript)).toBe("other leaf")
    expect(script.sent.filter(type => type === "get_messages")).toHaveLength(2)
  })

  test("an append during prefetch cannot certify the old bytes with the newer stamp", async () => {
    script.onProject = () => { script.stampVersion = 2 }
    await core.primeProjection(A)
    script.files.set(A, "updated")
    await core.loadMessages("c", A)
    expect(firstText(snapshot("c").transcript)).toBe("updated")
  })

  test("forgetting a projection while it is being read prevents a late cache write", async () => {
    script.onProject = () => core.forgetCachedTranscript(A)
    expect(await core.primeProjection(A)).toBeUndefined()
    expect(core.cachedTranscript(A)).toBeUndefined()
  })

  test("an unchanged linear file is read once across prefetch and load", async () => {
    let projections = 0
    script.onProject = () => { projections++ }
    await Promise.all([core.primeProjection(A), core.primeProjection(A)])
    await core.loadMessages("c", A)
    expect(projections).toBe(1)
    expect(script.sent).not.toContain("get_messages")
  })

  test("a branched file still previews immediately and keeps the reference when Pi agrees", async () => {
    script.branch = "A 的消息"
    const primed = await core.primeProjection(A)
    expect(primed?.exact).toBe(false)
    expect(firstText(primed!.transcript)).toBe("A 的消息")
    expect(core.cachedTranscript(A)).toBeUndefined()
    expect(core.cachedPreviewTranscript(A)).toBe(primed!.transcript)

    await core.loadMessages("c", A)
    // Authoritative reconciliation still queried Pi, and reused the identical preview reference.
    expect(script.sent.filter(type => type === "get_messages")).toHaveLength(1)
    expect(snapshot("c").transcript).toBe(primed!.transcript)
    expect(core.transcriptOwner("c")).toEqual({ sessionFile: A, pending: false })
  })

  test("loadMessages skips get_state when knownState is already supplied", async () => {
    await core.primeProjection(A)
    await core.loadMessages("c", A, state() as never)
    expect(script.sent).not.toContain("get_state")
    expect(script.sent).not.toContain("get_messages")
    expect(firstText(snapshot("c").transcript)).toBe("A 的消息")
  })
})

describe("ensureSessionModes：切回标签页不再每次重发四条 /gui-*", () => {
  const modePrompts = () => script.sent.filter(entry => entry.startsWith("prompt /gui-")).length

  test("同一组开关只同步一次；并发调用共用同一轮", async () => {
    seed("c", A, "A 的消息")
    await Promise.all([core.ensureSessionModes("c"), core.ensureSessionModes("c")])
    expect(modePrompts()).toBe(4)
    await core.ensureSessionModes("c")
    expect(modePrompts()).toBe(4)
  })

  test("开关或会话变了才再同步一轮", async () => {
    seed("c", A, "A 的消息")
    await core.ensureSessionModes("c")
    expect(modePrompts()).toBe(4)
    useWorkspace.getState().set({ multiAgentEnabled: !useWorkspace.getState().multiAgentEnabled })
    await core.ensureSessionModes("c")
    expect(modePrompts()).toBe(8)
    core.patch("c", { state: { ...state(), sessionFile: B } })
    await core.ensureSessionModes("c")
    expect(modePrompts()).toBe(12)
  })
})

async function waitFor(condition: () => boolean) {
  for (let i = 0; i < 200 && !condition(); i += 1) await new Promise((resolve) => setTimeout(resolve, 5))
  if (!condition()) throw new Error("condition not met")
}
