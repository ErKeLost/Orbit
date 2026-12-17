import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { act } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";

// The overlay page only ever talks to Tauri: it listens for frames and emits
// actions. Both are captured here so a test can push a frame in and read the
// actions back out.
const listen = vi.fn();
const emit = vi.fn(async () => undefined);
const invoke = vi.fn(async () => undefined);
vi.mock("@tauri-apps/api/event", () => ({
  listen: (name: string, handler: (event: { payload: unknown }) => void) => {
    listen(name, handler);
    return Promise.resolve(() => undefined);
  },
  emit: (...args: unknown[]) => emit(...args),
}));
vi.mock("../lib/native", () => ({ invoke: (...args: unknown[]) => invoke(...args) }));

const { Companion } = await import("./Companion");
const { COMPANION_ACTION_EVENT, COMPANION_STATE_EVENT, buildFrame } = await import("../features/companion/model/bridge");
const { initialCompanionState } = await import("../features/companion/model/intents");

type Handler = (event: { payload: unknown }) => void;
const mounted: Array<{ root: Root; host: HTMLElement }> = [];

async function mount() {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => { root.render(<Companion />); });
  mounted.push({ root, host });
  const handler = listen.mock.calls.find(call => call[0] === COMPANION_STATE_EVENT)?.[1] as Handler | undefined;
  if (!handler) throw new Error("Companion did not subscribe to its state event");
  return { root, host, handler };
}

async function push(handler: Handler, payload: unknown) {
  await act(async () => { handler({ payload }); });
}

let seq = 0;
function frame(overrides: Partial<{ phase: string; caption: string; confirm: { summary: string } | null; callState: string; muted: boolean; mode: string }> = {}) {
  const state = { ...initialCompanionState(), phase: overrides.phase ?? "idle", caption: overrides.caption ?? "", confirm: overrides.confirm ?? null, seq: ++seq };
  const target = overrides.phase === "planned" || overrides.phase === "confirming" ? { frame: { x: 10, y: 10, w: 40, h: 20 }, window: { x: 0, y: 0, w: 400, h: 300 }, app: "Demo", title: "Demo" } : null;
  return buildFrame({ ...state, target }, { state: (overrides.callState ?? "off") as never, error: null, muted: overrides.muted ?? false, turns: [], level: 0, outputLevel: 0, engineId: "" }, (overrides.mode ?? "background") as never);
}

async function click(element: Element | null) {
  if (!element) throw new Error("element to click is missing");
  await act(async () => { element.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
}

beforeEach(() => {
  listen.mockClear();
  emit.mockClear();
  invoke.mockClear();
  // happy-dom lays nothing out; the controls are given a known box so the
  // reported pill can be asserted exactly.
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ left: 10, top: 20, right: 110, bottom: 70, width: 100, height: 50, x: 10, y: 20, toJSON: () => ({}) } as DOMRect);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await act(async () => { for (const { root, host } of mounted.splice(0)) { root.unmount(); host.remove(); } });
});

