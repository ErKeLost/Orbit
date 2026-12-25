import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { SnowSceneSection } from "./SnowSceneSection";

const invoke = vi.fn();
const state: { status: Status; prefs: { snowScene: { enabled: boolean; intensity: string; captureVisible: boolean } } } = {
  status: undefined as unknown as Status,
  prefs: { snowScene: { enabled: false, intensity: "normal", captureVisible: false } },
};

vi.mock("../../lib/native", () => ({
  invoke: (command: string, args?: Record<string, unknown>) => invoke(command, args),
}));

type Status = {
  supported: boolean;
  running: boolean;
  displays: {
    id: number;
    width: number;
    height: number;
    renderScale: number;
    paused: string | null;
    pausedLabel: string | null;
    particles: number;
    frames: number;
    plowOut: boolean;
    santaOut: boolean;
  }[];
  fps: number;
  frameMs: number;
  error: string | null;
};

const runningStatus: Status = {
  supported: true,
  running: true,
  displays: [
    { id: 1, width: 1512, height: 982, renderScale: 2, paused: null, pausedLabel: null, particles: 640, frames: 900, plowOut: false, santaOut: true },
    { id: 3, width: 2560, height: 1440, renderScale: 1.33, paused: "display_covered", pausedLabel: "被全屏窗口遮挡", particles: 1950, frames: 0, plowOut: false, santaOut: false },
  ],
  fps: 57.4,
  frameMs: 1.1,
  error: null,
};

function answer(command: string, args?: Record<string, unknown>): unknown {
  switch (command) {
    case "snow_scene_status":
      return state.status;
    case "get_gui_settings":
      return { settings: state.prefs };
    case "snow_scene_set_enabled":
      return { enabled: args?.enabled, intensity: "normal", captureVisible: false };
    case "snow_scene_set_intensity":
      return { enabled: true, intensity: args?.intensity, captureVisible: false };
    case "snow_scene_set_capture_visible":
      return { enabled: true, intensity: "normal", captureVisible: args?.visible };
    default:
      return null;
  }
}

async function mount() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => root.render(<SnowSceneSection />));
  return { host, root };
}

function toggle(host: HTMLElement, label: string): HTMLButtonElement {
  const button = host.querySelector<HTMLButtonElement>(`button[role="switch"][aria-label="${label}"]`);
  expect(button).toBeDefined();
  return button!;
}

beforeEach(() => {
  invoke.mockReset();
  invoke.mockImplementation((command: string, args?: Record<string, unknown>) => Promise.resolve(answer(command, args)));
  state.status = { ...runningStatus, running: false, displays: [] };
  state.prefs = { snowScene: { enabled: false, intensity: "normal", captureVisible: false } };
});

afterEach(() => {
  vi.unstubAllGlobals();
});

test("renders nothing when the platform has no snow scene", async () => {
  state.status = { ...runningStatus, supported: false };
  const { host, root } = await mount();
  try {
    expect(host.textContent).toBe("");
    expect(invoke).toHaveBeenNthCalledWith(1, "snow_scene_status", undefined);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

test("reads persisted prefs and turns the scene on through the backend", async () => {
  state.status = runningStatus;
  state.prefs = { snowScene: { enabled: false, intensity: "heavy", captureVisible: true } };
  const { host, root } = await mount();
  try {
    await vi.waitFor(() => expect(host.textContent).toContain("冬日雪景"));
    expect(toggle(host, "开启雪景").getAttribute("aria-checked")).toBe("false");
    expect(toggle(host, "录屏时可见").getAttribute("aria-checked")).toBe("true");
    expect(host.textContent).toContain("大雪");
    const summon = [...host.querySelectorAll("button")].filter((button) => button.textContent === "铲雪车" || button.textContent === "圣诞老人");
    expect(summon).toHaveLength(2);
    expect(summon.every((button) => button.disabled)).toBe(true);

    await act(async () => toggle(host, "开启雪景").click());
    expect(invoke).toHaveBeenCalledWith("snow_scene_set_enabled", { enabled: true });
    await vi.waitFor(() => expect(toggle(host, "开启雪景").getAttribute("aria-checked")).toBe("true"));
    await vi.waitFor(() => expect(host.textContent).toContain("外接屏 已暂停：被全屏窗口遮挡"));
    expect(host.textContent).toContain("57 fps · 640 粒");
    const enabledSummon = [...host.querySelectorAll("button")].filter((button) => button.textContent === "铲雪车");
    expect(enabledSummon[0]?.disabled).toBe(false);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

test("changing intensity, capture visibility and summoning all reach the backend", async () => {
  state.prefs = { snowScene: { enabled: true, intensity: "light", captureVisible: false } };
  const { host, root } = await mount();
  try {
    await vi.waitFor(() => expect(toggle(host, "开启雪景").getAttribute("aria-checked")).toBe("true"));
    const blizzard = [...host.querySelectorAll("button")].find((button) => button.textContent === "暴雪");
    expect(blizzard).toBeDefined();
    await act(async () => blizzard?.click());
    expect(invoke).toHaveBeenCalledWith("snow_scene_set_intensity", { intensity: "blizzard" });

    await act(async () => toggle(host, "录屏时可见").click());
    expect(invoke).toHaveBeenCalledWith("snow_scene_set_capture_visible", { visible: true });
    await vi.waitFor(() => expect(toggle(host, "录屏时可见").getAttribute("aria-checked")).toBe("true"));

    const santa = [...host.querySelectorAll("button")].find((button) => button.textContent === "圣诞老人");
    await act(async () => santa?.click());
    expect(invoke).toHaveBeenCalledWith("snow_scene_summon_santa", undefined);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

test("surfaces backend errors instead of failing silently", async () => {
  state.prefs = { snowScene: { enabled: true, intensity: "normal", captureVisible: false } };
  invoke.mockImplementation((command: string, args?: Record<string, unknown>) => {
    if (command.startsWith("snow_scene_summon_")) return Promise.reject("雪景还没打开");
    return Promise.resolve(answer(command, args));
  });
  const { host, root } = await mount();
  try {
    const plow = await vi.waitFor(() => {
      const button = [...host.querySelectorAll("button")].find((item) => item.textContent === "铲雪车");
      expect(button).toBeDefined();
      return button!;
    });
    await act(async () => plow.click());
    await vi.waitFor(() => expect(host.textContent).toContain("雪景还没打开"));
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
