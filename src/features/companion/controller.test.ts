import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { CallState } from "@/features/voice/model/call";
import type { CompanionFrame } from "./model/bridge";

/**
 * The companion controller is the side that acts: shortcuts, the voice call,
 * the bound session's event stream and the overlay window. Everything it
 * touches is a Tauri or rpc boundary, so each one is captured here and the
 * test drives the controller the way the world would: a shortcut edge, a
 * binding appearing, a session event arriving, an action from the overlay.
 */
const world = {
  tauri: true,
  /** Shortcut → handler, as `register` receives them. */
  shortcuts: new Map<string, (event: { state: string }) => void>(),
  registered: [] as string[],
  unregistered: [] as string[],
  /** Shortcuts whose registration fails, as when another app owns them. */
  failRegister: new Set<string>(),
  /** Event name → handlers, as `listen` receives them. */
  listeners: new Map<string, Set<(event: { payload: unknown }) => void>>(),
  emitted: [] as Array<[string, unknown]>,
  invoked: [] as Array<[string, unknown]>,
  /** The session-event subscription, by connection id. */
  subscribers: new Map<string, (event: { event: unknown }) => void>(),
  unsubscribed: [] as string[],
  requested: [] as Array<[unknown, number | undefined, string | undefined]>,
  answered: [] as Array<[unknown, unknown, string | undefined]>,
  syncedModes: [] as Array<[string, boolean]>,
  modeOverrides: [] as Array<[string, boolean | null]>,
  prompts: [] as Array<[unknown, string | undefined]>,
  connects: [] as string[],
  spoken: [] as string[],
  dialogs: [] as Array<{ id: string; method: string }>,
  cwd: "/p",
  homeDir: "/Users/test",
  connection: "online" as "online" | "offline",
  connectionId: "conn-1",
  binding: null as null | { connectionId: string; sessionFile: string; cwd: string },
  call: { state: "off" as CallState, error: null as string | null, muted: false, turns: [], level: 0, outputLevel: 0, engineId: "" },
  callListeners: new Set<() => void>(),
  callStarts: 0,
  mutes: [] as boolean[],
  interrupts: 0,
  capture: {
    recording: false,
    starts: 0,
    cancels: 0,
    finishText: "打开计算器",
    callbacks: null as null | { onLevel: (n: number) => void; onPartial: (t: string) => void; onSilent: (s: boolean) => void; onError: (m: string) => void },
  },
};

