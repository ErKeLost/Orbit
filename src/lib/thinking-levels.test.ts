// @vitest-environment happy-dom
import { afterEach, expect, test } from "vitest";
import {
  clampThinkingLevel,
  forgetThinkingLevels,
  recallThinkingLevels,
  rememberThinkingLevels,
  supportedThinkingLevels,
} from "./thinking-levels";

afterEach(() => {
  localStorage.clear();
  forgetThinkingLevels();
});

test("derives supported thinking levels with the exact same rules as Pi", () => {
  expect(supportedThinkingLevels({ provider: "p", id: "plain", reasoning: false })).toEqual(["off"]);
  expect(supportedThinkingLevels({ provider: "p", id: "reasoner", reasoning: true })).toEqual([
    "off",
    "minimal",
    "low",
    "medium",
    "high",
  ]);
  expect(
    supportedThinkingLevels({
      provider: "deepseek",
      id: "deepseek-flash",
      reasoning: true,
      thinkingLevelMap: { off: null, minimal: null, low: "low", medium: null, high: "high", max: "max" },
    }),
  ).toEqual(["low", "high", "max"]);
  expect(
    supportedThinkingLevels({
      provider: "virtual",
      id: "router",
      reasoning: false,
      thinkingLevels: ["low", "high"],
    }),
  ).toEqual(["low", "high"]);
});

test("clamps thinking levels to the nearest higher then lower supported stop", () => {
  expect(clampThinkingLevel(["low", "high", "max"], "medium")).toBe("high");
  expect(clampThinkingLevel(["low", "high"], "max")).toBe("high");
  expect(clampThinkingLevel(["low", "high", "max"], "high")).toBe("high");
});

test("remembers and recalls per-model thinking levels across reloads and storage clears", () => {
  const model = { provider: "deepseek", id: "deepseek-flash", api: "openai-completions", baseUrl: "https://api.example/v1" };
  expect(recallThinkingLevels(model)).toBeNull();
  rememberThinkingLevels(model, ["low", "high", "max"]);
  expect(recallThinkingLevels(model)).toEqual(["low", "high", "max"]);

  forgetThinkingLevels();
  expect(recallThinkingLevels(model)).toEqual(["low", "high", "max"]);

  localStorage.clear();
  expect(recallThinkingLevels(model)).toBeNull();
});
