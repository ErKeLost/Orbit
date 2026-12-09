// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const store = vi.hoisted(() => ({
  list: vi.fn(),
  upsert: vi.fn(),
  remove: vi.fn(),
  runNow: vi.fn(),
}));

vi.mock("../../lib/automations", async () => {
  const actual = await vi.importActual<typeof import("../../lib/automations")>("../../lib/automations");
  return {
    ...actual,
    automationsList: (...args: unknown[]) => store.list(...(args as [])),
    automationsUpsert: (...args: unknown[]) => store.upsert(...(args as [])),
    automationsDelete: (...args: unknown[]) => store.remove(...(args as [])),
    automationRunNow: (...args: unknown[]) => store.runNow(...(args as [])),
  };
});

const rpc = vi.hoisted(() => ({ request: vi.fn(), onStatus: vi.fn() }));

vi.mock("../../lib/rpc", () => rpc);

vi.mock("../../lib/store", async () => {
  const { create } = await import("zustand");
  return { useWorkspace: create(() => ({ runtimeTarget: "desktop" as string })) };
});

import { AUTOMATION_RESULT_COMMAND, AUTOMATION_STATUS, answerAutomationRequest, describeAutomation, handleAutomationRequest, useAutomationBridge } from "./automationBridge";
import { useWorkspace } from "../../lib/store";
import type { Automation, AutomationUpsert } from "../../lib/automations";
import type { AutomationRequest } from "./automationBridge";

// 2026-12-08 10:00 local, a Tuesday.
const NOW = new Date(2026, 11, 8, 10, 0).getTime();
const tomorrowNine = new Date(2026, 11, 9, 9, 0).getTime();

function automation(overrides: Partial<Automation> = {}): Automation {
  return {
    id: "aut_1",
    name: "巡检",
    prompt: "看看 CI",
    harness: "pi",
    model: "",
    modelSettings: {},
    cwd: "/work/project",
    sessionFolderId: "",
    reuseSession: false,
    runtimeMode: "supervised",
    triggerKind: "time",
    triggerEvent: "",
    scheduleKind: "daily",
    minute: 0,
    time: "09:00",
    dayOfWeek: 1,
    intervalMinutes: 0,
    missedRunGraceMinutes: 120,
    enabled: true,
    nextRunAt: tomorrowNine,
    createdAt: NOW - 86_400_000,
    updatedAt: NOW - 86_400_000,
    ...overrides,
  };
}

const create = (input: Record<string, unknown>): AutomationRequest => ({ requestId: "req-1", action: "create", ...input }) as AutomationRequest;

beforeEach(() => {
  rpc.request.mockReset().mockResolvedValue({ disposition: "handled" });
  rpc.onStatus.mockReset().mockReturnValue(() => {});
  store.list.mockReset().mockResolvedValue([]);
  store.upsert.mockReset().mockImplementation(async (input: AutomationUpsert) => automation({ ...input, createdAt: NOW, updatedAt: NOW }));
  store.remove.mockReset().mockResolvedValue(undefined);
  store.runNow.mockReset().mockResolvedValue({ id: "run-1", automationId: "aut_1", status: "pending" });
  useWorkspace.setState({ runtimeTarget: "desktop" });
});

