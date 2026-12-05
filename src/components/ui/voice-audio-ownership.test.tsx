import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import { LiveWaveform } from "./live-waveform"

const getUserMedia = vi.fn()
let root: Root, host: HTMLDivElement
beforeEach(() => {
  vi.clearAllMocks()
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia } })
  vi.stubGlobal("AudioContext", vi.fn())
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null)
  host = document.createElement("div"); document.body.append(host); root = createRoot(host)
})
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals() })
async function render(node: React.ReactNode) { await act(async () => { root.render(node) }) }

describe("voice controls project the owned microphone", () => {
  test("a waveform with supplied levels never creates another capture stream or audio context", async () => {
    await render(<LiveWaveform active level={0.1} />)
    await render(<LiveWaveform active level={0.8} />)
    await render(<LiveWaveform active={false} processing level={0} />)
    await render(<LiveWaveform active level={0.3} />)
    expect(getUserMedia).not.toHaveBeenCalled(); expect(AudioContext).not.toHaveBeenCalled()
  })
})
