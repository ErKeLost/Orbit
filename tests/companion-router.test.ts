import { describe, expect, test } from "bun:test"
import { routeCompanionUtterance } from "../src/features/companion/model/router.ts"
import { encodePcm16Wav } from "../src/features/companion/voiceCapture.ts"
import { decodeAnsiC, typedTextDenial } from "../src-tauri/resources/computer-use/candidates/typed-text.ts"
import { isBlockedHotkey } from "../src-tauri/resources/computer-use/candidates/policy.ts"
import { requiresConfirmation } from "../src-tauri/resources/computer-use/loop/engine.ts"
import type { CuaCandidate, CuaObservation } from "../src-tauri/resources/computer-use/cua/types.ts"

describe("Companion utterance fast router", () => {
  test("answers confirmation directly in confirming phase", () => {
    expect(routeCompanionUtterance("可以。", "confirming")).toEqual({ kind: "confirm", accept: true })
    expect(routeCompanionUtterance("立即执行！", "confirming")).toEqual({ kind: "confirm", accept: true })
    expect(routeCompanionUtterance("Yes.", "confirming")).toEqual({ kind: "confirm", accept: true })
    expect(routeCompanionUtterance("不要", "confirming")).toEqual({ kind: "confirm", accept: false })
    expect(routeCompanionUtterance("取消吧", "confirming")).toEqual({ kind: "dispatch", text: "取消吧" })
    expect(routeCompanionUtterance("取消。", "confirming")).toEqual({ kind: "confirm", accept: false })
  })

  test("does not hijack '可以' as confirm when not confirming", () => {
    expect(routeCompanionUtterance("可以", "idle")).toEqual({ kind: "dispatch", text: "可以" })
  })

  test("handles global stop and mode switch commands", () => {
    expect(routeCompanionUtterance("停止！", "acting")).toEqual({ kind: "stop" })
    expect(routeCompanionUtterance("别动了", "thinking")).toEqual({ kind: "stop" })
    expect(routeCompanionUtterance("切到只讲解模式", "idle")).toEqual({ kind: "mode", mode: "guide" })
    expect(routeCompanionUtterance("直接操作模式", "idle")).toEqual({ kind: "mode", mode: "drive" })
    expect(routeCompanionUtterance("只演示", "idle")).toEqual({ kind: "mode", mode: "dry-run" })
    expect(routeCompanionUtterance("打开计算器算 123 乘 456", "idle")).toEqual({
      kind: "dispatch",
      text: "打开计算器算 123 乘 456",
    })
  })
})

describe("encodePcm16Wav", () => {
  test("produces a valid 16kHz mono RIFF WAVE container", () => {
    const chunk = new Int16Array([0, 1000, -1000, 32767])
    const wav = encodePcm16Wav([chunk], 16_000)
    expect(wav.byteLength).toBe(44 + 8)
    expect(String.fromCharCode(...wav.slice(0, 4))).toBe("RIFF")
    expect(String.fromCharCode(...wav.slice(8, 12))).toBe("WAVE")
    const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength)
    expect(view.getUint32(24, true)).toBe(16_000)
    expect(view.getUint32(40, true)).toBe(8)
    expect(view.getInt16(46, true)).toBe(1000)
  })
})

describe("Freefall 4ddb9ab safety hardening", () => {
  test("linear ANSI-C decoder decodes hex, unicode, octal and cuts at NUL", () => {
    expect(decodeAnsiC("$'\\x73\\x75\\x64\\x6f'")).toBe("sudo")
    expect(decodeAnsiC("$'\\u0073udo'")).toBe("sudo")
    expect(decodeAnsiC("$'ok\\x00ignored'")).toBe("ok")
    expect(typedTextDenial("$'\\x73\\x75\\x64\\x6f' rm -rf /", "macos")).not.toBeNull()
  })

  test("Windows gate blocks encoded PowerShell, Start-Process and Defender tampering", () => {
    expect(typedTextDenial("powershell -enc SQBFAFgA", "windows")).not.toBeNull()
    expect(typedTextDenial("pwsh —EncodedCommand AAA", "windows")).not.toBeNull()
    expect(typedTextDenial("Start-Process powershell -ArgumentList '-c del x'", "windows")).not.toBeNull()
    expect(typedTextDenial("Set-MpPreference -DisableRealtimeMonitoring $true", "windows")).not.toBeNull()
  })

  test("system lock/logout/force-quit hotkeys are blocked", () => {
    expect(isBlockedHotkey({ operation: "hotkey", args: { keys: ["Control", "Command", "Q"] } })).toBe(true)
    expect(isBlockedHotkey({ operation: "hotkey", args: { keys: ["Shift", "Cmd", "Q"] } })).toBe(true)
    expect(isBlockedHotkey({ operation: "hotkey", args: { keys: ["Option", "Command", "Escape"] } })).toBe(true)
    expect(isBlockedHotkey({ operation: "hotkey", args: { keys: ["Command", "C"] } })).toBe(false)
  })

  test("Return in a chat text field asks confirmation, while editors and search fields are exempt", () => {
    const enterCandidate: CuaCandidate = {
      id: "c1",
      description: "press return",
      source: "ax",
      operation: "press_key",
      tool: "press_key",
      args: { key: "Return" },
      legacyOperation: "PRESS_ENTER",
    }
    const baseObs = (app: string, role: string, label?: string): CuaObservation => ({
      pid: 1, windowId: 1, app, title: app, elements: [], focus: { role, label },
      complete: true, truncated: false, total: 0, context: "", lines: [], signature: [], fingerprint: "", capturedAt: 0,
    })
    expect(requiresConfirmation(enterCandidate, undefined, { observation: baseObs("WeChat", "AXTextArea", "消息输入框") })).toBe(true)
    expect(requiresConfirmation(enterCandidate, undefined, { observation: baseObs("Notes", "AXTextArea", "正文") })).toBe(false)
    expect(requiresConfirmation(enterCandidate, undefined, { observation: baseObs("Safari", "AXTextField", "地址和搜索栏") })).toBe(false)
  })
})
