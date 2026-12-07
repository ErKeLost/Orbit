import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, test, vi } from "vitest";
import { GalaxyDotBackground } from "../background/GalaxyDotBackground";

vi.mock("../../lib/perf-tier", () => ({ isLowPerf: false }));
vi.mock("../../lib/perf-monitor", () => ({ isDegraded: () => false }));

test("a kept-alive, full-size hidden tab stops painting and reuses the decoded plate on return", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const frames = new Map<number, FrameRequestCallback>();
  let id = 0;
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { frames.set(++id, callback); return id; });
  vi.stubGlobal("cancelAnimationFrame", (frame: number) => frames.delete(frame));
  function tick(time: number) {
    const pending = [...frames.values()];
    frames.clear();
    for (const callback of pending) callback(time);
  }

  const sources: string[] = [];
  let loaded: (() => void) | null = null;
  vi.stubGlobal("Image", class {
    naturalWidth = 1280;
    naturalHeight = 720;
    onload: (() => void) | null = null;
    set src(value: string) { sources.push(value); loaded = this.onload; }
  });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 160, 90));
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  const drawImage = vi.fn();
  const sample = vi.fn(() => ({ data: new Uint8ClampedArray(4096) }));
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(function (this: HTMLCanvasElement) {
    return {
      canvas: this, drawImage, getImageData: sample, setTransform() {}, clearRect() {}, fillRect() {}, strokeRect() {},
      createPattern: () => ({}), createLinearGradient: () => ({ addColorStop() {} }),
    } as unknown as CanvasRenderingContext2D;
  });
  const host = document.createElement("div");
  const root = createRoot(host);
  const render = (visible: boolean) => act(async () => root.render(<GalaxyDotBackground visible={visible} />));
  try {
    await render(false);
    expect(frames.size).toBe(0);
    expect(sources).toEqual([]);
    await render(true);
    expect(sources).toEqual(["/orbit-galaxy.png"]);
    await render(false);
    loaded?.();
    window.dispatchEvent(new Event("focus"));
    expect(frames.size).toBe(0);
    expect(sample).not.toHaveBeenCalled();

    await render(true);
    tick(100);
    expect(sample).toHaveBeenCalledTimes(1);
    expect(frames.size).toBe(1);
    await render(false);
    expect(frames.size).toBe(0);
    drawImage.mockClear();
    tick(200);
    expect(drawImage).not.toHaveBeenCalled();

    await render(true);
    tick(300);
    expect(drawImage).toHaveBeenCalled();
    expect(sources).toHaveLength(1);
    expect(sample).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
