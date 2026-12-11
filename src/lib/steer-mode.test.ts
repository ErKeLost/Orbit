import { beforeEach, describe, expect, test, vi } from "vitest";
import { setSteerMode, steerModeEnabled } from "./steer-mode";

describe("引导模式", () => {
  beforeEach(() => {
    localStorage.clear();
    setSteerMode(false);
  });

  test("defaults to steering when nothing was ever chosen", async () => {
    localStorage.clear();
    // 模块在导入时读一次 localStorage，所以「从没选过」只能重新导入一次来量。
    vi.resetModules();
    const fresh = await import("./steer-mode");
    expect(fresh.steerModeEnabled()).toBe(true);
  });

  test("an explicit off choice still wins (old installs keep queueing)", async () => {
    localStorage.setItem("orbit.steerMode", "false");
    vi.resetModules();
    const fresh = await import("./steer-mode");
    expect(fresh.steerModeEnabled()).toBe(false);
  });

  test("remembers the choice so a restart does not silently flip Enter", () => {
    setSteerMode(true);
    expect(localStorage.getItem("orbit.steerMode")).toBe("true");
    expect(steerModeEnabled()).toBe(true);
    setSteerMode(false);
    expect(localStorage.getItem("orbit.steerMode")).toBe("false");
    expect(steerModeEnabled()).toBe(false);
  });

  test("notifies once per real change, and never for a repeat", () => {
    let calls = 0;
    const on = () => calls++;
    window.addEventListener("orbit:steer-mode-change", on);
    setSteerMode(true);
    setSteerMode(true);
    setSteerMode(false);
    window.removeEventListener("orbit:steer-mode-change", on);
    expect(calls).toBe(2);
  });
});
