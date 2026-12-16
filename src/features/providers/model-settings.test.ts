import { expect, test } from "vitest";
import { EMPTY_MODEL_SETTINGS_FIELDS, applyModelOverrides, mergeConfiguredModels, parseModelSettings } from "./model-settings";

test("accepts arbitrary safe token limits and clears overrides with empty fields", () => {
  expect(parseModelSettings({ ...EMPTY_MODEL_SETTINGS_FIELDS, name: " Local ", contextWindow: "1048576", maxTokens: "65536" })).toMatchObject({ name: "Local", contextWindow: 1048576, maxTokens: 65536 });
  expect(parseModelSettings(EMPTY_MODEL_SETTINGS_FIELDS)).toEqual({
    name: null, contextWindow: null, maxTokens: null, reasoning: null, input: null, outputModalities: null,
    thinkingLevelMap: null, cost: null, supported_endpoint_types: null, supported_parameters: null,
  });
  for (const contextWindow of ["0", "-1", "1.5", "NaN", "9007199254740992"]) expect(() => parseModelSettings({ ...EMPTY_MODEL_SETTINGS_FIELDS, contextWindow })).toThrow();
  expect(() => parseModelSettings({ ...EMPTY_MODEL_SETTINGS_FIELDS, contextWindow: "100", maxTokens: "101" })).toThrow();
});

test("parses capabilities, effort levels, pricing and catalog metadata", () => {
  const settings = parseModelSettings({
    ...EMPTY_MODEL_SETTINGS_FIELDS,
    reasoning: "true",
    input: "text, image",
    outputModalities: "text，image",
    thinkingLevels: "off, low, high, max",
    costInput: "0.5",
    costOutput: "1.5",
    costCacheRead: "0.1",
    costCacheWrite: "",
    supportedEndpointTypes: "openai, anthropic",
    supportedParameters: "tools, temperature",
  }, { thinkingLevelMap: { off: "none", high: "high" } });
  expect(settings).toEqual({
    name: null, contextWindow: null, maxTokens: null,
    reasoning: true,
    input: ["text", "image"],
    outputModalities: ["text", "image"],
    thinkingLevelMap: { off: "none", minimal: null, low: "low", medium: null, high: "high", xhigh: null, max: "max" },
    cost: { input: 0.5, output: 1.5, cacheRead: 0.1 },
    supported_endpoint_types: ["openai", "anthropic"],
    supported_parameters: ["tools", "temperature"],
  });
  expect(() => parseModelSettings({ ...EMPTY_MODEL_SETTINGS_FIELDS, input: "audio" })).toThrow();
  expect(() => parseModelSettings({ ...EMPTY_MODEL_SETTINGS_FIELDS, thinkingLevels: "ultra" })).toThrow();
  expect(() => parseModelSettings({ ...EMPTY_MODEL_SETTINGS_FIELDS, costInput: "-1" })).toThrow();
});

test("discovery keeps metadata but explicit manual settings have priority", () => {
  const models = mergeConfiguredModels([{ id: "m", context_window: 128000, max_output_tokens: 4096, name: "API", reasoning: true }], [{ id: "m", context_window: 200000, overrides: { contextWindow: 1000000 } }, { id: "manual" }]);
  expect(models[0]).toMatchObject({ name: "API", context_window: 1000000, max_output_tokens: 4096, reasoning: true });
  expect(models[1]?.id).toBe("manual");
});

test("overrides update every editable metadata field and merge maps", () => {
  const model = applyModelOverrides(
    { id: "m", name: "API", context_window: 128000, max_output_tokens: 4096, reasoning: true, effort_levels: ["high"], pricing: { input: 1, output: 2 }, raw: { supported_endpoint_types: ["raw"] } },
    { name: "Local", reasoning: false, input: ["text", "image"], outputModalities: ["text"], thinkingLevelMap: { low: "low", high: "high" }, cost: { input: 0.5 }, supported_endpoint_types: ["openai"], supported_parameters: ["tools"] },
  );
  expect(model).toMatchObject({
    name: "Local", context_window: 128000, max_output_tokens: 4096, reasoning: false, effort_levels: [],
    input_modalities: ["text", "image"], output_modalities: ["text"], pricing: { input: 0.5, output: 2 },
    supported_endpoint_types: ["openai"], supported_parameters: ["tools"], raw: { supported_endpoint_types: ["raw"] },
  });
});
