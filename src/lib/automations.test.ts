import { beforeEach, describe, expect, it, vi } from "vitest";

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("./native", () => ({ invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => undefined) }));

import {
  AUTOMATION_SERVICE_CHANGED_EVENT,
  automationScheduleLabel,
  automationServiceSetEnabled,
  automationServiceStatus,
  nextAutomationRunAt,
  shouldUseLocalScheduler,
  type AutomationServiceStatus,
} from "./automations";

const local = (year: number, month: number, day: number, hour: number, minute: number) =>
  new Date(year, month - 1, day, hour, minute, 0, 0).getTime();

const schedule = (overrides: Partial<Parameters<typeof nextAutomationRunAt>[0]> = {}) => ({
  scheduleKind: "daily" as const,
  minute: 0,
  time: "09:00",
  dayOfWeek: 1,
  ...overrides,
});

describe("automation schedule preview", () => {
  it("advances hourly schedules to the next matching minute", () => {
    const after = local(2026, 12, 15, 10, 10);
    expect(nextAutomationRunAt(schedule({ scheduleKind: "hourly", minute: 15 }), after)).toBe(local(2026, 12, 15, 10, 15));
    expect(nextAutomationRunAt(schedule({ scheduleKind: "hourly", minute: 5 }), after)).toBe(local(2026, 12, 15, 11, 5));
    const exact = local(2026, 10, 5, 8, 15);
    expect(nextAutomationRunAt(schedule({ scheduleKind: "hourly", minute: 15 }), exact)).toBe(local(2026, 10, 5, 9, 15));
  });

  it("advances daily schedules to tomorrow once today's time has passed", () => {
    expect(nextAutomationRunAt(schedule(), local(2026, 12, 15, 8, 59))).toBe(local(2026, 12, 15, 9, 0));
    expect(nextAutomationRunAt(schedule(), local(2026, 12, 15, 9, 0))).toBe(local(2026, 12, 16, 9, 0));
    expect(nextAutomationRunAt(schedule(), local(2026, 12, 15, 10, 0))).toBe(local(2026, 12, 16, 9, 0));
  });

  it("skips the weekend for weekday schedules", () => {
    // 2026-12-18 is Friday, 2026-12-19 Saturday, 2026-12-21 Monday.
    expect(nextAutomationRunAt(schedule({ scheduleKind: "weekdays" }), local(2026, 12, 18, 10, 0))).toBe(
      local(2026, 12, 21, 9, 0),
    );
    expect(nextAutomationRunAt(schedule({ scheduleKind: "weekdays" }), local(2026, 12, 19, 8, 0))).toBe(
      local(2026, 12, 21, 9, 0),
    );
    expect(nextAutomationRunAt(schedule({ scheduleKind: "weekdays" }), local(2026, 12, 21, 8, 0))).toBe(
      local(2026, 12, 21, 9, 0),
    );
  });

  it("rolls weekly schedules to next week when today's slot has passed", () => {
    // 2026-12-15 is Tuesday (dayOfWeek 2).
    const tuesday = schedule({ scheduleKind: "weekly", dayOfWeek: 2 });
    expect(nextAutomationRunAt(tuesday, local(2026, 12, 15, 8, 0))).toBe(local(2026, 12, 15, 9, 0));
    expect(nextAutomationRunAt(tuesday, local(2026, 12, 15, 10, 0))).toBe(local(2026, 12, 22, 9, 0));
    expect(nextAutomationRunAt(schedule({ scheduleKind: "weekly", dayOfWeek: 4 }), local(2026, 12, 15, 10, 0))).toBe(
      local(2026, 12, 17, 9, 0),
    );
    expect(nextAutomationRunAt(schedule({ scheduleKind: "weekly", dayOfWeek: 1 }), local(2026, 12, 19, 12, 0))).toBe(
      local(2026, 12, 21, 9, 0),
    );
  });

  it("formats schedule labels for the editor", () => {
    expect(automationScheduleLabel(schedule({ scheduleKind: "hourly", minute: 5 }))).toBe("每小时 :05");
    expect(automationScheduleLabel(schedule({ scheduleKind: "daily", time: "9:30" }))).toBe("每天 09:30");
    expect(automationScheduleLabel(schedule({ scheduleKind: "weekdays" }))).toBe("工作日 09:00");
    expect(automationScheduleLabel(schedule({ scheduleKind: "weekly", dayOfWeek: 3 }))).toBe("周三 09:00");
  });
});

describe("background automation service", () => {
  beforeEach(() => invoke.mockReset());

  it("only runs the renderer scheduler when the system service is disabled", () => {
    expect(shouldUseLocalScheduler("desktop", false)).toBe(true);
    expect(shouldUseLocalScheduler("desktop", true)).toBe(false);
    expect(shouldUseLocalScheduler("desktop", null)).toBe(false);
    expect(shouldUseLocalScheduler("desktop", undefined)).toBe(false);
    expect(shouldUseLocalScheduler("mobile", false)).toBe(false);
    expect(shouldUseLocalScheduler("browser", false)).toBe(false);
  });

  it("calls the host commands and preserves camelCase arguments", async () => {
    const status: AutomationServiceStatus = {
      supported: true,
      enabled: false,
      loaded: false,
      label: "ai.pi.gui.automations",
      plistPath: "/Users/me/Library/LaunchAgents/ai.pi.gui.automations.plist",
      detail: null,
    };
    invoke.mockResolvedValueOnce(status);
    await expect(automationServiceStatus()).resolves.toEqual(status);
    expect(invoke).toHaveBeenLastCalledWith("automation_service_status");

    invoke.mockResolvedValueOnce({ ...status, enabled: true, loaded: true });
    await expect(automationServiceSetEnabled(true)).resolves.toMatchObject({ enabled: true, loaded: true });
    expect(invoke).toHaveBeenLastCalledWith("automation_service_set_enabled", { enabled: true });
  });

  it("uses a dedicated window event to wake the scheduler", () => {
    expect(AUTOMATION_SERVICE_CHANGED_EVENT).toBe("orbit:automation-service-changed");
  });
});