vi.mock("@tauri-apps/api/core", () => ({
  isTauri: () => world.tauri,
  Channel: class { onmessage: ((ev: unknown) => void) | null = null },
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: (name: string, handler: (event: { payload: unknown }) => void) => {
    const set = world.listeners.get(name) ?? new Set();
    set.add(handler);
    world.listeners.set(name, set);
    return Promise.resolve(() => { set.delete(handler) });
  },
  emitTo: async (target: string, name: string, payload: unknown) => { world.emitted.push([`${target}:${name}`, payload]); },
}));
vi.mock("@tauri-apps/plugin-global-shortcut", () => ({
  isRegistered: async (key: string) => world.registered.includes(key),
  register: async (key: string, handler: (event: { state: string }) => void) => { if (world.failRegister.has(key)) throw new Error("taken"); world.registered.push(key); world.shortcuts.set(key, handler); },
  unregister: async (key: string) => { world.unregistered.push(key); world.shortcuts.delete(key); },
}));
vi.mock("@/lib/native", () => ({
  invoke: async (name: string, args: unknown) => {
    world.invoked.push([name, args]);
    if (name === "companion_escape_watch") return { watching: false, permission: false };
    return undefined;
  },
}));
vi.mock("@/lib/rpc", () => ({
  request: async (command: unknown, timeout?: number, target?: string) => { world.requested.push([command, timeout, target]); return undefined; },
  subscribeSessionEvents: (id: string, listener: (event: { event: unknown }) => void) => { world.subscribers.set(id, listener); return () => { world.unsubscribed.push(id); world.subscribers.delete(id) }; },
  syncComputerUseMode: async (target: string, enabled: boolean) => { world.syncedModes.push([target, enabled]); },
  setSessionComputerUseOverride: (target: string, enabled: boolean | null) => { world.modeOverrides.push([target, enabled]); },
  answerDialog: async (request: unknown, answer: unknown, target?: string) => { world.answered.push([request, answer, target]); },
  connect: async (cwd: string) => { world.connects.push(cwd); world.connection = "online"; world.connectionId = cwd; },
  connections: { has: (id: string) => world.connection === "online" && id === world.connectionId },
  connectionSnapshot: () => ({ transcript: { running: false, messages: [] } }),
  sendPrompt: async (command: unknown, target?: string) => { world.prompts.push([command, target]); },
  speakSpeech: async (text: string) => { world.spoken.push(text); return { mode: "off" }; },
  stopSpeechSpeak: async () => undefined,
}));
vi.mock("@/lib/store", () => ({
  useWorkspace: {
    getState: () => ({
      dialogs: [...world.dialogs],
      computerUseEnabled: false,
      cwd: world.cwd,
      homeDir: world.homeDir,
      connection: world.connection,
      connectionId: world.connectionId,
      transcript: { running: false },
    }),
  },
}));
vi.mock("./voiceCapture", () => ({
  CompanionVoiceCapture: class {
    isRecording() { return world.capture.recording; }
    async start(callbacks: typeof world.capture.callbacks) {
      world.capture.recording = true;
      world.capture.starts++;
      world.capture.callbacks = callbacks;
    }
    async finish() {
      world.capture.recording = false;
      return { text: world.capture.finishText, noSpeech: !world.capture.finishText };
    }
    cancel() {
      world.capture.recording = false;
      world.capture.cancels++;
    }
  },
}));
vi.mock("@/features/voice/model/call", () => ({
  voiceCall: {
    getSnapshot: () => world.call,
    subscribe: (listener: () => void) => { world.callListeners.add(listener); return () => { world.callListeners.delete(listener) }; },
    start: async () => { world.callStarts++; setCall({ state: "connecting" }); },
    setMuted: (muted: boolean) => { world.mutes.push(muted); setCall({ muted }); },
    interrupt: () => { world.interrupts++; },
  },
}));
vi.mock("@/features/voice/model/binding", () => ({ voiceBinding: () => world.binding }));

function setCall(patch: Partial<typeof world.call>) {
  world.call = { ...world.call, ...patch };
  for (const listener of [...world.callListeners]) listener();
}

/** The last frame sent to the overlay. */
function lastFrame(): CompanionFrame {
  const last = world.emitted.filter(([name]) => name === "companion:orbit:companion-state").at(-1);
  if (!last) throw new Error("no frame was emitted");
  return last[1] as CompanionFrame;
}

const frames = () => world.emitted.filter(([name]) => name === "companion:orbit:companion-state").map(([, payload]) => payload as CompanionFrame);
const invokes = (name: string) => world.invoked.filter(([invoked]) => invoked === name).map(([, args]) => args);

function shortcut(key: string, state: "Pressed" | "Released") {
  const handler = world.shortcuts.get(key);
  if (!handler) throw new Error(`${key} was not registered`);
  handler({ state });
}

function overlayAction(payload: unknown) {
  const handlers = world.listeners.get("orbit:companion-action");
  if (!handlers?.size) throw new Error("controller does not listen for overlay actions");
  for (const handler of [...handlers]) handler({ payload });
}

function killEvent() {
  const handlers = world.listeners.get("orbit:companion-kill");
  if (!handlers?.size) throw new Error("controller does not listen for the kill switch");
  for (const handler of [...handlers]) handler({ payload: null });
}

function sessionEvent(event: Record<string, unknown>) {
  const listener = world.subscribers.get("conn-1");
  if (!listener) throw new Error("no session subscriber for conn-1");
  listener({ event: { toolCallId: "call-1", toolName: "gui_task", ...event } });
}

const WINDOW = { x: 100, y: 80, w: 1200, h: 800 };
const FRAME = { x: 412, y: 188, w: 160, h: 28 };
const progress = (type: string, payload: Record<string, unknown>) => ({ type: "tool_execution_update", partialResult: { details: { kind: "gui_task_progress", event: { type, step: 1, status: "running", payload } } } });

let dispose: (() => void) | null = null;

async function install() {
  const { installCompanion } = await import("./controller");
  dispose = installCompanion();
  await vi.waitFor(() => expect([...world.registered].sort()).toEqual(["Control+Shift+Escape", "Control+Shift+Space"]));
}

