// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest"

const deps = vi.hoisted(() => ({
  invoke: vi.fn(),
  sendAudio: vi.fn(),
  log: vi.fn(),
  backlog: 0,
  mobile: true,
  prepare: vi.fn(async () => {}),
  mic: vi.fn(),
  player: vi.fn(),
  openSession: vi.fn(async () => {}),
}))
vi.mock("@/lib/native", () => ({ invoke: deps.invoke }))
vi.mock("@/lib/remote-runtime", () => ({
  sendRemoteAudio: deps.sendAudio,
  sendRemoteLog: deps.log,
  remoteRouteDescription: () => "局域网 192.168.1.5:12200",
  remoteBacklogBytes: () => deps.backlog,
}))
vi.mock("@/lib/runtime", () => ({ mobileRuntime: () => deps.mobile }))
vi.mock("@/lib/remote-workspace", () => ({ remoteCanInvoke: () => true }))
vi.mock("@/lib/store", () => ({ useWorkspace: { getState: () => ({ cwd: "/project" }) } }))
vi.mock("./handoff", () => ({
  beginFreshVoiceSession: deps.openSession,
  cancelVoiceSessionOpening: vi.fn(),
  haltVoiceWork: vi.fn(),
  handToAgent: vi.fn(async () => "no"),
}))
vi.mock("./prism-mic", () => ({
  PrismMic: class {
    constructor(handlers: { onAudio: (audio: string) => void }) { deps.mic(handlers) }
    async start() {}
    stop() {}
  },
}))
vi.mock("./pcm-player", () => ({
  PcmPlayer: class {
    constructor(_onLevel: (level: number) => void, onDrained: () => void) { deps.player(this, onDrained) }
    playing = false
    prepare = deps.prepare
    push(_audio: string, _itemId: string) { this.playing = true }
    stop() { this.playing = false; return { itemId: "", heardMs: 0 } }
    async close() {}
  },
}))

import { VoiceCall } from "./call"
import { deliverVoiceEvent } from "@/lib/voice-remote"

let call: VoiceCall
beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers()
  deps.mobile = true
  deps.backlog = 0
  deps.invoke.mockImplementation(async (command: string) => command === "rime_config" ? { hasCredential: true } : undefined)
  call = new VoiceCall()
})
afterEach(async () => {
  await call.stop()
  vi.useRealTimers()
})

it("unlocks playback before the network handshake and accepts repeated words in separate turns", async () => {
  const started = call.start()
  expect(deps.prepare).toHaveBeenCalledOnce()
  await started
  const send = (kind: string, extra = {}) => deliverVoiceEvent({ type: "voice.event", event: { kind, ...extra } })
  deps.mic.mock.calls[0][0].onAudio("AAAA")
  expect(deps.sendAudio).toHaveBeenCalledWith("AAAA")
  expect(deps.invoke).not.toHaveBeenCalledWith("rime_prism_audio", expect.anything())
  for (const id of ["one", "two"]) {
    send("speech_started")
    send("speech_stopped")
    expect(call.getSnapshot().state).toBe("thinking")
    send("transcript", { text: "你好", itemId: id })
    send("transcript", { text: "你好", itemId: id })
    send("reply", { text: "你好，有什么可以帮你？", itemId: `${id}-reply` })
    expect(call.getSnapshot().state).toBe("listening")
  }
  expect(call.getSnapshot().turns.filter(turn => turn.role === "user")).toEqual([
    { id: "one", role: "user", text: "你好" }, { id: "two", role: "user", text: "你好" },
  ])
})

it("keeps a live mobile reply playing when transcription arrives late and settles when PCM drains", async () => {
  const [player, drained] = deps.player.mock.calls[0]
  await call.start()
  const send = (kind: string, extra = {}) => deliverVoiceEvent({ type: "voice.event", event: { kind, ...extra } })
  deps.mic.mock.calls[0][0].onAudio("AAAA")
  send("speech_started")
  send("speech_stopped")
  send("audio", { itemId: "answer", audio: "AAA=" })
  send("transcript", { itemId: "question", text: "Can you hear me?" })
  expect(call.getSnapshot().state).toBe("speaking")
  send("audio_done", { itemId: "answer" })
  player.playing = false
  drained()
  expect(call.getSnapshot().state).toBe("listening")
  await vi.advanceTimersByTimeAsync(16_000)
  expect(call.getSnapshot().error).toBeNull()
})

