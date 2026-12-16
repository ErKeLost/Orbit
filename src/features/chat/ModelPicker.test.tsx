import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { RpcSessionState } from "../../lib/protocol";
import { useWorkspace } from "../../lib/store";
import { forgetRecalledModel } from "../../lib/last-model";
import { forgetCatalog } from "../../lib/model-catalog";
import { forgetThinkingLevels } from "../../lib/thinking-levels";
import { ModelPicker } from "./ModelPicker";

const rpc = vi.hoisted(() => ({
  request: vi.fn(),
  refresh: vi.fn(),
  connect: vi.fn(),
  openWorkspaceConnection: vi.fn(),
  primeConnectionSnapshot: vi.fn(),
  expectModel: vi.fn(),
  settleModel: vi.fn(),
  report: vi.fn(),
  persistDefaultModel: vi.fn(),
  deferModel: vi.fn(),
  pendingModel: vi.fn(),
  deferThinkingLevel: vi.fn(),
  pendingThinkingLevel: vi.fn(),
  clearDeferredThinkingLevel: vi.fn(),
}));
vi.mock("../../lib/rpc", () => rpc);
vi.mock("../../components/ModelMeta", () => ({ ModelLogo: () => null }));

const model = {
  id: "test-model", name: "Test Model", provider: "fixture", api: "openai-responses", baseUrl: "https://fixture.test/v1",
  contextWindow: 128000, maxTokens: 8192, reasoning: true, input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
} satisfies NonNullable<RpcSessionState["model"]>;
const otherModel = { ...model, id: "other-model", name: "Other Model" };
let host: HTMLDivElement;
let root: Root;
let client: QueryClient;
let session: RpcSessionState;
let levels: NonNullable<RpcSessionState["thinkingLevel"]>[];
type Command = { type: string; level?: RpcSessionState["thinkingLevel"]; modelId?: string };

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.resetAllMocks();
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  session = {
    model, sessionId: "session-1", thinkingLevel: "off", isStreaming: false, isCompacting: false,
    steeringMode: "one-at-a-time", followUpMode: "one-at-a-time", autoCompactionEnabled: false,
    messageCount: 0, pendingMessageCount: 0,
  };
  levels = ["off"];
  useWorkspace.setState({ state: session, connection: "online", connectionId: "connection-1", cwd: "/fixture", runtimeTarget: "desktop" });
  rpc.connect.mockResolvedValue(undefined);
  rpc.openWorkspaceConnection.mockResolvedValue("connection-1");
  rpc.refresh.mockImplementation(async () => {
    useWorkspace.setState({ state: session });
    return session;
  });
  rpc.request.mockImplementation(async (command: Command) => {
    switch (command.type) {
      case "get_available_models": return { models: [model, otherModel] };
      case "set_model":
        expect(command.modelId).toBe(otherModel.id);
        session = { ...session, model: otherModel };
        return;
      case "get_available_thinking_levels": return { levels };
      case "get_state": return session;
      case "set_thinking_level":
        session = { ...session, thinkingLevel: command.level };
        return;
      default: throw new Error(`Unexpected RPC ${command.type}`);
    }
  });
});

afterEach(async () => {
  await act(async () => root.unmount());
  client.clear();
  host.remove();
  useWorkspace.setState({ state: null, connection: "offline", connectionId: "", runtimeTarget: "unknown", transcript: useWorkspace.getInitialState().transcript });
  vi.unstubAllGlobals();
  localStorage.clear();
  forgetCatalog();
  forgetRecalledModel();
  forgetThinkingLevels();
});

test("shows the remembered model while Pi is still starting, then the live one", async () => {
  localStorage.setItem("pi-gui.lastModel.v1", JSON.stringify({ provider: "fixture", id: "glm-5.4", name: "GLM 5.4", reasoning: true, thinkingLevel: "high" }));
  useWorkspace.setState({ state: null, connection: "connecting" });
  await act(async () => root.render(<QueryClientProvider client={client}><ModelPicker /></QueryClientProvider>));
  const control = host.querySelector<HTMLButtonElement>('[data-model-control]')!;
  expect(control.disabled).toBe(false);
  expect(control.textContent).toContain("glm-5.4");
  expect(control.textContent).toContain("High");
  expect(control.title).toBe("fixture · glm-5.4");
  expect(rpc.request).not.toHaveBeenCalled();

  await act(async () => useWorkspace.setState({ state: session, connection: "online" }));
  expect(control.disabled).toBe(false);
  await waitForPicker(() => expect(control.textContent).toContain("test-model"));
  expect(control.textContent).not.toContain("glm-5.4");
  expect(control.title).toBe("fixture · test-model");
});

