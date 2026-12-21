import { describe, expect, test } from "vitest";
import { nextIntelligentUiMode, parseIntelligentUiMode, resolveIntelligentUi, supportsIntelligentUi } from "./models";

describe("intelligent-ui 模型分级", () => {
  test("前沿家族命中，小模型与本地模型不命中", () => {
    for (const id of ["gpt-5.2", "gpt-6.1-sol", "openai/gpt-4.1", "o3-mini", "claude-sonnet-4-5", "claude-opus-4-7", "google/gemini-3-pro", "deepseek-v3.2", "deepseek-reasoner", "x-ai/grok-4", "kimi-k2.5", "qwen3-coder", "glm-4.6"]) {
      expect(supportsIntelligentUi({ id }), id).toBe(true);
    }
    for (const id of ["gpt-oss:20b", "qwen3:8b", "llama-3.1-8b", "gemma-3-4b", "claude-3-haiku-20240307", "gemini-2.0-flash-lite", "foo-o3bar", "", undefined]) {
      expect(supportsIntelligentUi({ id }), String(id)).toBe(false);
    }
    expect(supportsIntelligentUi(undefined)).toBe(false);
  });

  test("auto 跟模型走，on / off 强制", () => {
    expect(resolveIntelligentUi("auto", { id: "gpt-5" })).toBe(true);
    expect(resolveIntelligentUi("auto", { id: "gpt-oss:20b" })).toBe(false);
    expect(resolveIntelligentUi("on", undefined)).toBe(true);
    expect(resolveIntelligentUi("off", { id: "gpt-5" })).toBe(false);
  });

  test("本地存储的值只在合法时采用；菜单循环 auto → on → off → auto", () => {
    expect(parseIntelligentUiMode("on")).toBe("on");
    expect(parseIntelligentUiMode("off")).toBe("off");
    expect(parseIntelligentUiMode("bogus")).toBe("auto");
    expect(parseIntelligentUiMode(null)).toBe("auto");
    expect(nextIntelligentUiMode("auto")).toBe("on");
    expect(nextIntelligentUiMode("on")).toBe("off");
    expect(nextIntelligentUiMode("off")).toBe("auto");
  });
});
