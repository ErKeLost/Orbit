import { describe, expect, test } from "vitest";
import { INTELLIGENT_UI_SECTION, createIntelligentUiMode } from "./intelligent-ui.ts";

describe("intelligent-ui mode", () => {
  test("默认关闭：不写段，且会删掉同名旧段", () => {
    const mode = createIntelligentUiMode();
    const sections: Record<string, string | undefined> = { [INTELLIGENT_UI_SECTION]: "stale", other: "x" };
    mode.apply(sections);
    expect(sections).toEqual({ other: "x" });
    expect(mode.get()).toEqual({ enabled: false, spec: "" });
  });

  test("开启后把规范写进独立段；关闭后清掉", () => {
    const mode = createIntelligentUiMode();
    mode.set({ enabled: true, spec: "## Rich answers\n…" });
    const sections: Record<string, string | undefined> = {};
    mode.apply(sections);
    expect(sections[INTELLIGENT_UI_SECTION]).toBe("## Rich answers\n…");
    mode.set({ enabled: false });
    mode.apply(sections);
    expect(INTELLIGENT_UI_SECTION in sections).toBe(false);
  });

  test("参数校验：缺 enabled 或开启时缺 spec 都报错，且不改状态", () => {
    const mode = createIntelligentUiMode();
    mode.set({ enabled: true, spec: "spec" });
    expect(() => mode.set({ spec: "x" } as { enabled?: unknown })).toThrow(/enabled/);
    expect(() => mode.set({ enabled: true, spec: "   " })).toThrow(/spec/);
    expect(mode.get().enabled).toBe(true);
  });
});
