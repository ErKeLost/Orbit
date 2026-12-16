import { describe, expect, test } from "bun:test"
import { CONTEXT_COMMAND, CONTEXT_STATUS, MAX_CONTEXT_CHARS, parseContextArgs, registerChannelContext } from "../src-tauri/resources/channel-context"

type Handler = (event: any, ctx: any) => unknown

function harness() {
  const handlers = new Map<string, Handler>()
  const commands = new Map<string, (args: string, ctx: any) => Promise<void>>()
  const statuses: Record<string, string> = {}
  const pi = {
    registerCommand: (name: string, command: { handler: (args: string, ctx: any) => Promise<void> }) => commands.set(name, command.handler),
    on: (name: string, handler: Handler) => handlers.set(name, handler),
  }
  registerChannelContext(pi as never)
  const ctx = () => ({ waitForIdle: async () => {}, ui: { setStatus: (key: string, text: string) => { statuses[key] = text } } })
  return {
    status: () => JSON.parse(statuses[CONTEXT_STATUS] ?? "null"),
    run: (args: unknown) => commands.get(CONTEXT_COMMAND)!(JSON.stringify(args), ctx()),
    emit: (name: string, event: unknown) => handlers.get(name)?.(event, ctx()),
  }
}

describe("channel context arguments", () => {
  test("takes a non-empty text, an explicit off, and nothing else", () => {
    expect(parseContextArgs(JSON.stringify({ text: "规范" }))).toEqual({ text: "规范" })
    expect(parseContextArgs(JSON.stringify({ off: true }))).toEqual({ off: true })
    expect(() => parseContextArgs("not json")).toThrow("Expected JSON")
    expect(() => parseContextArgs(JSON.stringify({ text: "   " }))).toThrow("non-empty")
    expect(() => parseContextArgs(JSON.stringify({ text: "x".repeat(MAX_CONTEXT_CHARS + 1) }))).toThrow("too long")
  })
})

describe("registered channel context", () => {
  test("the text becomes an independent section at the start of every run and is published in the status", async () => {
    const h = harness()
    await h.run({ text: "回复规范" })
    expect(h.status()).toEqual({ armed: true, chars: 4 })
    const event = { systemPrompt: "Pi 的系统提示", systemPromptOptions: { sections: {} as Record<string, string>, promptGuidelines: [], toolGuidelines: {} } }
    expect(h.emit("before_agent_start", event)).toBeUndefined()
    expect(event.systemPromptOptions.sections.channel_context).toBe("回复规范")
  })

  test("before arming, after turning off, and after the session is replaced, the channel section is absent", async () => {
    const h = harness()
    const event = () => ({ systemPrompt: "Pi", systemPromptOptions: { sections: {} as Record<string, string>, promptGuidelines: [], toolGuidelines: {} } })
    expect(h.emit("before_agent_start", event())).toBeUndefined()
    await h.run({ text: "规范" })
    await h.run({ off: true })
    expect(h.status()).toEqual({ armed: false })
    const off = event(); h.emit("before_agent_start", off)
    expect(off.systemPromptOptions.sections.channel_context).toBeUndefined()
    await h.run({ text: "规范" })
    h.emit("session_start", {})
    expect(h.status()).toEqual({ armed: false })
    const reset = event(); h.emit("before_agent_start", reset)
    expect(reset.systemPromptOptions.sections.channel_context).toBeUndefined()
  })
})