describe("Companion overlay", () => {
  test("subscribes to the state event and reports its controls' rectangle", async () => {
    const { host } = await mount();
    expect(listen).toHaveBeenCalledWith(COMPANION_STATE_EVENT, expect.any(Function));
    const reports = invoke.mock.calls.filter(call => call[0] === "companion_set_pill");
    expect(reports.length).toBeGreaterThan(0);
    const pill = reports.at(-1)?.[1] as { pill: { x: number; y: number; w: number; h: number } };
    expect(pill.pill).toEqual({ x: 10, y: 20, w: 100, h: 50 });
    expect(host.querySelector('[data-testid="ring"]')).toBeNull();
    expect(host.querySelector('[data-testid="modes"]')).toBeNull();
  });

  test("draws a ring and caption for a planned step and moves the pill with it", async () => {
    const { host, handler } = await mount();
    await push(handler, frame({ phase: "planned", caption: "准备点击" }));
    const ring = host.querySelector('[data-testid="ring"]') as HTMLElement;
    expect(ring).not.toBeNull();
    expect(ring.style.left).toBe("4px");
    expect(ring.style.top).toBe("4px");
    expect(ring.style.width).toBe("52px");
    expect(host.querySelector('[data-testid="caption"]')?.textContent).toBe("准备点击");
    const pill = invoke.mock.calls.filter(call => call[0] === "companion_set_pill").at(-1)?.[1] as { pill: { x: number } };
    expect(pill.pill.x).toBe(10);
  });

  test("shows the confirmation card only while confirming and emits the answer", async () => {
    const { host, handler } = await mount();
    await push(handler, frame({ phase: "confirming", confirm: { summary: "点击「删除」？" } }));
    expect(host.querySelector('[data-testid="confirm"]')?.textContent).toContain("点击「删除」？");
    await click(host.querySelector('[data-testid="confirm-yes"]'));
    expect(emit).toHaveBeenCalledWith(COMPANION_ACTION_EVENT, { type: "confirm", accept: true });
    await click(host.querySelector('[data-testid="confirm-no"]'));
    expect(emit).toHaveBeenLastCalledWith(COMPANION_ACTION_EVENT, { type: "confirm", accept: false });

    await push(handler, frame({ phase: "planned", confirm: null, caption: "准备点击" }));
    expect(host.querySelector('[data-testid="confirm"]')).toBeNull();
  });

  test("switches mode and stops on request", async () => {
    const { host, handler } = await mount();
    await push(handler, frame({ mode: "background" }));
    await click(host.querySelector('[data-testid="mode-guide"]'));
    expect(emit).toHaveBeenLastCalledWith(COMPANION_ACTION_EVENT, { type: "mode", mode: "guide" });
    await click(host.querySelector('[data-testid="stop"]'));
    expect(emit).toHaveBeenLastCalledWith(COMPANION_ACTION_EVENT, { type: "stop" });
  });

  test("tells the person Esc×2 works only while the kill switch tap is live", async () => {
    const { host, handler } = await mount();
    await push(handler, frame({}));
    expect(host.querySelector('[data-testid="esc-hint"]')).toBeNull();
    const armed = frame({});
    armed.escX2 = true;
    await push(handler, armed);
    expect(host.querySelector('[data-testid="esc-hint"]')?.textContent).toContain("Esc ×2");
  });

  test("holding the orb talks and releasing stops", async () => {
    const { host, handler } = await mount();
    await push(handler, frame({ callState: "listening", muted: true }));
    const orb = host.querySelector('[data-testid="orb"]') as HTMLElement;
    await act(async () => { orb.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 1 })); });
    expect(emit).toHaveBeenLastCalledWith(COMPANION_ACTION_EVENT, { type: "talk", pressed: true });
    await act(async () => { orb.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 1 })); });
    expect(emit).toHaveBeenLastCalledWith(COMPANION_ACTION_EVENT, { type: "talk", pressed: false });
  });

  test("ignores malformed frames and stale sequences", async () => {
    const { host, handler } = await mount();
    await push(handler, { state: { phase: "nope" }, call: { state: "off" }, mode: "background" });
    expect(host.querySelector('[data-testid="caption"]')).toBeNull();
    await push(handler, frame({ phase: "planned", caption: "准备点击" }));
    expect(host.querySelector('[data-testid="caption"]')?.textContent).toBe("准备点击");
    const stale = frame({ phase: "planned", caption: "旧的" });
    stale.state.seq = 0;
    await push(handler, stale);
    expect(host.querySelector('[data-testid="caption"]')?.textContent).toBe("准备点击");
    const same = frame({ phase: "planned", caption: "准备点击" });
    same.state.seq = stale.state.seq === 0 ? 2 : same.state.seq;
    await push(handler, same);
    expect(host.querySelector('[data-testid="caption"]')?.textContent).toBe("准备点击");
  });

  test("clears the pill on unmount so the window stops catching clicks", async () => {
    const { root, host } = await mount();
    await act(async () => { root.unmount(); });
    const last = invoke.mock.calls.filter(call => call[0] === "companion_set_pill").at(-1)?.[1] as { pill: unknown };
    expect(last.pill).toBeNull();
    mounted.splice(mounted.findIndex(entry => entry.root === root), 1);
    host.remove();
  });
});
