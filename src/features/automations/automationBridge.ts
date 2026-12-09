import { useEffect } from "react";
import { onStatus, request } from "../../lib/rpc";
import { useWorkspace } from "../../lib/store";
import {
  automationRunNow,
  automationScheduleLabel,
  automationsDelete,
  automationsList,
  automationsUpsert,
  formatOnceAt,
  nextAutomationRunAt,
  relativeFromNow,
  type Automation,
  type AutomationRuntimeMode,
  type AutomationSchedule,
  type AutomationScheduleKind,
  type AutomationUpsert,
} from "../../lib/automations";

/**
 * The agent-side half of this bridge is `src-tauri/resources/automations.ts`.
 * The extension publishes a request on this status key; the app runs the store
 * command and answers through the `gui-automation-result` extension command on
 * the same connection. Both names are duplicated there on purpose.
 */
export const AUTOMATION_STATUS = "gui-automation";
export const AUTOMATION_RESULT_COMMAND = "gui-automation-result";

/** A schedule as the model describes it. `at` is already epoch ms: the extension resolves "in 10 minutes". */
export type AutomationScheduleInput = {
  kind: AutomationScheduleKind;
  time?: string;
  minute?: number;
  dayOfWeek?: number;
  intervalMinutes?: number;
  at?: number;
};

export type AutomationRequest =
  | { requestId: string; action: "create"; name: string; prompt: string; schedule: AutomationScheduleInput; cwd: string; runtimeMode?: AutomationRuntimeMode }
  | { requestId: string; action: "list" }
  | { requestId: string; action: "update"; id: string; name?: string; prompt?: string; schedule?: AutomationScheduleInput; enabled?: boolean; runtimeMode?: AutomationRuntimeMode }
  | { requestId: string; action: "delete"; id: string }
  | { requestId: string; action: "run"; id: string };

/** What the model reads back: one line per field, already in the user's language and zone. */
export type AutomationSummary = {
  id: string;
  name: string;
  scheduleLabel: string;
  enabled: boolean;
  /** "12月8日 14:00" in the user's zone; absent once a `once` schedule has finished. */
  nextRun?: string;
  /** "in 3 hours" style, for schedules that keep going. */
  nextRunIn?: string;
  lastRunStatus?: string;
  lastRunError?: string;
  cwd: string;
  runtimeMode: AutomationRuntimeMode;
};

export type AutomationBridgeResult =
  | { ok: true; automation?: AutomationSummary; automations?: AutomationSummary[] }
  | { ok: false; error: string };

const DEFAULT_RUNTIME_MODE: AutomationRuntimeMode = "supervised";
const seenLimit = 200;

export function describeAutomation(automation: Automation, now = Date.now()): AutomationSummary {
  const upcoming = automation.enabled && automation.nextRunAt > now;
  return {
    id: automation.id,
    name: automation.name,
    scheduleLabel: automationScheduleLabel(automation),
    enabled: automation.enabled,
    ...(upcoming ? { nextRun: formatOnceAt(automation.nextRunAt, now), nextRunIn: relativeFromNow(automation.nextRunAt, now) } : {}),
    ...(automation.lastRunStatus ? { lastRunStatus: automation.lastRunStatus } : {}),
    ...(automation.lastRunError ? { lastRunError: automation.lastRunError } : {}),
    cwd: automation.cwd,
    runtimeMode: automation.runtimeMode as AutomationRuntimeMode,
  };
}

function scheduleFields(schedule: AutomationScheduleInput, now: number) {
  const minute = clamp(Math.floor(schedule.minute ?? 0), 0, 59);
  const dayOfWeek = clamp(Math.floor(schedule.dayOfWeek ?? 1), 0, 6);
  const time = /^\d{2}:\d{2}$/.test(schedule.time ?? "") ? schedule.time! : "09:00";
  const fields = { scheduleKind: schedule.kind, minute, time, dayOfWeek, intervalMinutes: 0 };
  if (schedule.kind === "once") {
    const at = schedule.at;
    if (typeof at !== "number" || !Number.isFinite(at)) throw new Error("单次运行需要 schedule.at（一个时间）");
    if (at <= now) throw new Error("这个时间已经过去了，请给一个未来的时间");
    return { ...fields, nextRunAt: at };
  }
  if (schedule.kind === "interval") {
    const intervalMinutes = Math.floor(schedule.intervalMinutes ?? 0);
    if (!(intervalMinutes >= 1 && intervalMinutes <= 7 * 24 * 60)) throw new Error("intervalMinutes 需要在 1 到 10080（一周）之间");
    return { ...fields, intervalMinutes, nextRunAt: nextAutomationRunAt({ ...fields, intervalMinutes }, now) };
  }
  return { ...fields, nextRunAt: nextAutomationRunAt(fields as AutomationSchedule, now) };
}

function sameSchedule(current: Automation, next: AutomationScheduleInput) {
  if (current.scheduleKind !== next.kind) return false;
  if (next.kind === "once") return current.nextRunAt === next.at;
  if (next.kind === "interval") return (current.intervalMinutes ?? 0) === Math.floor(next.intervalMinutes ?? 0);
  if (next.kind === "hourly") return current.minute === Math.floor(next.minute ?? 0);
  const time = /^\d{2}:\d{2}$/.test(next.time ?? "") ? next.time! : "09:00";
  if (current.time !== time) return false;
  return next.kind !== "weekly" || current.dayOfWeek === Math.floor(next.dayOfWeek ?? 1);
}

function notFound(id: string): never {
  throw new Error(`找不到自动化 ${id}；先用 action: "list" 查看 id`);
}

