import { describe, expect, test } from "vitest";
import { parseUiBlock, splitUiSource } from "./parse";

describe("splitUiSource", () => {
  test("没有围栏的回答是一段 Markdown", () => {
    expect(splitUiSource("你好\n\n世界")).toEqual([{ kind: "markdown", value: "你好\n\n世界" }]);
  });

  test("闭合的 ```ui 围栏被切成三段", () => {
    const segments = splitUiSource("前文\n```ui\n<box>a</box>\n```\n后文");
    expect(segments.map((s) => s.kind)).toEqual(["markdown", "ui", "markdown"]);
    expect(segments[1]).toEqual({ kind: "ui", code: "<box>a</box>", closed: true });
    expect(segments[2]).toEqual({ kind: "markdown", value: "后文" });
  });

  test("流式中没闭合的围栏也算一段，closed=false", () => {
    const segments = splitUiSource("看这个：\n```ui\n<slider value={3}");
    expect(segments[1]).toEqual({ kind: "ui", code: "<slider value={3}", closed: false });
  });

  test("其他语言的围栏留在 Markdown 里；~~~ 也能开 ui 围栏", () => {
    const segments = splitUiSource("```js\nconst a = 1\n```\n\n~~~ui\n<text>x</text>\n~~~");
    expect(segments[0].kind).toBe("markdown");
    expect(segments[0]).toMatchObject({ kind: "markdown", value: "```js\nconst a = 1\n```\n" });
    expect(segments[1]).toEqual({ kind: "ui", code: "<text>x</text>", closed: true });
  });

  test("嵌在外层代码块里的 ```ui 不会被误切出来", () => {
    const src = "````markdown\n```ui\n<text>demo</text>\n```\n````";
    expect(splitUiSource(src)).toEqual([{ kind: "markdown", value: src }]);
  });
});

describe("parseUiBlock", () => {
  test("嵌套元素、三种属性、文字与表达式子节点", () => {
    const parsed = parseUiBlock('<box row gap="12"><slider value={n} min={1} />x {n + 1}</box>');
    expect(parsed.complete).toBe(true);
    expect(parsed.diagnostics).toEqual([]);
    const [root] = parsed.nodes;
    expect(root).toMatchObject({
      kind: "element",
      name: "box",
      attrs: { row: { type: "boolean", value: true }, gap: { type: "string", value: "12" } },
    });
    const [slider, text, expr] = (root as Extract<typeof root, { kind: "element" }>).children;
    expect(slider).toMatchObject({ kind: "element", name: "slider", attrs: { value: { type: "expr", source: "n" }, min: { type: "expr", source: "1" } }, children: [] });
    expect(text).toMatchObject({ kind: "text" });
    expect(expr).toEqual({ kind: "expr", source: "n + 1" });
  });

  test("流式截断：没写完的开始标签和表达式都被丢弃，complete=false", () => {
    const parsed = parseUiBlock("<box><text>ok</text><slider value={n");
    expect(parsed.complete).toBe(false);
    const root = parsed.nodes[0] as Extract<typeof parsed.nodes[number], { kind: "element" }>;
    expect(root.name).toBe("box");
    expect(root.children.map((c) => c.kind)).toEqual(["element"]);
  });

  test("流结束没闭合的元素被隐式闭合并标记 incomplete", () => {
    const parsed = parseUiBlock("<card title=\"a\"><box><text>x");
    expect(parsed.complete).toBe(false);
    const card = parsed.nodes[0] as Extract<typeof parsed.nodes[number], { kind: "element" }>;
    expect(card.incomplete).toBe(true);
    const box = card.children[0] as typeof card;
    expect(box.incomplete).toBe(true);
    const text = box.children[0] as typeof card;
    expect(text).toMatchObject({ kind: "element", name: "text", incomplete: true });
    expect(text.children[0]).toMatchObject({ kind: "text", value: "x" });
  });

  test("目录里没有的标签记成诊断，但节点保留", () => {
    const parsed = parseUiBlock("<div><span>x</span></div>");
    expect(parsed.diagnostics.some((d) => d.message.includes("div") && d.message.includes("span"))).toBe(true);
    const div = parsed.nodes[0] as Extract<typeof parsed.nodes[number], { kind: "element" }>;
    expect(div.unknown).toBe(true);
  });

  test("多余的闭合标签只记诊断", () => {
    const parsed = parseUiBlock("<text>a</text></box>");
    expect(parsed.nodes).toHaveLength(1);
    expect(parsed.diagnostics[0]?.message).toContain("多余的闭合标签");
  });

  test(":::js 块被抽成 script；流式中没闭合也能读到已写的部分", () => {
    const parsed = parseUiBlock(":::js\nconst [n, setN] = useState(7)\nconst f = n / 3\n:::\n<text>{f}</text>");
    expect(parsed.script).toBe("const [n, setN] = useState(7)\nconst f = n / 3\n");
    const streaming = parseUiBlock(":::js\nconst [n, setN] = useState(7)");
    expect(streaming.script).toBe("const [n, setN] = useState(7)\n");
  });

  test("顶层两个元素之间的文字是 Markdown 节点；元素内部的文字是文本节点", () => {
    const parsed = parseUiBlock("## 标题\n\n<card>表格在这里</card>\n\n- 列表");
    expect(parsed.nodes.map((n) => n.kind)).toEqual(["markdown", "element", "markdown"]);
    const card = parsed.nodes[1] as Extract<typeof parsed.nodes[number], { kind: "element" }>;
    expect(card.children[0]).toMatchObject({ kind: "text", value: "表格在这里" });
  });

  test("同一行写多个顶层元素：都是 JSX，不当成 Markdown", () => {
    const parsed = parseUiBlock('<badge>a</badge> <badge>b</badge><slider value={1} />\n<text>x</text>');
    expect(parsed.nodes.map((n) => n.kind)).toEqual(["element", "element", "element", "element"]);
    expect(parsed.complete).toBe(true);
  });

  test("属性名保留模型写的原样；引号里的 > 不结束标签", () => {
    const parsed = parseUiBlock('<path strokeWidth={n} d="M0 0 > 1" />');
    const path = parsed.nodes[0] as Extract<typeof parsed.nodes[number], { kind: "element" }>;
    expect(Object.keys(path.attrs).sort()).toEqual(["d", "strokeWidth"]);
    expect(path.attrs.d).toEqual({ type: "string", value: "M0 0 > 1" });
    expect(path.attrs.strokeWidth).toEqual({ type: "expr", source: "n" });
  });
});
