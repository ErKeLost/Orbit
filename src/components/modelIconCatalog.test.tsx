import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { modelIconCatalog } from "./modelIconCatalog";
import { matchModelIcon } from "./ModelMeta";

/**
 * The catalog is a copy of `@lobehub/icons`'s `ModelIcon` table (type="color"), bound to
 * the pure-SVG marks. These cases pin the behaviour users see: first match wins, matching
 * is on the lower-cased id, a brand without a colour variant falls back to its mono mark,
 * and an unknown id has no entry (the component draws the fallback glyph).
 */
describe("model icon catalog", () => {
  test("resolves the brand a model id belongs to", () => {
    const title = (id: string) => {
      const entry = matchModelIcon(modelIconCatalog, id)!
      return /<title>([^<]*)<\/title>/.exec(renderToStaticMarkup(<entry.Icon size={16} {...entry.props} />))?.[1]
    }
    expect(title("gpt-4o")).toBe("OpenAI")
    expect(title("claude-3-5-sonnet-20241022")).toBe("Claude")
    expect(title("deepseek-chat")).toBe("DeepSeek")
    expect(title("qwen-max")).toBe("Qwen")
    expect(title("QWEN-MAX")).toBe("Qwen")
  })

  test("keeps ModelIcon's first-match order for overlapping keywords", () => {
    // `glm-4.x` is the Z.ai entry, which precedes the generic `glm-`/ChatGLM entry.
    expect(matchModelIcon(modelIconCatalog, "glm-4.6")?.Icon).toBe(matchModelIcon(modelIconCatalog, "glm-5")?.Icon)
    expect(matchModelIcon(modelIconCatalog, "glm-130b")?.Icon).not.toBe(matchModelIcon(modelIconCatalog, "glm-4.6")?.Icon)
    // `o1-`/`o3-` belong to the reasoning entry, ahead of the platform-tools entry that lists "codex".
    expect(matchModelIcon(modelIconCatalog, "o3-mini")?.props).toEqual({ type: "o1" })
    expect(matchModelIcon(modelIconCatalog, "text-embedding-3-small")?.props).toEqual({ type: "platform" })
  })

  test("unknown ids resolve to nothing", () => {
    expect(matchModelIcon(modelIconCatalog, "totally-unknown-model")).toBeUndefined()
    expect(matchModelIcon(modelIconCatalog, "")).toBeUndefined()
  })

  test("every mark renders an svg (the table is bound to components, not barrels)", () => {
    const marks = new Set(modelIconCatalog.map((entry) => entry.Icon))
    for (const Mark of marks) expect(renderToStaticMarkup(<Mark size={16} />)).toMatch(/^<svg/)
    expect(marks.size).toBeGreaterThan(80)
  })
})