async function apply(request: AutomationRequest, now: number): Promise<Extract<AutomationBridgeResult, { ok: true }>> {
  switch (request.action) {
    case "list": {
      const items = await automationsList();
      return { ok: true, automations: items.map((item) => describeAutomation(item, now)) };
    }
    case "create": {
      const name = request.name?.trim();
      const prompt = request.prompt?.trim();
      if (!name) throw new Error("自动化需要一个名称（name）");
      if (!prompt) throw new Error("自动化需要一条指令（prompt）");
      if (!request.cwd?.trim()) throw new Error("自动化需要一个运行目录（cwd）");
      const { nextRunAt, ...schedule } = scheduleFields(request.schedule, now);
      const input: AutomationUpsert = {
        id: crypto.randomUUID(),
        name,
        prompt,
        harness: "pi",
        model: "",
        modelSettings: {},
        cwd: request.cwd,
        sessionFolderId: "",
        reuseSession: false,
        runtimeMode: request.runtimeMode ?? DEFAULT_RUNTIME_MODE,
        triggerKind: "time",
        triggerEvent: "",
        ...schedule,
        missedRunGraceMinutes: 120,
        enabled: true,
        nextRunAt,
      };
      return { ok: true, automation: describeAutomation(await automationsUpsert(input, now), now) };
    }
    case "update": {
      const current = (await automationsList()).find((item) => item.id === request.id);
      if (!current) notFound(request.id);
      const enabled = request.enabled ?? current.enabled;
      const resuming = request.enabled === true && !current.enabled;
      const scheduleChanged = request.schedule !== undefined && !sameSchedule(current, request.schedule);
      // A finished `once` schedule has no next slot to resume into.
      if (resuming && current.scheduleKind === "once" && !scheduleChanged) {
        throw new Error("单次自动化已经结束，不能直接恢复；要再跑一次请用 schedule.at 给一个新的时间，或 action: \"run\" 立即运行");
      }
      const base: AutomationScheduleInput = {
        kind: current.scheduleKind,
        minute: current.minute,
        time: current.time,
        dayOfWeek: current.dayOfWeek,
        intervalMinutes: current.intervalMinutes ?? 0,
        at: current.nextRunAt,
      };
      const { nextRunAt, ...schedule } = scheduleFields(request.schedule ?? base, now);
      const input: AutomationUpsert = {
        id: current.id,
        name: request.name?.trim() || current.name,
        prompt: request.prompt?.trim() || current.prompt,
        harness: current.harness,
        model: current.model,
        modelSettings: current.modelSettings,
        cwd: current.cwd,
        sessionFolderId: current.sessionFolderId,
        reuseSession: current.reuseSession,
        runtimeMode: request.runtimeMode ?? (current.runtimeMode as AutomationRuntimeMode),
        triggerKind: current.triggerKind,
        triggerEvent: current.triggerEvent,
        ...schedule,
        missedRunGraceMinutes: current.missedRunGraceMinutes,
        enabled,
        // Recompute when the schedule moved, on resume, or when the saved slot is already overdue.
        nextRunAt: scheduleChanged || resuming || current.nextRunAt <= now ? nextRunAt : current.nextRunAt,
      };
      return { ok: true, automation: describeAutomation(await automationsUpsert(input, now), now) };
    }
    case "delete": {
      const current = (await automationsList()).find((item) => item.id === request.id);
      if (!current) notFound(request.id);
      await automationsDelete(request.id);
      return { ok: true };
    }
    case "run": {
      const current = (await automationsList()).find((item) => item.id === request.id);
      if (!current) notFound(request.id);
      const run = await automationRunNow(request.id, now);
      // The scheduler launches manual runs from this event, exactly like the 立即运行 button.
      window.dispatchEvent(new CustomEvent("orbit:automation-run", { detail: { automation: current, run } }));
      return { ok: true, automation: describeAutomation(current, now) };
    }
  }
}

/** Run one request against the Rust store. Every failure becomes `ok: false` so the model can read it. */
export async function handleAutomationRequest(
  request: AutomationRequest,
  now = Date.now(),
): Promise<AutomationBridgeResult> {
  try {
    return await apply(request, now);
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

function parseRequest(text: string): AutomationRequest | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  const request = value as Partial<AutomationRequest> | null;
  if (!request || typeof request.requestId !== "string" || typeof request.action !== "string") return null;
  return request as AutomationRequest;
}

function clamp(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value));
}

/** Answer the extension on the connection that asked. */
export async function answerAutomationRequest(connectionId: string, asked: AutomationRequest) {
  const result = await handleAutomationRequest(asked);
  const message = `/${AUTOMATION_RESULT_COMMAND} ${JSON.stringify({ requestId: asked.requestId, ...result })}`;
  // The command runs immediately even while the tool call is still waiting on it.
  await request({ type: "prompt", message }, 10_000, connectionId).catch(() => undefined);
}

/**
 * Mount once: agent calls to the `automation` tool arrive here from every
 * connection, background sessions included, so the model gets the real id and
 * next run back instead of a hopeful "saved".
 */
export function useAutomationBridge(): void {
  const runtimeTarget = useWorkspace((state) => state.runtimeTarget);
  useEffect(() => {
    if (runtimeTarget !== "desktop") return;
    const seen = new Set<string>();
    return onStatus(AUTOMATION_STATUS, (connectionId, text) => {
      const request = parseRequest(text);
      // A reconnect replays the status; the extension only waits once per request.
      if (!request || seen.has(request.requestId)) return;
      seen.add(request.requestId);
      if (seen.size > seenLimit) seen.delete(seen.values().next().value as string);
      void answerAutomationRequest(connectionId, request);
    });
  }, [runtimeTarget]);
}