describe("handleAutomationRequest", () => {
  it("create builds the store record, computes the next run and describes it back", async () => {
    const result = await handleAutomationRequest(create({ name: "巡检", prompt: "看看 CI", schedule: { kind: "daily", time: "09:00" }, cwd: "/work/project" }), NOW);
    expect(store.upsert).toHaveBeenCalledTimes(1);
    const input = store.upsert.mock.calls[0][0];
    expect(input).toMatchObject({
      name: "巡检",
      prompt: "看看 CI",
      cwd: "/work/project",
      triggerKind: "time",
      scheduleKind: "daily",
      time: "09:00",
      minute: 0,
      dayOfWeek: 1,
      intervalMinutes: 0,
      runtimeMode: "supervised",
      enabled: true,
      nextRunAt: tomorrowNine,
    });
    expect(input.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(store.upsert.mock.calls[0][1]).toBe(NOW);
    expect(result).toMatchObject({ ok: true, automation: { id: input.id, scheduleLabel: "每天 09:00", enabled: true, nextRun: "12月9日 09:00", nextRunIn: "23小时后", runtimeMode: "supervised" } });
  });

  it("once runs at the given time and refuses the past", async () => {
    const at = NOW + 600_000;
    await handleAutomationRequest(create({ name: "提醒", prompt: "喝口水", schedule: { kind: "once", at }, cwd: "/w" }), NOW);
    expect(store.upsert.mock.calls[0][0]).toMatchObject({ scheduleKind: "once", nextRunAt: at });
    store.upsert.mockClear();
    const late = await handleAutomationRequest(create({ name: "提醒", prompt: "喝口水", schedule: { kind: "once", at: NOW - 1 }, cwd: "/w" }), NOW);
    expect(late).toEqual({ ok: false, error: "这个时间已经过去了，请给一个未来的时间" });
    expect(store.upsert).not.toHaveBeenCalled();
  });

  it("interval is bounded and starts one period out", async () => {
    await handleAutomationRequest(create({ name: "轮询", prompt: "p", schedule: { kind: "interval", intervalMinutes: 30 }, cwd: "/w" }), NOW);
    expect(store.upsert.mock.calls[0][0]).toMatchObject({ scheduleKind: "interval", intervalMinutes: 30, nextRunAt: NOW + 30 * 60_000 });
    const bad = await handleAutomationRequest(create({ name: "轮询", prompt: "p", schedule: { kind: "interval", intervalMinutes: 0 }, cwd: "/w" }), NOW);
    expect(bad).toEqual({ ok: false, error: "intervalMinutes 需要在 1 到 10080（一周）之间" });
  });

  it("store failures come back as text", async () => {
    store.upsert.mockRejectedValue("Invalid automation time.");
    const result = await handleAutomationRequest(create({ name: "n", prompt: "p", schedule: { kind: "daily" }, cwd: "/w" }), NOW);
    expect(result).toEqual({ ok: false, error: "Invalid automation time." });
    expect(await handleAutomationRequest(create({ name: " ", prompt: "p", schedule: { kind: "daily" }, cwd: "/w" }), NOW)).toEqual({ ok: false, error: "自动化需要一个名称（name）" });
  });

  it("update pauses and resumes without moving the schedule", async () => {
    store.list.mockResolvedValue([automation()]);
    await handleAutomationRequest({ requestId: "r", action: "update", id: "aut_1", enabled: false }, NOW);
    expect(store.upsert.mock.calls[0][0]).toMatchObject({ id: "aut_1", enabled: false, nextRunAt: tomorrowNine, scheduleKind: "daily", prompt: "看看 CI" });
    store.upsert.mockClear();
    await handleAutomationRequest({ requestId: "r", action: "update", id: "aut_1", enabled: true }, NOW);
    expect(store.upsert.mock.calls[0][0]).toMatchObject({ enabled: true, nextRunAt: tomorrowNine });
  });

  it("update recomputes the slot when the schedule changes", async () => {
    store.list.mockResolvedValue([automation()]);
    await handleAutomationRequest({ requestId: "r", action: "update", id: "aut_1", schedule: { kind: "interval", intervalMinutes: 15 } }, NOW);
    expect(store.upsert.mock.calls[0][0]).toMatchObject({ scheduleKind: "interval", intervalMinutes: 15, nextRunAt: NOW + 15 * 60_000 });
  });

  it("a finished once schedule cannot be resumed, but can run now", async () => {
    store.list.mockResolvedValue([automation({ scheduleKind: "once", enabled: false, nextRunAt: NOW - 5_000 })]);
    const resumed = await handleAutomationRequest({ requestId: "r", action: "update", id: "aut_1", enabled: true }, NOW);
    expect(resumed).toMatchObject({ ok: false });
    expect((resumed as { error: string }).error).toContain("已经结束");
    const rerun = await handleAutomationRequest({ requestId: "r", action: "update", id: "aut_1", enabled: true, schedule: { kind: "once", at: NOW + 60_000 } }, NOW);
    expect(rerun).toMatchObject({ ok: true, automation: { enabled: true, scheduleLabel: "单次 · 12月8日 10:01" } });
  });

  it("run records a manual run and asks the scheduler to launch it", async () => {
    store.list.mockResolvedValue([automation()]);
    const launched = vi.fn();
    window.addEventListener("orbit:automation-run", launched);
    await handleAutomationRequest({ requestId: "r", action: "run", id: "aut_1" }, NOW);
    expect(store.runNow).toHaveBeenCalledWith("aut_1", NOW);
    expect(launched).toHaveBeenCalledTimes(1);
    expect((launched.mock.calls[0][0] as CustomEvent).detail).toMatchObject({ automation: { id: "aut_1" }, run: { id: "run-1" } });
  });

  it("list and delete report what the store knows", async () => {
    store.list.mockResolvedValue([automation({ lastRunStatus: "failed", lastRunError: "boom" }), automation({ id: "aut_2", name: "第二个", enabled: false })]);
    const listed = await handleAutomationRequest({ requestId: "r", action: "list" }, NOW);
    expect(listed).toMatchObject({ ok: true, automations: [{ id: "aut_1", lastRunStatus: "failed", lastRunError: "boom" }, { id: "aut_2", enabled: false }] });
    expect((listed as { automations: Record<string, unknown>[] }).automations[1]).not.toHaveProperty("nextRun");
    await handleAutomationRequest({ requestId: "r", action: "delete", id: "aut_2" }, NOW);
    expect(store.remove).toHaveBeenCalledWith("aut_2");
    expect(await handleAutomationRequest({ requestId: "r", action: "delete", id: "missing" }, NOW)).toEqual({ ok: false, error: "找不到自动化 missing；先用 action: \"list\" 查看 id" });
    expect(await handleAutomationRequest({ requestId: "r", action: "run", id: "missing" }, NOW)).toMatchObject({ ok: false });
  });
});

describe("describeAutomation", () => {
  it("hides the next run once a schedule is paused or overdue", () => {
    expect(describeAutomation(automation({ enabled: false }), NOW)).not.toHaveProperty("nextRun");
    expect(describeAutomation(automation({ scheduleKind: "once", enabled: false }), NOW)).toMatchObject({ scheduleLabel: "单次 · 已结束" });
    expect(describeAutomation(automation(), NOW)).toMatchObject({ scheduleLabel: "每天 09:00", nextRun: "12月9日 09:00" });
  });
});

describe("answerAutomationRequest", () => {
  it("answers through the extension command on the connection that asked", async () => {
    store.list.mockResolvedValue([]);
    await answerAutomationRequest("conn-7", { requestId: "req-9", action: "list" });
    expect(rpc.request).toHaveBeenCalledTimes(1);
    const [command, timeout, target] = rpc.request.mock.calls[0];
    expect(command.type).toBe("prompt");
    expect(command.message.startsWith(`/${AUTOMATION_RESULT_COMMAND} `)).toBe(true);
    expect(JSON.parse(command.message.slice(AUTOMATION_RESULT_COMMAND.length + 2))).toEqual({ requestId: "req-9", ok: true, automations: [] });
    expect(timeout).toBe(10_000);
    expect(target).toBe("conn-7");
  });

  it("a closed connection is not an error the user has to see", async () => {
    rpc.request.mockRejectedValue(new Error("Pi prompt 响应超时"));
    await expect(answerAutomationRequest("conn-7", { requestId: "req-9", action: "list" })).resolves.toBeUndefined();
  });
});

describe("useAutomationBridge", () => {
  let container: HTMLDivElement;
  let root: Root;
  let listener: ((connectionId: string, text: string) => void) | undefined;

  function Harness() {
    useAutomationBridge();
    return null;
  }

  beforeEach(async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    listener = undefined;
    rpc.onStatus.mockImplementation((_key: string, value: (connectionId: string, text: string) => void) => {
      listener = value;
      return () => {};
    });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  it("subscribes on the desktop and serves each request once, whatever connection it came from", async () => {
    await act(async () => root.render(createElement(Harness)));
    expect(rpc.onStatus).toHaveBeenCalledWith(AUTOMATION_STATUS, expect.any(Function));
    store.list.mockResolvedValue([]);
    const text = JSON.stringify({ requestId: "req-1", action: "list" });
    await act(async () => {
      listener!("background-conn", text);
      listener!("background-conn", text);
      listener!("other-conn", JSON.stringify({ requestId: "req-2", action: "list" }));
    });
    await act(async () => {});
    expect(rpc.request).toHaveBeenCalledTimes(2);
    expect(rpc.request.mock.calls.map((call) => call[2])).toEqual(["background-conn", "other-conn"]);
  });

  it("ignores text that is not a request, and stays off the phone", async () => {
    await act(async () => root.render(createElement(Harness)));
    await act(async () => {
      listener!("conn", "not json");
      listener!("conn", JSON.stringify({ action: "list" }));
    });
    expect(rpc.request).not.toHaveBeenCalled();
    useWorkspace.setState({ runtimeTarget: "mobile" });
    await act(async () => {});
    expect(rpc.onStatus).toHaveBeenCalledTimes(1);
  });
});
