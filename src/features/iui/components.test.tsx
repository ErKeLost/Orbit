import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { Markdown } from "../../components/Markdown";
import { CATALOG, catalogNames } from "./catalog";
import { UI_COMPONENTS } from "./components";
import { COMPONENT_EXAMPLES } from "./gallery/examples";
import { IntelligentUIFence } from "./IntelligentUIBlock";
import { generateSpec } from "./spec";
import { BRAND_NAMES } from "./catalog";
import { CATPPUCCIN_BRANDS, EMOJI_ICONS } from "./components/iconData";
import { EMOJI_GROUPS } from "./components/iconNames";
import { LOBEHUB_BRANDS } from "./components/brandIcons";
import { CatppuccinGlyph, EmojiGlyph, LobeBrandGlyph } from "./components/glyphs";

/**
 * 「零属性即好看」的契约在这里落地：目录里每个组件不传任何属性都要能渲染、不漏
 * undefined/NaN；每个组件在画廊里都有一份最小示例，而且示例本身也能渲染。
 * 新增组件如果忘了登记实现或示例，这里会先红。
 */
describe("Intelligent UI 目录 ↔ 组件", () => {
  test("目录里每个组件都有实现，实现里没有目录外的组件", () => {
    expect(Object.keys(UI_COMPONENTS).sort()).toEqual(catalogNames().sort());
  });

  test("每个组件零属性都能渲染，且不泄漏 undefined / NaN", () => {
    for (const name of catalogNames()) {
      let html = "";
      expect(() => {
        html = renderToStaticMarkup(createElement(UI_COMPONENTS[name], { key: name }));
      }, name).not.toThrow();
      const visibleHtml = html.replace(/<script>[\s\S]*?<\/script>/g, "");
      expect(visibleHtml, name).not.toContain("undefined");
      expect(visibleHtml, name).not.toContain("NaN");
    }
  });

  test("每个组件都有画廊示例，示例渲染时没有未知组件、没有诊断", () => {
    for (const name of catalogNames()) {
      const example = COMPONENT_EXAMPLES[name];
      expect(example, `${name} 缺画廊示例`).toBeTruthy();
      const html = renderToStaticMarkup(<IntelligentUIFence code={example ?? ""} />);
      expect(html, name).not.toContain("未知组件");
      expect(html, name).not.toContain("Intelligent UI 诊断");
      expect(html, name).not.toContain("undefined");
    }
  });

  test("分类里每个组件的 summary / description 都写了", () => {
    for (const name of catalogNames()) {
      expect(CATALOG[name].description, name).toBeTruthy();
      expect(CATALOG[name].summary, name).toBeTruthy();
    }
  });
});

