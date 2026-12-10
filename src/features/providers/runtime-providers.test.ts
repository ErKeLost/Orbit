import { describe, expect, it } from "vitest";
import type { Model } from "../../lib/protocol";
import type { ProviderProfile } from "../../lib/rpc";
import { mergeRuntimeProviders, runtimeModelToProviderModel } from "./runtime-providers";

function makeModel(overrides: Partial<Model> & Pick<Model, "id" | "provider">): Model {
  return {
    id: overrides.id,
    name: overrides.name ?? overrides.id,
    api: overrides.api ?? "anthropic-messages",
    provider: overrides.provider,
    baseUrl: overrides.baseUrl ?? "https://api.opencode.ai/v1",
    reasoning: overrides.reasoning ?? true,
    input: overrides.input ?? ["text", "image"],
    cost: overrides.cost ?? { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
    contextWindow: overrides.contextWindow ?? 200_000,
    maxTokens: overrides.maxTokens ?? 16_384,
    ...(overrides.thinkingLevelMap ? { thinkingLevelMap: overrides.thinkingLevelMap } : {}),
  } as Model;
}

describe("runtimeModelToProviderModel", () => {
  it("maps Pi runtime model metadata into ProviderModel display fields", () => {
    const converted = runtimeModelToProviderModel(
      makeModel({
        id: "gemini-4-neon",
        name: "Gemini 4 Neon",
        provider: "opencode",
        contextWindow: 1_000_000,
        maxTokens: 65_536,
        thinkingLevelMap: { high: "high", low: "low", medium: null, max: "max" },
      }),
    );

    expect(converted.id).toBe("gemini-4-neon");
    expect(converted.name).toBe("Gemini 4 Neon");
    expect(converted.context_window).toBe(1_000_000);
    expect(converted.max_output_tokens).toBe(65_536);
    expect(converted.input_modalities).toEqual(["text", "image"]);
    expect(converted.output_modalities).toEqual(["text"]);
    expect(converted.reasoning).toBe(true);
    expect(converted.effort_levels).toEqual(["low", "high", "max"]);
    expect(converted.pricing).toEqual({ input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 });
    expect(converted.raw?.id).toBe("gemini-4-neon");
  });

  it("reports empty effort_levels when reasoning is false", () => {
    const converted = runtimeModelToProviderModel(
      makeModel({ id: "fast-1", provider: "opencode", reasoning: false }),
    );
    expect(converted.effort_levels).toEqual([]);
  });
});

describe("mergeRuntimeProviders", () => {
  it("hydrates a dynamic default profile from Pi runtime models and appends extra dynamic providers", () => {
    const profiles: ProviderProfile[] = [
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
    ];
    const runtimeModels: Model[] = [
      makeModel({ id: "claude-sonnet-5-5", provider: "opencode", baseUrl: "https://opencode.ai/anthropic" }),
      makeModel({ id: "gemini-4-neon", provider: "opencode", baseUrl: "https://opencode.ai/google", api: "google-generative-ai" }),
      makeModel({ id: "go-1", provider: "opencode-go", baseUrl: "https://opencode.ai/go", api: "openai-completions" }),
    ];

    const merged = mergeRuntimeProviders(profiles, runtimeModels, { provider: "opencode", id: "gemini-4-neon" });

    // Static profile stays untouched even when omitted by extension policy in runtimeModels.
    const deepseek = merged.find((item) => item.id === "deepseek")!;
    expect(deepseek.dynamic).toBe(false);
    expect(deepseek.models).toHaveLength(1);

    // Dynamic default placeholder gets populated; multi-endpoint models do not fabricate a single baseUrl.
    const opencode = merged.find((item) => item.id === "opencode")!;
    expect(opencode.dynamic).toBe(true);
    expect(opencode.isDefault).toBe(true);
    expect(opencode.defaultModel).toBe("claude-sonnet-5-5");
    expect(opencode.baseUrl).toBeUndefined();
    expect(opencode.models?.map((m) => m.id)).toEqual(["claude-sonnet-5-5", "gemini-4-neon"]);
    expect(opencode.modelCount).toBe(2);

    // Extra dynamic provider present only in Pi runtime is appended with its unique baseUrl.
    const opencodeGo = merged.find((item) => item.id === "opencode-go")!;
    expect(opencodeGo.dynamic).toBe(true);
    expect(opencodeGo.baseUrl).toBe("https://opencode.ai/go");
    expect(opencodeGo.api).toBe("openai-completions");
    expect(opencodeGo.modelCount).toBe(1);
  });
});
