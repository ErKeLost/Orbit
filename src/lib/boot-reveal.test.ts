import { afterEach, beforeEach, expect, test, vi } from "vitest";

const fake = vi.hoisted(() => ({
  isTauri: vi.fn(() => false),
  invoke: vi.fn(async () => undefined),
  perfMark: vi.fn(),
}));
vi.mock("@tauri-apps/api/core", () => ({ isTauri: () => fake.isTauri() }));
vi.mock("./native", () => ({ invoke: (...args: unknown[]) => fake.invoke(...args) }));
vi.mock("./perf-monitor", () => ({ perfMark: (...args: unknown[]) => fake.perfMark(...args) }));

/** `requestAnimationFrame` 是模块里运行时读的：每个用例按自己的环境重新加载一遍。 */
async function load(raf: typeof requestAnimationFrame | undefined) {
  Object.defineProperty(globalThis, "requestAnimationFrame", { value: raf, configurable: true, writable: true });
  vi.resetModules();
  return import("./boot-reveal");
}

beforeEach(() => {
  vi.useFakeTimers();
  fake.invoke.mockClear();
});
afterEach(() => {
  vi.useRealTimers();
});

test("就绪先到就按 ready 揭示，硬上限的计时器随之作废", async () => {
  const { revealWhenReady, REVEAL_DEADLINE_MS } = await load(undefined);
  const reveal = vi.fn(async () => undefined);
  const reason = await revealWhenReady(Promise.resolve(), reveal, 1_000);
  expect(reason).toBe("ready");
  expect(reveal).toHaveBeenCalledTimes(1);
  expect(reveal.mock.calls[0]?.[0]).toBe("ready");
  expect(vi.getTimerCount()).toBe(0);
  expect(REVEAL_DEADLINE_MS).toBeGreaterThan(0);
});

test("就绪迟迟不来，到硬上限也要揭示，之后不再重复", async () => {
  const { revealWhenReady } = await load(undefined);
  const reveal = vi.fn(async () => undefined);
  const pending = revealWhenReady(new Promise<void>(() => undefined), reveal, 2_000);
  await vi.advanceTimersByTimeAsync(1_999);
  expect(reveal).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await expect(pending).resolves.toBe("deadline");
  expect(reveal).toHaveBeenCalledTimes(1);
  expect(reveal.mock.calls[0]?.[0]).toBe("deadline");
});

test("没有 rAF（窗口被判成隐藏）时，等下一帧会在上限内自己完成", async () => {
  const { nextPaint, PAINT_BUDGET_MS } = await load(undefined);
  const settled = vi.fn();
  const pending = nextPaint().then(settled);
  await vi.advanceTimersByTimeAsync(PAINT_BUDGET_MS - 1);
  expect(settled).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await pending;
  expect(settled).toHaveBeenCalledTimes(1);
});

test("有 rAF 时两帧就完成，不等上限", async () => {
  const frames: FrameRequestCallback[] = [];
  const raf = ((callback: FrameRequestCallback) => {
    frames.push(callback);
    return frames.length;
  }) as typeof requestAnimationFrame;
  const { nextPaint } = await load(raf);
  const settled = vi.fn();
  const pending = nextPaint().then(settled);
  expect(settled).not.toHaveBeenCalled();
  frames.shift()?.(0);
  frames.shift()?.(16);
  await pending;
  expect(settled).toHaveBeenCalledTimes(1);
});

test("首页银河解码：加载失败按完成，迟迟不加载到上限也按完成，且只完成一次", async () => {
  class FakeImage {
    onload: null | (() => void) = null;
    onerror: null | (() => void) = null;
    src = "";
    constructor() {
      queueMicrotask(() => this.onerror?.());
    }
  }
  vi.stubGlobal("Image", FakeImage);
  try {
    const { decodeHomeWallpaper } = await load(undefined);
    const settled = vi.fn();
    const pending = decodeHomeWallpaper("/a.png").then(settled);
    await vi.advanceTimersByTimeAsync(0);
    await pending;
    expect(settled).toHaveBeenCalledTimes(1);

    vi.stubGlobal("Image", class {
      onload: null | (() => void) = null;
      onerror: null | (() => void) = null;
      src = "";
    });
    const { decodeHomeWallpaper: decodeAgain, WALLPAPER_BUDGET_MS } = await load(undefined);
    const late = vi.fn();
    const slow = decodeAgain("/b.png").then(late);
    await vi.advanceTimersByTimeAsync(WALLPAPER_BUDGET_MS - 1);
    expect(late).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await slow;
    expect(late).toHaveBeenCalledTimes(1);
  } finally {
    vi.unstubAllGlobals();
  }
});

test("浏览器预览（非 Tauri）只打点，不调用 Rust 命令", async () => {
  fake.isTauri.mockReturnValue(false);
  const { revealMainWindow } = await load(undefined);
  await revealMainWindow("ready");
  expect(fake.perfMark).toHaveBeenCalledWith("reveal", "ready");
  expect(fake.invoke).not.toHaveBeenCalled();

  fake.isTauri.mockReturnValue(true);
  fake.invoke.mockRejectedValueOnce(new Error("no splash"));
  await revealMainWindow("deadline");
  expect(fake.invoke).toHaveBeenCalledWith("reveal_main_window", { reason: "deadline" });
});