test("does not pass the remembered model off as live when Pi reports none", async () => {
  localStorage.setItem("pi-gui.lastModel.v1", JSON.stringify({ provider: "fixture", id: "glm-5.4", name: "GLM 5.4", reasoning: true, thinkingLevel: "high" }));
  const { model: _omitted, ...withoutModel } = session;
  useWorkspace.setState({ state: withoutModel as RpcSessionState, connection: "online" });
  await act(async () => root.render(<QueryClientProvider client={client}><ModelPicker /></QueryClientProvider>));
  const control = host.querySelector<HTMLButtonElement>('[data-model-control]')!;
  await waitForPicker(() => expect(control.textContent).toBe("选择模型"));
});

test("while Pi is still starting, opens the cached catalog and defers the choice", async () => {
  localStorage.setItem("pi-gui.modelCatalog.v1", JSON.stringify([model, otherModel, { ...model, provider: "elsewhere", id: "far-away" }]));
  localStorage.setItem("pi-gui.lastModel.v1", JSON.stringify({ provider: "fixture", id: "glm-5.4", name: "GLM 5.4", reasoning: true, thinkingLevel: "high" }));
  useWorkspace.setState({ state: null, connection: "connecting" });
  await openPicker();
  const rows = document.querySelectorAll<HTMLButtonElement>(".composer-model-row");
  // 分组跟着 chip 上画的模型：没有 state 时也要只列同一个 provider 的。
  expect(rows).toHaveLength(2);
  expect([...rows].every((row) => !row.disabled)).toBe(true);
  expect(document.body.textContent).not.toContain("启动 Pi");
  expect(document.body.textContent).not.toContain("Pi 尚未启动");

  await act(async () => rows[1].click());
  expect(rpc.deferModel).toHaveBeenCalledWith("connection-1", { provider: "fixture", id: "other-model" });
  expect(rpc.request).not.toHaveBeenCalledWith(expect.objectContaining({ type: "set_model" }), expect.anything(), expect.anything());
  expect(rpc.persistDefaultModel).not.toHaveBeenCalled();
  // 没有在线就没有往 Pi 发目录请求：目录来自缓存。
  expect(rpc.request).not.toHaveBeenCalledWith(expect.objectContaining({ type: "get_available_models" }), expect.anything(), expect.anything());
});

test("a choice made before Pi is up shows on the chip at once", async () => {
  localStorage.setItem("pi-gui.modelCatalog.v1", JSON.stringify([model, otherModel]));
  localStorage.setItem("pi-gui.lastModel.v1", JSON.stringify({ provider: "fixture", id: "glm-5.4", name: "GLM 5.4", reasoning: true, thinkingLevel: "high" }));
  rpc.pendingModel.mockReturnValue({ provider: "fixture", id: "other-model" });
  useWorkspace.setState({ state: null, connection: "connecting" });
  await act(async () => root.render(<QueryClientProvider client={client}><ModelPicker /></QueryClientProvider>));
  const control = host.querySelector<HTMLButtonElement>('[data-model-control]')!;
  // 刚选的优先于记住的；名字从缓存目录里查，档位沿用会话的。
  expect(control.textContent).toContain("other-model");
  expect(control.textContent).toContain("High");
  expect(control.title).toBe("fixture · other-model");
});

function slider() {
  return document.querySelector<HTMLInputElement>('input[type="range"][aria-label="Effort"]');
}

async function openPicker() {
  await act(async () => root.render(<QueryClientProvider client={client}><ModelPicker /></QueryClientProvider>));
  await act(async () => host.querySelector<HTMLButtonElement>("[data-model-control]")!.click());
}

async function waitForPicker(assert: () => void) {
  await vi.waitFor(async () => {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
    assert();
  });
}

async function waitForSlider(value: string) {
  await waitForPicker(() => {
    expect(slider()?.disabled).toBe(false);
    expect(slider()?.getAttribute("aria-valuetext")).toBe(value);
  });
}

