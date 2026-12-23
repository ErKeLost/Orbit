import { BRAND_NAMES, CATALOG, ICON_NAMES, catalogNames, type ComponentSpec } from "./catalog";
import { EMOJI_GROUPS } from "./components/iconNames";

type PropSpec = ComponentSpec["props"][string];

const SVG_SHAPES = new Set(["g", "path", "circle", "ellipse", "rect", "line", "polyline", "polygon"]);
const SVG_PAINT_KEYS = new Set(["fill", "stroke", "stroke-width", "stroke-dasharray", "opacity"]);
const KIND_LABEL: Record<string, string> = {
  string: "str",
  number: "num",
  boolean: "bool",
  array: "arr",
  object: "obj",
  fn: "fn",
  nodes: "nodes",
};
/** 名称和类型已完全自解释的属性描述不再重复，留出 token 给枚举、结构与排版范例。 */
const SELF_EVIDENT = new Set([
  "disabled",
  "size",
  "min",
  "max",
  "step",
  "placeholder",
  "label",
  "tone",
  "title",
  "gap",
  "pad",
  "value",
  "onChange",
  "weight",
  "mono",
  "align",
  "justify",
  "cols",
  "total",
  "open",
  "caption",
  "src",
  "alt",
  "ratio",
  "fit",
  "set",
  "name",
  "viewBox",
  "width",
  "height",
  "x",
  "y",
  "font-size",
  "fill",
  "text-anchor",
  "type",
  "variant",
  "mode",
  "question",
]);

/**
 * 从组件目录生成给模型的规范。
 *
 * 目录是唯一真相源：所有属性类型、枚举合法值、默认值与结构说明全部从 `CATALOG` 派生。
 * 结构借鉴 A2UI PromptGenerator：基础规则 → 排版准则 → 完整组件目录 → 多场景 Few-shot 范例。
 */

const RULES = `## Rich answers (Intelligent UI)

Answer in Markdown by default. Build a UI only when it helps: comparisons across several attributes, what-if calculators, data with trends or distributions, spatial or temporal relationships, step-by-step practice, a small tool the user would otherwise compute by hand. Never for prose, short lists, facts or code.

### Format
- Put a UI inside a \`\`\`ui fence. Inside it, prose is Markdown (headings, paragraphs, lists, tables), structure is lowercase JSX components, and values bound to state are \`{expression}\`.
- Declare state first, in a \`:::js … :::\` block at the top of the fence. Only these two forms are allowed, one per line: \`const [name, setName] = useState(initial)\` and \`const name = expression\`. Expressions are plain JavaScript: Math, arrays, objects, arrow functions. No DOM, no network, no imports.
- Order: one-sentence conclusion (Markdown), the JS block, the controls and their values, then any explanation. Controls become usable as soon as they are written.
- \`{expression}\` is evaluated only inside the fence. In the Markdown around it, write the final value, not an expression.
- Available in expressions: \`Math\`, \`Number\`, \`String\`, \`Array\`, \`Object.keys/values/entries/assign\`, \`parseInt\`, \`parseFloat\`, \`isNaN\`, \`isFinite\`, \`fmtNumber(n, digits?)\`, \`fmtCurrency(n, currency='CNY', digits=0)\`, \`fmtPercent(ratio, digits=0)\`, regex literals, and standard string/array methods. Identifiers may be Chinese.
- Never write HTML tags (\`div\`, \`span\`, \`style\`). Every component looks right with no props; set props only when the content calls for it.
- \`{expression}\` cannot return JSX; use \`<each items={arr} as="item" index="i">…</each>\` to render repeated or filtered elements dynamically.
- One idea per UI block; keep it small. Use a Markdown table unless cells need live values; \`{expression}\` works inside Markdown table cells too.

### Layout guidelines
- Group 2+ controls inside a \`<card>\` using \`<grid cols={2}>\` or \`<box row wrap gap={12}>\` instead of leaving bare controls ungrouped.
- Display 2+ KPIs with \`<statgrid items={[…]} />\` (or \`<grid cols={3}>\`), not a tight \`<box row>\`.
- For inputs with constraints, pass \`error={condition ? "原因" : ""}\` to show inline validation instead of extra text nodes.
- When the user may want a follow-up action based on their tuned values, end with one \`<button variant="primary" prompt={…}>\` that sends those parameters back to you.

### Examples
1) Recipe scaler:

7 个贝果 = 把 3 个的配方乘以 **7/3**。点 ± 改数量。

\`\`\`ui
:::js
const [n, setN] = useState(7)
const factor = n / 3
:::

<box row gap="12" align="center">
  <stepper value={n} min={1} max={24} onChange={setN} label="数量" />
  <text weight="semibold">{n} 个贝果</text>
  <text tone="muted">× {factor.toFixed(2)} 倍</text>
</box>

<card title="配方">
| 材料 | 3 个 | {n} 个 |
|------|------|--------|
| 面粉 | 525 g | **{Math.round(525 * factor)} g** |
</card>
\`\`\`

2) Interactive estimator with controls, KPI grid, dynamic list, and follow-up action:

\`\`\`ui
:::js
const [days, setDays] = useState(7)
const [tier, setTier] = useState("mid")
const [extra, setExtra] = useState(1000)
const perDay = tier === "eco" ? 800 : tier === "mid" ? 1500 : 2800
const total = days * perDay + (extra > 0 ? extra : 0)
const rows = [{ name: "住宿餐饮", cost: days * perDay }, { name: "弹性预算", cost: Math.max(0, extra) }]
:::

<card title="参数设置">
  <grid cols={2}>
    <stepper value={days} min={3} max={21} onChange={setDays} label="天数" />
    <select value={tier} options={[{ value: "eco", label: "经济" }, { value: "mid", label: "舒适" }, { value: "lux", label: "豪华" }]} onChange={setTier} label="档次" />
    <input type="number" value={extra} onChange={setExtra} label="购物预算" error={extra < 0 ? "不能为负数" : ""} />
  </grid>
</card>

<statgrid items={[{ value: fmtCurrency(total), label: "预计总计" }, { value: fmtCurrency(total / days), label: "日均" }]} />

<grid cols={2}>
  <each items={rows} as="r">
    <card title={r.name}><text weight="semibold">{fmtCurrency(r.cost)}</text></card>
  </each>
</grid>

<box row justify="end">
  <button variant="primary" prompt={"按 " + days + " 天、" + tier + " 档次、总预算 " + fmtCurrency(total) + " 生成每日行程"}>按此方案排行程</button>
</box>
\`\`\`
`;

