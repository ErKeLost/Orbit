import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { Model } from "../../lib/protocol";
import { forgetCatalog } from "../../lib/model-catalog";
import { useWorkspace } from "../../lib/store";

const mocks = vi.hoisted(() => ({
  listProviderProfiles: vi.fn(),
  listProviderModels: vi.fn(),
  probeProviderModels: vi.fn(),
  syncProviderModels: vi.fn(),
  saveProvider: vi.fn(),
  deleteProvider: vi.fn(),
  imageConfig: vi.fn(),
  saveImageConfig: vi.fn(),
  request: vi.fn(),
  refresh: vi.fn(),
  connect: vi.fn(),
  disconnect: vi.fn(),
  expectModel: vi.fn(),
  settleModel: vi.fn(),
  persistDefaultModel: vi.fn(),
  report: vi.fn(),
  toastSuccess: vi.fn(),
  toastWarning: vi.fn(),
  toastInfo: vi.fn(),
  invalidateQueries: vi.fn(async () => undefined),
}));

vi.mock("../../lib/rpc", () => ({
  ...mocks,
  queryClient: { invalidateQueries: mocks.invalidateQueries },
}));
vi.mock("../../shared/ui/toast", () => ({
  toast: {
    success: mocks.toastSuccess,
    warning: mocks.toastWarning,
    info: mocks.toastInfo,
  },
}));
vi.mock("./PiRuntimeConfiguration", () => ({ PiRuntimeConfiguration: () => null }));
vi.mock("./SubscriptionAccounts", () => ({ SubscriptionAccounts: () => null }));
vi.mock("./MagpieGateway", () => ({ MagpieGateway: () => null }));
vi.mock("../../components/ProviderLogo", () => ({ ProviderMark: ({ id }: { id: string }) => <span data-provider-mark={id} /> }));
vi.mock("../../components/ModelMeta", () => ({
  ModelLogo: () => null,
  ModelModalities: () => null,
}));

import { ProviderSettings } from "../../components/ProviderSettings";

const runtimeModels: Model[] = [
  {
    id: "gemini-4-neon",
    name: "Gemini 4 Neon",
    api: "google-generative-ai",
    provider: "opencode",
    baseUrl: "https://opencode.ai/v1",
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 1_000_000,
    maxTokens: 65_536,
  } as Model,
  {
    id: "claude-sonnet-5-5",
    name: "Claude Sonnet 5.5",
    api: "anthropic-messages",
    provider: "opencode",
    baseUrl: "https://opencode.ai/v1",
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200_000,
    maxTokens: 16_384,
  } as Model,
];

let host: HTMLDivElement;
let root: Root;
let sharedQueryClient: QueryClient;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.clearAllMocks();
  forgetCatalog();
  sharedQueryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  useWorkspace.setState({
    cwd: "D:/adny/orbit",
    connection: "online",
    state: {
      model: runtimeModels[0],
      thinkingLevel: "high",
      isStreaming: false,
      isCompacting: false,
      steeringMode: "one-at-a-time",
      followUpMode: "one-at-a-time",
      sessionId: "sess-1",
      autoCompactionEnabled: true,
      messageCount: 0,
      pendingMessageCount: 0,
    } as never,
    transcript: { ...useWorkspace.getState().transcript, running: false },
  });
  mocks.listProviderProfiles.mockResolvedValue([
    {
      id: "deepseek",
      name: "deepseek",
      baseUrl: "https://api.deepseek.com/v1",
      isDefault: false,
      defaultModel: "deepseek-flash",
      models: [{ id: "deepseek-flash", name: "DeepSeek Flash" }],
      hasApiKey: true,
      native: false,
      dynamic: false,
      modelCount: 1,
    },
    {
      id: "opencode",
      isDefault: true,
      defaultModel: "claude-sonnet-5-5",
      models: [],
      hasApiKey: false,
      native: false,
      dynamic: true,
      modelCount: 0,
    },
  ]);
  mocks.imageConfig.mockResolvedValue({ configured: false, hasApiKey: false, defaultProviderId: "volcengine" });
  mocks.request.mockImplementation(async (payload: { type: string }) => {
    if (payload.type === "get_available_models") return { models: runtimeModels };
    if (payload.type === "set_model") return {};
    return {};
  });
  mocks.refresh.mockResolvedValue({ model: runtimeModels[1] });
  mocks.persistDefaultModel.mockResolvedValue({ provider: "opencode", id: "claude-sonnet-5-5" });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  sharedQueryClient.clear();
  host.remove();
  vi.unstubAllGlobals();
});

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30));
  });
}

async function mount() {
  await act(async () => {
    root.render(
      <QueryClientProvider client={sharedQueryClient}>
        <ProviderSettings />
      </QueryClientProvider>,
    );
  });
  await flush();
}

test("shows dynamic Pi runtime providers alongside saved ones and keeps them read-only", async () => {
  await mount();

  const text = host.textContent ?? "";
  expect(text).toContain("Pi 运行时");
  expect(text).toContain("opencode");
  expect(text).toContain("Gemini 4 Neon");
  expect(text).toContain("Claude Sonnet 5.5");
  expect(text).toContain("Pi 扩展 / 运行时（只读）");

  const buttons = Array.from(host.querySelectorAll("button")).map((b) => b.textContent?.trim());
  expect(buttons).not.toContain("编辑配置");
  expect(buttons).not.toContain("从 Pi 补齐");
  expect(host.querySelector(".provider-delete-button")).toBeNull();
  expect(buttons).toContain("应用配置");
  expect(buttons).toContain("刷新模型");
});

test("activating and refreshing a dynamic provider uses Pi runtime instead of static sync/probe", async () => {
  await mount();

  const refreshBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent?.includes("刷新模型"));
  expect(refreshBtn).toBeTruthy();
  await act(async () => refreshBtn!.click());
  await flush();
  expect(mocks.listProviderModels).not.toHaveBeenCalled();

  const applyBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent?.includes("应用配置"));
  expect(applyBtn).toBeTruthy();
  await act(async () => applyBtn!.click());
  await flush();

  expect(mocks.syncProviderModels).not.toHaveBeenCalled();
  expect(mocks.saveProvider).not.toHaveBeenCalled();
  expect(mocks.request).toHaveBeenCalledWith(
    { type: "set_model", provider: "opencode", modelId: "claude-sonnet-5-5" },
    30_000,
    "D:/adny/orbit",
  );
  expect(mocks.persistDefaultModel).toHaveBeenCalledWith("opencode", "claude-sonnet-5-5");
});