test.each(["submitted", "running", "compacting"] as const)("keeps the model menu searchable but read-only while %s", async (phase) => {
  const idle = useWorkspace.getState().transcript;
  useWorkspace.setState({ transcript: { ...idle, [phase]: true } });
  levels = ["off", "high"];
  await openPicker();
  await waitForPicker(() => {
    expect(document.querySelectorAll(".composer-model-row")).toHaveLength(2);
    expect(slider()?.disabled).toBe(true);
  });
  expect(document.body.textContent).not.toContain("暂不可切换模型");

  const search = document.querySelector<HTMLInputElement>('input[placeholder="搜索模型"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "other");
    search.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const rows = document.querySelectorAll<HTMLButtonElement>(".composer-model-row");
  expect(rows).toHaveLength(1);
  const row = rows[0];
  expect(row.disabled).toBe(true);
  await act(async () => row.click());
  expect(rpc.request).not.toHaveBeenCalledWith(expect.objectContaining({ type: "set_model" }), 30000, "connection-1");

  await act(async () => useWorkspace.setState({ transcript: idle }));
  expect(row.disabled).toBe(false);
  await act(async () => row.click());
  expect(rpc.request).toHaveBeenCalledWith({ type: "set_model", provider: otherModel.provider, modelId: otherModel.id }, 30000, "connection-1");
});

test("locks the effort slider when a turn starts with the menu open", async () => {
  levels = ["off", "low", "high"];
  await openPicker();
  await waitForSlider("Off");
  await act(async () => useWorkspace.setState(({ transcript }) => ({ transcript: { ...transcript, running: true } })));
  expect(slider()?.disabled).toBe(true);
  await act(async () => slider()!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })));
  expect(rpc.request).not.toHaveBeenCalledWith(expect.objectContaining({ type: "set_thinking_level" }), 30000, "connection-1");
});

test("uses every level reported by Pi and applies the selected stop", async () => {
  levels = ["low", "medium", "high", "xhigh", "max"];
  session = { ...session, thinkingLevel: "high" };
  useWorkspace.setState({ state: session });
  await openPicker();
  await waitForSlider("High");
  expect(slider()?.max).toBe("4");
  expect(document.querySelector(".composer-model-menu")?.parentElement?.querySelector(".popover-backdrop")).toBeNull();
  expect(document.querySelector(".composer-effort-footer button")).toBeNull();

  const track = document.querySelector<HTMLElement>(".effort-slider-track")!;
  vi.spyOn(track, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 240, 24));
  const range = slider()!;
  const steps = [
    { key: "Home", level: "low", label: "Low" },
    { key: "ArrowRight", level: "medium", label: "Medium" },
    { key: "ArrowRight", level: "high", label: "High" },
    { key: "ArrowRight", level: "xhigh", label: "XHigh" },
  ];
  for (const { key, level, label } of steps) {
    await act(async () => range.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })));
    await waitForSlider(label);
    expect(rpc.request).toHaveBeenLastCalledWith({ type: "set_thinking_level", level }, 30000, "connection-1");
  }
  await act(async () => {
    range.dispatchEvent(new PointerEvent("pointerdown", { pointerId: 1, clientX: 16, bubbles: true }));
    range.dispatchEvent(new PointerEvent("pointermove", { pointerId: 1, clientX: 224, bubbles: true }));
    range.dispatchEvent(new PointerEvent("pointerup", { pointerId: 1, clientX: 224, bubbles: true }));
  });
  await waitForSlider("Max");
  expect(rpc.request).toHaveBeenCalledWith({ type: "set_thinking_level", level: "max" }, 30000, "connection-1");
  expect(document.querySelector(".effort-slider[data-galaxy]")).not.toBeNull();
});

test.each([["high", "High"], ["off", "Off"]] as const)("renders the styled effort control when only %s is configured", async (level, label) => {
  levels = [level];
  session = { ...session, thinkingLevel: level };
  useWorkspace.setState({ state: session });
  await openPicker();
  await waitForPicker(() => {
    expect(document.querySelector(".effort-slider[data-fixed] .effort-slider-brain")).not.toBeNull();
    expect(slider()?.disabled).toBe(true);
    expect(slider()?.getAttribute("aria-valuetext")).toBe(label);
  });
  await act(async () => slider()!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })));
  expect(rpc.request).not.toHaveBeenCalledWith(expect.objectContaining({ type: "set_thinking_level" }), 30000, "connection-1");
});

test("uses Pi's reported levels for keyboard navigation", async () => {
  levels = ["off", "minimal", "xhigh"];
  await openPicker();
  await waitForSlider("Off");
  await act(async () => slider()!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })));
  await waitForSlider("Minimal");
  await act(async () => slider()!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })));
  await waitForSlider("XHigh");
});

