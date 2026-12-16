// @vitest-environment happy-dom
/**
 * Pi 还没起来时选的模型（`deferModel`）：连接拿到 `get_state` 之后、放行之前先 `set_model`，
 * Pi 确认了才写默认模型。第一条消息用的就是用户选的那个。
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { RpcSessionState } from "./protocol";
import { useWorkspace } from "./store";
import { current, deferModel, deferThinkingLevel, pendingModel, pendingThinkingLevel } from "./rpc-core";
import { startConnection } from "./rpc-connection";
import { forgetCatalog, recallCatalog } from "./model-catalog";

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("./native", () => ({ invoke }));
vi.mock("@tauri-apps/api/core", async (original) => ({
  ...await original<typeof import("@tauri-apps/api/core")>(), Channel: class {},
}));

const id = "worker-deferred";
const cwd = "/fixture";
const defaultModel = { provider: "fixture", id: "pi-default", name: "Pi Default", reasoning: false, contextWindow: 1, maxTokens: 1 };
const chosen = { provider: "fixture", id: "glm-5.4", name: "GLM 5.4", reasoning: true, contextWindow: 1, maxTokens: 1 };
/** Pi 此刻真正在用的模型：`set_model` 成功才会变。 */
let piModel = defaultModel;
let piThinkingLevel: NonNullable<RpcSessionState["thinkingLevel"]> = "off";
/** Pi 收到的命令，按顺序。 */
const sent: { type: string; modelId?: string; level?: string }[] = [];
let refuseSetModel = false;
let piSessionFile: string | undefined;

beforeEach(() => {
  sent.length = 0;
  refuseSetModel = false;
  piModel = defaultModel;
  piThinkingLevel = "off";
  piSessionFile = undefined;
  useWorkspace.setState({ connectionId: id, runtimeTarget: "desktop", connection: "offline", state: null, error: null });
});

afterEach(() => {
  useWorkspace.setState({ connectionId: "", runtimeTarget: "unknown", connection: "offline", state: null, error: null });
});

function piState(): RpcSessionState {
  return {
    model: piModel, thinkingLevel: piThinkingLevel, isStreaming: false, isCompacting: false, steeringMode: "one-at-a-time", followUpMode: "one-at-a-time",
    sessionId: "session-1", ...(piSessionFile ? { sessionFile: piSessionFile } : {}), autoCompactionEnabled: false, messageCount: 0, pendingMessageCount: 0,
  };
}

/**
 * 真实链路里 `pi_send` 只写 stdin，回包是 reader 线程从 stdout 读出来经 Channel 送回的。
 * 这里让 `pi_send` 按 Pi 的真实状态立刻回一包。
 */
function bridge(configuredModel?: { provider: string; id: string }, options?: { honorDirectSession?: boolean; warmModels?: Array<typeof defaultModel> }) {
  let channel: { onmessage(event: unknown): void };
  invoke.mockImplementation(async (name, args) => {
    if (name === "pi_connect") {
      channel = args.onEvent;
      if (options?.honorDirectSession && typeof args.sessionPath === "string") piSessionFile = args.sessionPath;
      return { pid: 1, defaultModel: configuredModel, ...(options?.warmModels ? { warmStandby: true, models: options.warmModels } : {}) };
    }
    if (name === "set_default_model") return { provider: args.provider, id: args.modelId };
    if (name === "pi_disconnect") return;
    if (name !== "pi_send") throw new Error(`unexpected request ${name}`);
    const command = args.command;
    sent.push(command);
    const refused = command.type === "set_model" && refuseSetModel;
    if (command.type === "set_model" && !refused) piModel = { ...chosen, id: command.modelId };
    if (command.type === "set_thinking_level") piThinkingLevel = command.level;
    const data = command.type === "get_state" ? piState() : command.type === "get_messages" ? { messages: [] } : {};
    channel.onmessage({ kind: "rpc", payload: { type: "response", id: command.id, command: command.type, success: !refused, data, error: refused ? "unknown model" : undefined } });
  });
}

const commands = () => sent.filter((command) => command.type !== "prompt").map((command) => command.type);