/** Presses talk, lets the call open and the binding appear, and settles the attach poll. */
async function openCall() {
  shortcut("Control+Shift+Space", "Pressed");
  setCall({ state: "listening" });
  world.binding = { connectionId: "conn-1", sessionFile: "/p/s.jsonl", cwd: "/p" };
  await vi.advanceTimersByTimeAsync(200);
}

beforeEach(() => {
  vi.useFakeTimers();
  world.tauri = true;
  world.shortcuts.clear();
  world.registered = [];
  world.unregistered = [];
  world.failRegister.clear();
  world.listeners.clear();
  world.emitted = [];
  world.invoked = [];
  world.subscribers.clear();
  world.unsubscribed = [];
  world.requested = [];
  world.answered = [];
  world.syncedModes = [];
  world.modeOverrides = [];
  world.prompts = [];
  world.connects = [];
  world.spoken = [];
  world.dialogs = [];
  world.cwd = "/p";
  world.homeDir = "/Users/test";
  world.connection = "online";
  world.connectionId = "conn-1";
  world.binding = null;
  world.call = { state: "off", error: null, muted: false, turns: [], level: 0, outputLevel: 0, engineId: "" };
  world.callListeners.clear();
  world.callStarts = 0;
  world.mutes = [];
  world.interrupts = 0;
  world.capture = { recording: false, starts: 0, cancels: 0, finishText: "打开计算器", callbacks: null };
  localStorage.removeItem("pi-gui.companionTalkShortcut");
  // Existing suite exercises the legacy Rime call path; STT default path is tested in its own block below.
  localStorage.setItem("pi-gui.companionVoiceEngine", "rime");
});

afterEach(async () => {
  dispose?.();
  dispose = null;
  await vi.advanceTimersByTimeAsync(0);
  vi.useRealTimers();
});