test("shows and adjusts Effort immediately while offline on a lazy new tab", async () => {
  const deepseek = {
    ...model,
    provider: "deepseek",
    id: "deepseek-flash",
    name: "DeepSeek Flash",
    reasoning: true,
    thinkingLevelMap: { off: null, minimal: null, low: "low", medium: null, high: "high", max: "max" },
  };
  localStorage.setItem("pi-gui.modelCatalog.v1", JSON.stringify([deepseek]));
  localStorage.setItem("pi-gui.lastModel.v1", JSON.stringify({ provider: "deepseek", id: "deepseek-flash", name: "DeepSeek Flash", reasoning: true, thinkingLevel: "max" }));
  useWorkspace.setState({ state: null, connection: "offline", runtimeTarget: "desktop" });

  await openPicker();
  expect(slider()).not.toBeNull();
  expect(slider()?.disabled).toBe(false);
  expect(slider()?.max).toBe("2");
  expect(slider()?.getAttribute("aria-valuetext")).toBe("Max");
  expect(rpc.request).not.toHaveBeenCalled();

  await act(async () => slider()!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true })));
  expect(rpc.deferThinkingLevel).toHaveBeenCalledWith("connection-1", "high");
  expect(rpc.request).not.toHaveBeenCalled();
});

test("derives Effort immediately during a model switch without racing set_model", async () => {
  const proModel = {
    ...otherModel,
    id: "deepseek-v4-pro",
    name: "DeepSeek V4 Pro",
    reasoning: true,
    thinkingLevelMap: { off: null, minimal: null, low: null, medium: null, high: "high", max: "max" },
  };
  let releaseSetModel: (() => void) | null = null;
  levels = ["low", "high", "max"];
  session = { ...session, thinkingLevel: "max" };
  useWorkspace.setState({ state: session });
  rpc.request.mockImplementation(async (command: Command) => {
    switch (command.type) {
      case "get_available_models": return { models: [model, proModel] };
      case "get_available_thinking_levels": return { levels };
      case "set_model":
        await new Promise<void>((resolve) => { releaseSetModel = resolve; });
        session = { ...session, model: proModel, thinkingLevel: "max" };
        return;
      case "get_state": return session;
      default: throw new Error(`Unexpected RPC ${command.type}`);
    }
  });
  await openPicker();
  await waitForSlider("Max");
  const initialCalls = rpc.request.mock.calls.filter(([cmd]) => cmd.type === "get_available_thinking_levels").length;

  const rows = document.querySelectorAll<HTMLButtonElement>(".composer-model-row");
  await act(async () => rows[1].click());
  // Reopen while set_model is still in flight: Effort renders immediately for the new model without racing Pi.
  await act(async () => host.querySelector<HTMLButtonElement>("[data-model-control]")!.click());
  expect(slider()?.max).toBe("1");
  expect(slider()?.getAttribute("aria-valuetext")).toBe("Max");
  const midSwitchCalls = rpc.request.mock.calls.filter(([cmd]) => cmd.type === "get_available_thinking_levels").length;
  expect(midSwitchCalls).toBe(initialCalls);

  await act(async () => { releaseSetModel?.(); });
});

test("opening the picker while disconnected silently reconnects without showing internal jargon", async () => {
  useWorkspace.setState({
    state: null,
    connection: "offline",
    error: null,
    cwd: "/fixture",
    connectionId: "/fixture#tab-1",
    runtimeTarget: "desktop",
  });
  await openPicker();
  expect(rpc.openWorkspaceConnection).toHaveBeenCalledWith("/fixture", "/fixture#tab-1", { keepTranscript: true });
  expect(document.body.textContent).toContain("加载中…");
  expect(document.body.textContent).not.toContain("Pi");
  expect(document.body.textContent).not.toContain("目录");
});

test("shows a clean retry state when offline with a connection error", async () => {
  useWorkspace.setState({
    state: null,
    connection: "offline",
    error: "Pi 进程已退出（1）",
    cwd: "/fixture",
    connectionId: "/fixture#tab-2",
    runtimeTarget: "desktop",
  });
  await openPicker();
  expect(document.body.textContent).toContain("加载失败");
  expect(document.body.textContent).toContain("重试");
  expect(document.body.textContent).not.toContain("Pi");
});

test("re-renders an open connecting picker as soon as warm standby populates the catalog cache", async () => {
  const { rememberCatalog } = await import("../../lib/model-catalog");
  useWorkspace.setState({
    state: null,
    connection: "connecting",
    error: null,
    cwd: "/fixture",
    connectionId: "/fixture#tab-3",
    runtimeTarget: "desktop",
  });
  await openPicker();
  expect(document.body.textContent).toContain("加载中…");
  expect(document.body.textContent).not.toContain("Pi");

  await act(async () => {
    rememberCatalog([model, otherModel]);
  });
  expect(document.querySelectorAll(".composer-model-row")).toHaveLength(2);
});
