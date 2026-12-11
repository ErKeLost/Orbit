import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, test, vi } from "vitest";

const fake = vi.hoisted(() => ({
  isTauri: vi.fn(() => false),
  minimize: vi.fn(async () => undefined),
  toggleMaximize: vi.fn(async () => undefined),
  close: vi.fn(async () => undefined),
  isMaximized: vi.fn(async () => false),
  onResized: vi.fn(async () => () => undefined),
  startResizeDragging: vi.fn(async (_direction: string) => undefined),
}));
vi.mock("@tauri-apps/api/core", () => ({ isTauri: () => fake.isTauri() }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => fake }));

/** 平台是模块加载时读的：每个用例按自己的 `navigator.platform` 重新加载一遍。 */
async function load(platform: string) {
  Object.defineProperty(navigator, "platform", { value: platform, configurable: true });
  vi.resetModules();
  return import("./WindowControls");
}

async function mount(WindowControls: React.ComponentType) {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => root.render(<WindowControls />));
  return { host, unmount: async () => { await act(async () => root.unmount()); host.remove(); } };
}

afterEach(() => {
  vi.clearAllMocks();
  delete document.documentElement.dataset.windowControls;
});

test("Windows desktop draws minimize / maximize / close and marks the document so headers make room", async () => {
  fake.isTauri.mockReturnValue(true);
  const { WindowControls } = await load("Win32");
  expect(document.documentElement.dataset.windowControls).toBe("caption");
  const { host, unmount } = await mount(WindowControls);
  const buttons = [...host.querySelectorAll("button")];
  expect(buttons.map((button) => button.getAttribute("aria-label"))).toEqual(["最小化", "最大化", "关闭"]);
  await act(async () => buttons[0].click());
  await act(async () => buttons[1].click());
  await act(async () => buttons[2].click());
  expect(fake.minimize).toHaveBeenCalledTimes(1);
  expect(fake.toggleMaximize).toHaveBeenCalledTimes(1);
  expect(fake.close).toHaveBeenCalledTimes(1);
  const resizeHandles = [...host.querySelectorAll("[data-window-resize]")];
  expect(resizeHandles.map((el) => el.getAttribute("data-window-resize"))).toEqual([
    "North",
    "South",
    "East",
    "West",
    "NorthWest",
    "NorthEast",
    "SouthWest",
    "SouthEast",
  ]);
  await act(async () => {
    resizeHandles[7]!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }));
  });
  expect(fake.startResizeDragging).toHaveBeenCalledWith("SouthEast");
  await unmount();
});

test("the maximize button follows the window state", async () => {
  fake.isTauri.mockReturnValue(true);
  fake.isMaximized.mockResolvedValue(true);
  const { WindowControls } = await load("Win32");
  const { host, unmount } = await mount(WindowControls);
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  expect(host.querySelector('button[aria-label="还原"]')).not.toBeNull();
  expect(host.querySelector('button[aria-label="最大化"]')).toBeNull();
  expect(host.querySelectorAll("[data-window-resize]")).toHaveLength(0);
  await unmount();
});

test("macOS, Linux and the browser preview keep the system title bar", async () => {
  fake.isTauri.mockReturnValue(true);
  for (const platform of ["MacIntel", "Linux x86_64"]) {
    const { WindowControls } = await load(platform);
    expect(document.documentElement.dataset.windowControls).toBeUndefined();
    const { host, unmount } = await mount(WindowControls);
    expect(host.querySelector("button")).toBeNull();
    await unmount();
  }
  fake.isTauri.mockReturnValue(false);
  const { WindowControls } = await load("Win32");
  expect(document.documentElement.dataset.windowControls).toBeUndefined();
  const { host, unmount } = await mount(WindowControls);
  expect(host.querySelector("button")).toBeNull();
  await unmount();
});