describe("companion controller", () => {
  test("installs both shortcuts and asks Rust to watch Esc×2", async () => {
    await install();
    expect([...world.shortcuts.keys()]).toEqual(["Control+Shift+Space", "Control+Shift+Escape"]);
    expect(invokes("companion_escape_watch")).toEqual([{ enabled: true }]);
    expect(world.listeners.has("orbit:companion-action")).toBe(true);
    expect(world.listeners.has("orbit:companion-kill")).toBe(true);
  });

  test("is a no-op outside Tauri", async () => {
    world.tauri = false;
    const { installCompanion } = await import("./controller");
    const stop = installCompanion();
    expect(world.registered).toEqual([]);
    stop();
  });

  test("a second install shares the first instance and owns nothing", async () => {
    const { installCompanion } = await import("./controller");
    const first = installCompanion();
    const second = installCompanion();
    await vi.advanceTimersByTimeAsync(0);
    expect(world.registered.filter(key => key === "Control+Shift+Space")).toHaveLength(1);
    // The second disposer must not take the shared controller down.
    second();
    await vi.advanceTimersByTimeAsync(0);
    expect(world.unregistered).toEqual([]);
    overlayAction({ type: "stop" });
    expect(world.interrupts).toBe(1);
    first();
    await vi.advanceTimersByTimeAsync(0);
    expect(world.unregistered.sort()).toEqual(["Control+Shift+Escape", "Control+Shift+Space"]);
    dispose = null;
  });

  test("holding talk opens the call, shows the overlay, and releasing mutes", async () => {
    await install();
    shortcut("Control+Shift+Space", "Pressed");
    await vi.advanceTimersByTimeAsync(0);
    expect(world.callStarts).toBe(1);
    expect(invokes("companion_show").length).toBe(1);
    expect(lastFrame().call.state).toBe("connecting");
    shortcut("Control+Shift+Space", "Released");
    expect(world.mutes).toEqual([true]);
    expect(lastFrame().call.muted).toBe(true);
    // Pressing again while up and muted opens the microphone; releasing mutes again.
    shortcut("Control+Shift+Space", "Pressed");
    expect(world.mutes).toEqual([true, false]);
    expect(world.callStarts).toBe(1);
    shortcut("Control+Shift+Space", "Released");
    expect(world.mutes).toEqual([true, false, true]);
    // Releasing when already muted is a no-op.
    shortcut("Control+Shift+Space", "Released");
    expect(world.mutes).toEqual([true, false, true]);
  });

  test("follows the voice binding: enables Computer Use, sets the mode, subscribes to the session", async () => {
    await install();
    await openCall();
    expect(world.syncedModes).toEqual([["conn-1", true]]);
    expect(world.requested).toEqual([[{ type: "prompt", message: '/gui-companion-mode {"mode":"background"}' }, 30_000, "conn-1"]]);
    expect(world.subscribers.has("conn-1")).toBe(true);
  });

  test("a call opened elsewhere is followed too", async () => {
    await install();
    setCall({ state: "listening" });
    world.binding = { connectionId: "conn-1", sessionFile: "/p/s.jsonl", cwd: "/p" };
    await vi.advanceTimersByTimeAsync(200);
    expect(world.subscribers.has("conn-1")).toBe(true);
    expect(invokes("companion_show").length).toBe(1);
  });

  test("gui_task progress becomes overlay frames and overlay geometry", async () => {
    await install();
    await openCall();
    sessionEvent({ type: "tool_execution_start", toolName: "gui_task", args: {} });
    expect(lastFrame().state.phase).toBe("thinking");
    sessionEvent(progress("decided", { operation: "CLICK", candidate: "button 播放", target: { frame: FRAME, window: WINDOW, app: "Demo", title: "Demo" } }));
    const frame = lastFrame();
    expect(frame.state.phase).toBe("planned");
    expect(frame.state.target).toEqual({ frame: FRAME, window: WINDOW, app: "Demo", title: "Demo" });
    expect(invokes("companion_geometry")).toEqual([{ rect: WINDOW }]);
    // The same window on the next step does not move the overlay.
    sessionEvent(progress("confirming", { summary: "点击「删除」？", target: { frame: FRAME, window: WINDOW } }));
    expect(lastFrame().state.phase).toBe("confirming");
    expect(invokes("companion_geometry")).toHaveLength(1);
    // While a run is active the overlay is shown and never scheduled to hide.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(invokes("companion_hide")).toEqual([]);
  });

  test("a finished run with the call down hides the overlay after a grace period", async () => {
    await install();
    await openCall();
    sessionEvent(progress("status", { final: true, status: "done", actions: 2, decisions: 4 }));
    expect(lastFrame().state.phase).toBe("finished");
    // Call still up: nothing hides.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(invokes("companion_hide")).toEqual([]);
    // Hang up: the grace period starts, then the overlay goes.
    setCall({ state: "off" });
    world.binding = null;
    await vi.advanceTimersByTimeAsync(3_999);
    expect(invokes("companion_hide")).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(invokes("companion_hide")).toEqual([undefined]);
  });

  test("the kill shortcut aborts the run, cuts the speech and reports it stopped", async () => {
    await install();
    await openCall();
    sessionEvent(progress("decided", { operation: "CLICK", target: { frame: FRAME, window: WINDOW } }));
    shortcut("Control+Shift+Escape", "Pressed");
    expect(world.requested.at(-1)).toEqual([{ type: "abort" }, 60_000, "conn-1"]);
    expect(world.interrupts).toBe(1);
    expect(lastFrame().state).toMatchObject({ phase: "stopped", status: "aborted", confirm: null });
    // Released edges of the kill shortcut do nothing.
    shortcut("Control+Shift+Escape", "Released");
    expect(world.interrupts).toBe(1);
    // With the call still up, the overlay stays.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(invokes("companion_hide")).toEqual([]);
  });

  test("Esc×2 from the Rust tap is the same stop", async () => {
    await install();
    await openCall();
    sessionEvent(progress("decided", { operation: "CLICK", target: { frame: FRAME, window: WINDOW } }));
    killEvent();
    expect(world.requested.at(-1)).toEqual([{ type: "abort" }, 60_000, "conn-1"]);
    expect(lastFrame().state.phase).toBe("stopped");
  });

  test("stopping with nothing running only cuts the speech and schedules the hide", async () => {
    await install();
    await openCall();
    shortcut("Control+Shift+Escape", "Pressed");
    expect(world.requested).toHaveLength(1);
    expect(world.interrupts).toBe(1);
    expect(lastFrame().state.phase).toBe("idle");
    setCall({ state: "off" });
    await vi.advanceTimersByTimeAsync(4_500);
    expect(invokes("companion_hide").length).toBe(1);
  });

  test("the overlay's stop and talk actions behave like the shortcuts", async () => {
    await install();
    overlayAction({ type: "talk", pressed: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(world.callStarts).toBe(1);
    overlayAction({ type: "talk", pressed: false });
    expect(world.mutes).toEqual([true]);
    overlayAction({ type: "stop" });
    expect(world.interrupts).toBe(1);
    overlayAction({ type: "explode" });
    expect(world.interrupts).toBe(1);
  });

  test("confirming from the overlay answers the newest confirm dialog on the bound session", async () => {
    await install();
    await openCall();
    sessionEvent(progress("confirming", { summary: "是否执行？" }));
    world.dialogs.push({ id: "d1", method: "input" }, { id: "d2", method: "confirm" });
    overlayAction({ type: "confirm", accept: true });
    expect(world.answered).toEqual([[{ id: "d2", method: "confirm" }, { confirmed: true }, "conn-1"]]);
    expect(lastFrame().state.phase).toBe("acting");
    // Only while a confirmation is pending.
    overlayAction({ type: "confirm", accept: false });
    expect(world.answered).toHaveLength(1);
    sessionEvent(progress("confirming", { summary: "再来？" }));
    overlayAction({ type: "confirm", accept: false });
    expect(world.answered.at(-1)).toEqual([{ id: "d2", method: "confirm" }, { cancelled: true }, "conn-1"]);
    expect(lastFrame().state.phase).toBe("stopped");
  });

  test("without a pending dialog a confirm click changes nothing", async () => {
    await install();
    await openCall();
    sessionEvent(progress("confirming", { summary: "是否执行？" }));
    overlayAction({ type: "confirm", accept: true });
    expect(world.answered).toEqual([]);
    expect(lastFrame().state.phase).toBe("confirming");
  });

  test("switching mode persists it and tells the bound session", async () => {
    await install();
    await openCall();
    overlayAction({ type: "mode", mode: "guide" });
    expect(world.requested.at(-1)).toEqual([{ type: "prompt", message: '/gui-companion-mode {"mode":"guide"}' }, 30_000, "conn-1"]);
    expect(lastFrame().mode).toBe("guide");
    // Same mode again: nothing is sent.
    overlayAction({ type: "mode", mode: "guide" });
    expect(world.requested).toHaveLength(2);
    overlayAction({ type: "mode", mode: "turbo" });
    expect(lastFrame().mode).toBe("guide");
  });

  test("dispose unregisters the shortcuts, unsubscribes the session and stops listening", async () => {
    await install();
    await openCall();
    dispose!();
    dispose = null;
    await vi.advanceTimersByTimeAsync(0);
    // Both old keys were released; the new instance also released the kill key
    // before re-registering it, since it was still registered.
    expect(new Set(world.unregistered)).toEqual(new Set(["Control+Shift+Escape", "Control+Shift+Space"]));
    expect(world.unsubscribed).toEqual(["conn-1"]);
    expect(world.listeners.get("orbit:companion-action")?.size ?? 0).toBe(0);
    expect(world.listeners.get("orbit:companion-kill")?.size ?? 0).toBe(0);
    expect(world.callListeners.size).toBe(0);
    // A later session event reaches nobody.
    const before = frames().length;
    expect(() => sessionEvent(progress("decided", { operation: "CLICK" }))).toThrow(/no session subscriber/);
    expect(frames().length).toBe(before);
    // And the install can happen again cleanly.
    await install();
    expect(world.registered).toHaveLength(4);
  });

  test("a stored talk shortcut is registered instead of the default", async () => {
    localStorage.setItem("pi-gui.companionTalkShortcut", "Alt+Space");
    const { installCompanion } = await import("./controller");
    dispose = installCompanion();
    await vi.waitFor(() => expect(world.registered).toContain("Alt+Space"));
    expect(world.registered).not.toContain("Control+Shift+Space");
    shortcut("Alt+Space", "Pressed");
    await vi.advanceTimersByTimeAsync(0);
    expect(world.callStarts).toBe(1);
  });

  test("a stored talk shortcut another app owns falls back to the default", async () => {
    localStorage.setItem("pi-gui.companionTalkShortcut", "Alt+Space");
    world.failRegister.add("Alt+Space");
    const { installCompanion } = await import("./controller");
    dispose = installCompanion();
    await vi.waitFor(() => expect(world.registered).toContain("Control+Shift+Space"));
    expect(world.registered).not.toContain("Alt+Space");
    expect(world.registered).toContain("Control+Shift+Escape");
  });

  test("restart takes the instance down and brings a new one up with the current shortcut", async () => {
    await install();
    await openCall();
    localStorage.setItem("pi-gui.companionTalkShortcut", "Super+Space");
    const { restartCompanion } = await import("./controller");
    restartCompanion();
    await vi.waitFor(() => expect(world.registered.filter(key => key === "Super+Space")).toHaveLength(1));
    // Both old keys were released; the new instance also released the kill key
    // before re-registering it, since it was still registered.
    expect(new Set(world.unregistered)).toEqual(new Set(["Control+Shift+Escape", "Control+Shift+Space"]));
    // The old session subscription is gone; the new instance follows the call again.
    expect(world.unsubscribed).toEqual(["conn-1"]);
    await vi.advanceTimersByTimeAsync(200);
    expect(world.subscribers.has("conn-1")).toBe(true);
    expect(world.callStarts).toBe(1);
    localStorage.removeItem("pi-gui.companionTalkShortcut");
  });

  test("a shortcut another app owns does not take the feature down", async () => {
    world.failRegister.add("Control+Shift+Space");
    const { installCompanion } = await import("./controller");
    dispose = installCompanion();
    await vi.waitFor(() => expect(world.registered).toEqual(["Control+Shift+Escape"]));
    expect(world.listeners.has("orbit:companion-action")).toBe(true);
    // The overlay's own buttons still work without the talk key.
    overlayAction({ type: "talk", pressed: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(world.callStarts).toBe(1);
    overlayAction({ type: "stop" });
    expect(world.interrupts).toBe(1);
  });

  test("default STT push-to-talk streams Chinese subtitles, locks Computer Use override, and dispatches even without an open project", async () => {
    localStorage.removeItem("pi-gui.companionVoiceEngine");
    world.cwd = "";
    world.connection = "offline";
    world.connectionId = "";
    world.capture.finishText = "打开计算器算 123 乘 456";
    await install();

    shortcut("Control+Shift+Space", "Pressed");
    await vi.advanceTimersByTimeAsync(0);
    expect(world.callStarts).toBe(0);
    expect(world.capture.starts).toBe(1);
    expect(invokes("companion_show").length).toBe(1);

    world.capture.callbacks?.onPartial("打开计算器");
    expect(lastFrame().voice).toMatchObject({ engine: "stt", status: "listening", transcript: "打开计算器" });

    shortcut("Control+Shift+Space", "Released");
    await vi.advanceTimersByTimeAsync(0);
    expect(world.connects).toEqual(["/Users/test"]);
    expect(world.modeOverrides).toContainEqual(["/Users/test", true]);
    expect(world.syncedModes).toContainEqual(["/Users/test", true]);
    expect(world.prompts).toEqual([[{ type: "prompt", message: "打开计算器算 123 乘 456" }, "/Users/test"]]);
  });

  test("spoken '可以' during confirming answers the dialog directly instead of prompting Pi", async () => {
    localStorage.removeItem("pi-gui.companionVoiceEngine");
    world.connection = "online";
    world.connectionId = "conn-1";
    await install();

    // First voice command attaches to conn-1.
    world.capture.finishText = "删除草稿";
    shortcut("Control+Shift+Space", "Pressed");
    await vi.advanceTimersByTimeAsync(0);
    shortcut("Control+Shift+Space", "Released");
    await vi.advanceTimersByTimeAsync(0);
    expect(world.prompts).toHaveLength(1);

    // Driver asks for confirmation.
    sessionEvent({ type: "tool_execution_start" });
    sessionEvent(progress("confirming", { summary: "点击「删除」？", target: { frame: FRAME, window: WINDOW } }));
    world.dialogs.push({ id: "d-confirm", method: "confirm" });
    expect(lastFrame().state.phase).toBe("confirming");

    // User holds talk and says "可以" -> answers dialog directly, no new Pi prompt!
    world.capture.finishText = "可以。";
    shortcut("Control+Shift+Space", "Pressed");
    await vi.advanceTimersByTimeAsync(0);
    shortcut("Control+Shift+Space", "Released");
    await vi.advanceTimersByTimeAsync(0);
    expect(world.answered).toEqual([[{ id: "d-confirm", method: "confirm" }, { confirmed: true }, "conn-1"]]);
    expect(world.prompts).toHaveLength(1);
  });
});