it("applies a model chosen before Pi was up, then goes online with it without showing a skeleton", async () => {
  bridge();
  deferModel(cwd, { provider: chosen.provider, id: chosen.id });
  expect(pendingModel(cwd)).toEqual({ provider: "fixture", id: "glm-5.4" });
  const connecting = startConnection(cwd, id);
  // 全新空会话连接期间绝不上骨架屏。
  expect(current(id).transcript.loading).toBe(false);
  await connecting;
  // get_state（连接）→ set_model → get_state（确认），空新会话跳过多余的 get_state 和 get_messages。
  expect(commands()).toEqual(["get_state", "set_model", "get_state"]);
  expect(sent[1]).toMatchObject({ type: "set_model", provider: "fixture", modelId: "glm-5.4" });
  expect(current(id).connection).toBe("online");
  expect(current(id).state?.model?.id).toBe("glm-5.4");
  expect(pendingModel(cwd)).toBeUndefined();
  expect(invoke).toHaveBeenCalledWith("set_default_model", { provider: "fixture", modelId: "glm-5.4" });
});

it("uses the configured model when Pi starts a new session with a fallback", async () => {
  bridge({ provider: chosen.provider, id: chosen.id });
  await startConnection(cwd, id);
  expect(sent[1]).toMatchObject({ type: "set_model", provider: chosen.provider, modelId: chosen.id });
  expect(current(id).state?.model?.id).toBe(chosen.id);
  expect(current(id).connection).toBe("online");
});

it("leaves the model alone when opening a historical session", async () => {
  bridge({ provider: chosen.provider, id: chosen.id });
  await startConnection(cwd, id, { sessionPath: "/fixture/history.jsonl" });
  expect(commands()).toContain("switch_session");
  expect(commands()).not.toContain("set_model");
});

it("skips switch_session and redundant get_state when pi_connect boots directly into sessionPath", async () => {
  bridge({ provider: chosen.provider, id: chosen.id }, { honorDirectSession: true });
  await startConnection(cwd, id, { sessionPath: "/fixture/history.jsonl" });
  expect(invoke).toHaveBeenCalledWith("pi_connect", expect.objectContaining({ cwd, connectionId: id, sessionPath: "/fixture/history.jsonl" }));
  expect(commands()).toEqual(["get_state", "get_messages"]);
  expect(current(id).state?.sessionFile).toBe("/fixture/history.jsonl");
  expect(current(id).connection).toBe("online");
});

it("does not push anything when Pi already came up with the chosen model", async () => {
  piModel = chosen;
  bridge();
  deferModel(cwd, { provider: chosen.provider, id: chosen.id });
  await startConnection(cwd, id);
  expect(commands()).not.toContain("set_model");
  expect(current(id).state?.model?.id).toBe("glm-5.4");
  expect(pendingModel(cwd)).toBeUndefined();
  expect(invoke).toHaveBeenCalledWith("set_default_model", { provider: "fixture", modelId: "glm-5.4" });
});

it("rolls back and reports when Pi refuses the choice, but still comes online", async () => {
  refuseSetModel = true;
  bridge();
  deferModel(cwd, { provider: chosen.provider, id: chosen.id });
  await startConnection(cwd, id);
  expect(current(id).connection).toBe("online");
  expect(current(id).state?.model?.id).toBe("pi-default");
  expect(pendingModel(cwd)).toBeUndefined();
  expect(useWorkspace.getState().error).toContain("unknown model");
  expect(invoke).not.toHaveBeenCalledWith("set_default_model", expect.anything());
});

it("applies a deferred thinking level after deferred model switch before going online", async () => {
  bridge();
  deferModel(id, { provider: chosen.provider, id: chosen.id });
  deferThinkingLevel(id, "max");
  expect(pendingThinkingLevel(id)).toBe("max");
  await startConnection(cwd, id);
  const setModelAt = sent.findIndex((item) => item.type === "set_model");
  const setLevelAt = sent.findIndex((item) => item.type === "set_thinking_level");
  expect(setModelAt).toBeGreaterThan(-1);
  expect(setLevelAt).toBeGreaterThan(setModelAt);
  expect(sent[setLevelAt]).toMatchObject({ type: "set_thinking_level", level: "max" });
  expect(current(id).state?.thinkingLevel).toBe("max");
  expect(pendingThinkingLevel(id)).toBeUndefined();
});

it("seeds the local model catalog immediately when pi_connect claims a warm standby with models", async () => {
  localStorage.clear();
  forgetCatalog();
  bridge(undefined, { warmModels: [defaultModel, chosen] });
  await startConnection(cwd, id);
  expect(recallCatalog()?.map((item) => item.id)).toEqual(["pi-default", "glm-5.4"]);
  localStorage.clear();
  forgetCatalog();
});