function formatDefault(value: string | number | boolean): string {
  const raw = String(value);
  return /\s/.test(raw) ? JSON.stringify(raw) : raw;
}

function formatProp(name: string, prop: PropSpec): string {
  let type = "";
  if (prop.values?.length) {
    type = prop.values.length <= 8 ? prop.values.join("|") : prop.values === BRAND_NAMES ? "brand" : "icon";
  } else if (prop.kind !== "any") {
    type = KIND_LABEL[prop.kind] ?? prop.kind;
  }
  const def = prop.default === undefined || prop.default === "" ? "" : `=${formatDefault(prop.default)}`;
  return type ? `${name}: ${type}${def}` : `${name}${def}`;
}

function propLine(spec: ComponentSpec): string {
  const shape = SVG_SHAPES.has(spec.name);
  const entries = Object.entries(spec.props).filter(([name]) => !(shape && SVG_PAINT_KEYS.has(name)));
  const parts = entries.map(([name, prop]) => formatProp(name, prop));
  if (shape) parts.push("...svg-paint");
  return parts.length ? `${spec.name}(${parts.join(", ")})` : spec.name;
}

function isTrivialNote(name: string, prop: PropSpec): boolean {
  if (!prop.description) return true;
  if (prop.description.toLowerCase() === name.toLowerCase()) return true;
  if (SELF_EVIDENT.has(name) && !/[`[{(]|0-based|visible|follow-up|validation|legend|lucide only/i.test(prop.description)) return true;
  return false;
}

function propNotes(spec: ComponentSpec): string {
  if (SVG_SHAPES.has(spec.name)) return "";
  const notes = Object.entries(spec.props)
    .filter(([name, prop]) => !isTrivialNote(name, prop))
    .map(([name, prop]) => `${name}: ${prop.description}`);
  return notes.length ? `  Props — ${notes.join("; ")}.` : "";
}

/** 模型侧规范全文。画廊里也能整段查看，方便调目录时对照。 */
export function generateSpec(): string {
  const lines: string[] = [RULES, "### Components"];
  const order = ["layout", "container", "text", "media", "data", "control", "composite"];
  for (const category of order) {
    const specs = catalogNames()
      .map((name) => CATALOG[name])
      .filter((spec) => spec.category === category);
    lines.push("", `#### ${category}`);
    if (category === "media") {
      lines.push("Shared `...svg-paint` props on SVG shapes: fill: str (none for shapes), stroke: str (currentColor), stroke-width: num=1.5, stroke-dasharray: str, opacity: num=1.");
    }
    for (const spec of specs) {
      lines.push(`- ${propLine(spec)}: ${spec.summary}`);
      const notes = propNotes(spec);
      if (notes) lines.push(notes);
    }
  }
  lines.push("", "#### icon names (default lucide set)", ICON_NAMES.join(", "));
  lines.push("", "#### icon names with set=\"emoji\", by theme");
  for (const [group, names] of Object.entries(EMOJI_GROUPS)) lines.push(`- ${group}: ${names.join(" ")}`);
  lines.push("", "#### brand names", BRAND_NAMES.join(", "));
  return lines.join("\n");
}