describe("接入聊天 Markdown", () => {
  test("```ui 围栏不再走代码块外壳，且拆到 .chat-markdown 之外避免样式穿透", () => {
    const html = renderToStaticMarkup(<Markdown content={"前文\n\n```ui\n<text>你好</text>\n```\n\n后文"} />);
    expect(html).not.toContain("markdown-code-shell");
    expect(html).toContain("iui-block");
    expect(html).toContain("前文");
    expect(html).toContain("后文");
    // 顶层 ```ui 与前后 Markdown 段是兄弟节点，不嵌套在 .chat-markdown 里面。
    expect(html).toContain('</div><div class="iui-block');
    expect(html.match(/chat-markdown/g)).toHaveLength(2);
  });

  test("多系列 chart 自动渲染图例，单系列不冗余显示图例", () => {
    const multi = renderToStaticMarkup(
      <IntelligentUIFence code={'<chart type="line" data={[{ d: "5天", 穷游: 2, 舒适: 4 }]} x="d" y={["穷游", "舒适"]} />'} />,
    );
    expect(multi).toContain("穷游");
    expect(multi).toContain("舒适");
    const single = renderToStaticMarkup(
      <IntelligentUIFence code={'<chart type="line" data={[{ d: "5天", v: 2 }]} x="d" y="v" />'} />,
    );
    expect(single).toMatch(/^<div[^>]*><svg/);
  });

  test("SVG 属性：模型写 strokeWidth，渲染出 stroke-width；事件 prop 保持 camelCase", () => {
    const html = renderToStaticMarkup(<IntelligentUIFence code={'<svg viewBox="0 0 10 10"><path strokeWidth={2} d="M0 0 L10 10" /></svg>'} />);
    expect(html).toContain("stroke-width=\"2\"");
    const stepper = renderToStaticMarkup(<IntelligentUIFence code={':::js\nconst [n, setN] = useState(1)\n:::\n<stepper value={n} onChange={setN} />'} />);
    expect(stepper).toContain("增加");
  });

  test("控件支持 disabled（模型用开关禁用滑块）", () => {
    const html = renderToStaticMarkup(<IntelligentUIFence code={'<slider value={5} label=\"起床\" disabled /><stepper value={1} disabled /><toggle value={false} label=\"通知\" disabled />'} />);
    // 步进器是原生按钮（disabled 属性），开关 / 滑块是 Base UI（data-disabled）。
    expect((html.match(/disabled=""/g) ?? []).length).toBeGreaterThanOrEqual(3);
    expect((html.match(/data-disabled=""/g) ?? []).length).toBeGreaterThanOrEqual(3);
  });

  test("metric 的 deltaTone 容错：positive / negative / good / bad", () => {
    const html = renderToStaticMarkup(<IntelligentUIFence code={'<metric value="1" delta="▲" deltaTone="positive" /><metric value="2" delta="▼" deltaTone="negative" />'} />);
    expect((html.match(/var\(--positive\)/g) ?? []).length).toBe(1);
    expect((html.match(/var\(--negative\)/g) ?? []).length).toBeGreaterThanOrEqual(1);
  });

  test("普通代码围栏不受影响", () => {
    const html = renderToStaticMarkup(<Markdown content={"```ts\nconst a = 1\n```"} />);
    expect(html).toContain("markdown-code-shell");
    expect(html).not.toContain("iui-block");
  });
});

describe("模型规范", () => {
  test("从目录生成，覆盖每个组件，且不含 undefined", () => {
    const spec = generateSpec();
    for (const name of catalogNames()) expect(spec, name).toContain(name);
    expect(spec).not.toContain("undefined");
    expect(spec).toContain("```ui");
    // 枚举合法值与复合参数结构必须进规范，避免模型盲猜。
    expect(spec).toContain("up|down|neutral");
    expect(spec).toContain("primary|secondary|ghost|danger");
    expect(spec).toContain("start|center|end|stretch");
    expect(spec).toContain("[{ title, description }]");
    expect(spec).toContain("[{ value, label, delta?, deltaTone? }]");
    expect(spec).toContain("0-based index");
    expect(spec).toContain("### Layout guidelines");
    expect(spec).toContain("fmtCurrency");
    expect(spec).toContain("<each ");
    expect(spec).toContain("prompt:");
    expect(spec).toContain("error:");
    // 刻意保持精简：语法模型本来就会，规范只教组件和默认值。
    expect(spec.length).toBeLessThan(16_000);
  });
});

describe("图标数据", () => {
  test("规范里列的每个 emoji 名字都有 SVG 正文，且能渲染成 <svg>", () => {
    const names = Object.values(EMOJI_GROUPS).flat();
    expect(names.length).toBeGreaterThan(200);
    for (const name of names) {
      expect(EMOJI_ICONS[name]?.body, name).toMatch(/^</);
      expect(renderToStaticMarkup(<EmojiGlyph name={name} size={20} />), name).toContain("<svg");
    }
  });

  test("规范里列的每个品牌名都能解析到 lobehub 或 Catppuccin 的 logo", () => {
    expect(BRAND_NAMES.length).toBeGreaterThan(60);
    for (const name of BRAND_NAMES) {
      const resolved = LOBEHUB_BRANDS[name] ? renderToStaticMarkup(<LobeBrandGlyph name={name} size={16} />) : renderToStaticMarkup(<CatppuccinGlyph name={name} size={16} />);
      expect(resolved, name).toContain("<svg");
    }
  });

  test("不认识的名字退化为占位点，不报错", () => {
    expect(renderToStaticMarkup(<EmojiGlyph name="nope" size={16} />)).not.toContain("<svg");
    expect(renderToStaticMarkup(<LobeBrandGlyph name="nope" size={16} />)).not.toContain("<svg");
  });
});
