import { BRAND_NAMES, CATALOG, ICON_NAMES, catalogNames, type ComponentSpec } from "./catalog";
import { EMOJI_GROUPS } from "./components/iconNames";

/**
 * 从组件目录生成给模型的规范。
 *
 * 和 OpenUI 一样「目录即 prompt」：目录改了，规范跟着变，不会出现文档说有、渲染器
 * 不认的组件。刻意保持在一千多 token：语法模型本来就会（Markdown / JSX / JS），
 * 规范只教它「我们有哪些组件、默认值是什么、什么时候该用 UI」。
 */

const RULES = `## Rich answers (Intelligent UI)

Answer in Markdown by default. Build a UI only when it helps: comparisons across several attributes, what-if calculators, data with trends or distributions, spatial or temporal relationships, step-by-step practice, a small tool the user would otherwise compute by hand. Never for prose, short lists, facts or code.

### Format
- Put a UI inside a \`\`\`ui fence. Inside it, prose is Markdown (headings, paragraphs, lists, tables), structure is lowercase JSX components, and values bound to state are \`{expression}\`.
- Declare state first, in a \`:::js … :::\` block at the top of the fence. Only these two forms are allowed, one per line: \`const [name, setName] = useState(initial)\` and \`const name = expression\`. Expressions are plain JavaScript: Math, arrays, objects, arrow functions. No DOM, no network, no imports.
- Order: one-sentence conclusion (Markdown), the JS block, the controls and their values, then any explanation. Controls become usable as soon as they are written.
- \`{expression}\` is evaluated only inside the fence. In the Markdown around it, write the final value, not an expression.
- Available in expressions: \`Math\`, \`Number\` (callable; \`Number.parseInt\`, \`Number.isInteger\`…), \`String\`, \`Array\`, \`Object.keys/values/entries\`, \`parseInt\`, \`parseFloat\`, \`isNaN\`, regex literals, and the usual string/array methods. Identifiers may be Chinese.
- Never write HTML tags (\`div\`, \`span\`, \`style\`). Every component looks right with no props; set props only when the content calls for it.
- Text between elements inside a component is Markdown; \`{expression}\` cannot contain JSX, so write repeated elements out explicitly.
- One idea per UI block; keep it small. Use a Markdown table unless cells need live values.
- \`{expression}\` also works inside Markdown in the fence, including table cells.

### Example
A complete answer for “scale my recipe from 3 bagels to 7”:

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
`;

function propLine(spec: ComponentSpec): string {
  const names = Object.entries(spec.props).map(([name, prop]) => {
    if (prop.default === undefined || prop.default === "") return name;
    const value = String(prop.default);
    return `${name}=${/\s/.test(value) ? JSON.stringify(value) : value}`;
  });
  return names.length ? `${spec.name}(${names.join(", ")})` : spec.name;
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
    for (const spec of specs) {
      const detail = Object.entries(spec.props)
        .filter(([name, prop]) => name !== "name" && prop.values && prop.values.length > 8)
        .map(([name, prop]) => `${name}: one of ${prop.values!.slice(0, 6).join(", ")}…`)
        .join("; ");
      lines.push(`- ${propLine(spec)}: ${spec.summary}${detail ? ` ${detail}.` : ""}`);
    }
  }
  lines.push("", "#### icon names (default lucide set)", ICON_NAMES.join(", "));
  lines.push("", "#### icon names with set=\"emoji\", by theme");
  for (const [group, names] of Object.entries(EMOJI_GROUPS)) lines.push(`- ${group}: ${names.join(" ")}`);
  lines.push("", "#### brand names", BRAND_NAMES.join(", "));
  return lines.join("\n");
}