it("surfaces a speech timeout and an audio transport failure", async () => {
  await call.start()
  deps.mic.mock.calls[0][0].onAudio("AAAA")
  deliverVoiceEvent({ type: "voice.event", event: { kind: "speech_stopped" } })
  await vi.advanceTimersByTimeAsync(12_000)
  expect(call.getSnapshot()).toMatchObject({ state: "listening", error: expect.stringContaining("没有收到识别结果") })
  deps.sendAudio.mockImplementationOnce(() => { throw new Error("disconnected") })
  deps.mic.mock.calls[0][0].onAudio("AAAA")
  await vi.advanceTimersByTimeAsync(0)
  expect(call.getSnapshot()).toMatchObject({ state: "off", error: expect.stringContaining("音频发送失败") })
})

it("sends a burst of released frames without hanging up on a connection that is fine", async () => {
  await call.start()
  // A busy main thread lets go of 1.6 s of queued 20 ms frames at once. Counting
  // twelve unanswered chunks used to end the call right here.
  for (let i = 0; i < 20; i++) deps.mic.mock.calls[0][0].onAudio("AAAA")
  expect(deps.sendAudio).toHaveBeenCalledTimes(20)
  await vi.advanceTimersByTimeAsync(1_000)
  expect(call.getSnapshot()).toMatchObject({ state: "listening", error: null })
})

it("hangs up only when the socket itself is holding a real backlog", async () => {
  await call.start()
  deps.backlog = 2_000_000
  deps.mic.mock.calls[0][0].onAudio("AAAA")
  await vi.advanceTimersByTimeAsync(0)
  expect(call.getSnapshot()).toMatchObject({ state: "off", error: expect.stringContaining("音频上传跟不上") })
  // And says so in the desktop's log, with the numbers that explain it.
  expect(deps.log).toHaveBeenCalledWith(expect.stringContaining("call open — phone via 局域网 192.168.1.5:12200"), "info")
  expect(deps.log).toHaveBeenCalledWith(expect.stringContaining("call ended on its own — 音频上传跟不上"), "warn")
  expect(deps.log).toHaveBeenCalledWith(expect.stringContaining("socket backlog max 2000000 B"), "warn")
})

it("hangs up when the desktop says it cannot take the audio", async () => {
  await call.start()
  deliverVoiceEvent({ type: "voice.event", event: { kind: "audio_rejected", message: "Prism 暂时无法接收音频" } })
  await vi.advanceTimersByTimeAsync(0)
  expect(call.getSnapshot()).toMatchObject({ state: "off", error: "Prism 暂时无法接收音频" })
})

it("on the desktop, judges local uploads by the age of the oldest unanswered chunk", async () => {
  deps.mobile = false
  ;(window as unknown as { __TAURI_INTERNALS__: unknown }).__TAURI_INTERNALS__ = { transformCallback: () => 1 }
  deps.invoke.mockImplementation(async (command: string) => {
    if (command === "rime_config") return { hasCredential: true }
    if (command === "rime_prism_audio") return new Promise(() => {})
    return undefined
  })
  await call.start()
  const mic = deps.mic.mock.calls[0][0]
  for (let i = 0; i < 15; i++) mic.onAudio("AAAA")
  expect(call.getSnapshot()).toMatchObject({ state: "listening" })
  await vi.advanceTimersByTimeAsync(2_999)
  mic.onAudio("AAAA")
  expect(call.getSnapshot().state).toBe("listening")
  await vi.advanceTimersByTimeAsync(2)
  mic.onAudio("AAAA")
  expect(call.getSnapshot()).toMatchObject({ state: "off", error: expect.stringContaining("音频上传跟不上") })
})
