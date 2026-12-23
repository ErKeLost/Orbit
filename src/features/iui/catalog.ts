/**
 * Intelligent UI 的组件目录：唯一的真相源。
 *
 * 渲染器按它找组件，解析器按它判定未知标签，`spec.ts` 按它生成给模型的规范，
 * 画廊按它列出每一个组件。OpenAI 文章里「好默认值让模型少做决定」的落点就是
 * 这里写下的 `default`：改一处，三处同时生效。
 *
 * 标签名一律小写（`box`、`text`），和 ChatGPT 的 Intelligent UI 一致；模型不该
 * 写 `div`/`span`，目录里没有的东西一律按未知组件降级。
 *
 * 图标名字来自 scripts/sync-iui-icons.mjs 生成的 iconNames.ts（精选的 Fluent Emoji、Catppuccin 与
 * lobehub 品牌）；改列表要改脚本再 `npm run icons:iui`。
 */
import { CATPPUCCIN_BRAND_NAMES, LOBEHUB_BRAND_NAMES } from "./components/iconNames";

type PropKind =
  | "string"
  | "number"
  | "boolean"
  | "enum"
  /** 子节点（JSX）。 */
  | "nodes"
  /** 字面量数组：`["a", "b"]`、`[[1, 2]]`、`[{ label: "x" }]`。 */
  | "array"
  /** 字面量对象。 */
  | "object"
  /** 回调：`{(v) => setX(v)}`。 */
  | "fn"
  /** 任意标量（字符串 / 数字 / 布尔 / 表达式）。 */
  | "any";

interface PropSpec {
  kind: PropKind;
  /** `enum` 的取值；`string` 带值时表示建议值（例如 icon 名）。 */
  values?: readonly string[];
  default?: string | number | boolean;
  description: string;
}

/** 子节点形态。`none` = 自闭合；`text` = 文字和 `{expr}`；`markdown` = 子节点按 Markdown 渲染。 */
type ChildrenKind = "none" | "nodes" | "text" | "markdown";

export type ComponentCategory = "layout" | "container" | "text" | "media" | "data" | "control" | "composite";

export const COMPONENT_CATEGORIES: Record<ComponentCategory, string> = {
  layout: "布局",
  container: "容器",
  text: "文字",
  media: "媒体与绘图",
  data: "数据",
  control: "控件",
  composite: "复合",
};

export interface ComponentSpec {
  name: string;
  category: ComponentCategory;
  /** 中文一句话，画廊里给人看。 */
  description: string;
  /** 英文一句话，写进给模型的规范。 */
  summary: string;
  children: ChildrenKind;
  props: Record<string, PropSpec>;
}

function p(kind: PropKind, description: string, extra: Partial<PropSpec> = {}): PropSpec {
  return { kind, description, ...extra };
}

const TONES = ["default", "muted", "accent", "positive", "negative", "warning"] as const;
const CALLOUT_TONES = ["info", "success", "warning", "danger"] as const;
const BADGE_TONES = ["default", "accent", "positive", "negative"] as const;
const SIZES = ["sm", "md", "lg", "xl"] as const;
const WEIGHTS = ["normal", "medium", "semibold", "bold"] as const;
const ALIGNS = ["start", "center", "end", "stretch"] as const;
const JUSTIFIES = ["start", "center", "end", "between"] as const;

/** `icon` 能用的名字（lucide）。闭集：规范里直接列给模型，不认识的退化为圆点。 */
/** `<brand name="…">` 能用的名字：AI 厂商 + 开发工具 / 平台。 */
export const BRAND_NAMES: readonly string[] = [...new Set([...LOBEHUB_BRAND_NAMES, ...CATPPUCCIN_BRAND_NAMES])];

export const ICON_NAMES = [
  "alert-triangle", "arrow-right", "bar-chart", "book", "briefcase", "calendar", "camera", "check", "chevron-down",
  "chevron-right", "circle-check", "circle-x", "clock", "coffee", "compass", "copy", "dumbbell", "droplet",
  "external-link", "flag", "globe", "heart", "home", "info", "layers", "lightbulb", "list", "mail", "map",
  "map-pin", "message-circle", "minus", "moon", "music", "navigation", "pause", "pie-chart", "play", "plus",
  "rotate-ccw", "search", "settings", "sparkles", "star", "sun", "target", "thermometer", "trending-down",
  "trending-up", "upload", "user", "wind", "x", "zap",
] as const;

const SVG_PAINT = {
  fill: p("string", "fill colour; defaults to none for shapes, currentColor for text"),
  stroke: p("string", "stroke colour; defaults to currentColor"),
  "stroke-width": p("number", "stroke width", { default: 1.5 }),
  "stroke-dasharray": p("string", "dash pattern, e.g. `4 4`"),
  opacity: p("number", "0–1", { default: 1 }),
};

export const CATALOG: Record<string, ComponentSpec> = {
  /* ---------------------------------------------------------- layout */
  box: {
    name: "box",
    category: "layout",
    description: "通用弹性容器，默认纵向、间距 12。一切布局的起点。",
    summary: "Flex container. Default: column, gap 12.",
    children: "nodes",
    props: {
      row: p("boolean", "lay children out horizontally"),
      gap: p("number", "gap in px", { default: 12 }),
      pad: p("number", "padding in px", { default: 0 }),
      align: p("enum", "cross-axis alignment", { values: ALIGNS }),
      justify: p("enum", "main-axis distribution", { values: JUSTIFIES }),
      wrap: p("boolean", "wrap children when full"),
      grow: p("boolean", "take the remaining space"),
    },
  },
  grid: {
    name: "grid",
    category: "layout",
    description: "等宽网格，默认 2 列；窄屏自动减列。",
    summary: "Equal-width grid; collapses on narrow widths.",
    children: "nodes",
    props: {
      cols: p("number", "column count", { default: 2 }),
      gap: p("number", "gap in px", { default: 12 }),
    },
  },
  columns: {
    name: "columns",
    category: "layout",
    description: "并排栏位（对比、两城天气），窄屏自动堆叠。",
    summary: "Side-by-side columns that stack when narrow. Use for comparisons.",
    children: "nodes",
    props: { gap: p("number", "gap in px", { default: 12 }) },
  },
  scroll: {
    name: "scroll",
    category: "layout",
    description: "横向滚动行，放一排卡片或 badge。",
    summary: "Horizontally scrolling row.",
    children: "nodes",
    props: {},
  },
  divider: { name: "divider", category: "layout", description: "一条细分割线。", summary: "Hairline divider.", children: "none", props: {} },
  spacer: { name: "spacer", category: "layout", description: "弹性空隙。", summary: "Flexible empty space.", children: "none", props: { size: p("number", "fixed height in px") } },
  each: {
    name: "each",
    category: "layout",
    description: "按数组循环渲染子组件，替代手写重复 JSX。",
    summary: "Repeats children for each item in an array; binds item to `as` and 0-based index to `index`.",
    children: "nodes",
    props: {
      items: p("array", "array to iterate (max 200)"),
      as: p("string", "loop item variable name", { default: "item" }),
      index: p("string", "0-based index variable name", { default: "index" }),
    },
  },

  /* -------------------------------------------------------- container */
  card: {
    name: "card",
    category: "container",
    description: "卡片：surface 底、边线、12px 圆角、16px 内边距。",
    summary: "Surface card with optional title.",
    children: "nodes",
    props: { title: p("string", "bold title line"), pad: p("number", "padding in px", { default: 16 }) },
  },
  tabs: {
    name: "tabs",
    category: "container",
    description: "下划线式标签页，子节点是 `tab`。",
    summary: "Tab bar; children are `<tab>` elements. Uncontrolled unless `value` is bound.",
    children: "nodes",
    props: { value: p("any", "selected tab value (controlled)"), onChange: p("fn", "called with the tab value") },
  },
  tab: {
    name: "tab",
    category: "container",
    description: "标签页的一页。",
    summary: "One tab pane inside `<tabs>`.",
    children: "nodes",
    props: { label: p("string", "tab label"), value: p("any", "tab value; defaults to the label") },
  },
  pager: {
    name: "pager",
    category: "container",
    description: "分页器：圆点 + 上一步 / 下一步（教程、分步演示）。",
    summary: "Dots with previous/next. Bind `step` to state and update it in `onChange`.",
    children: "none",
    props: {
      step: p("number", "current step, 1-based"),
      total: p("number", "number of steps", { default: 3 }),
      labels: p("array", "optional step labels"),
      onChange: p("fn", "called with the new step"),
    },
  },
  collapse: {
    name: "collapse",
    category: "container",
    description: "折叠面板，默认收起。",
    summary: "Collapsible section, collapsed by default.",
    children: "nodes",
    props: { title: p("string", "always-visible header"), open: p("boolean", "expanded", { default: false }) },
  },

  /* ------------------------------------------------------------ text */
  text: {
    name: "text",
    category: "text",
    description: "一行文字，带尺寸 / 字重 / 色调。",
    summary: "Styled text for numbers, labels and emphasis. Use Markdown for prose.",
    children: "text",
    props: {
      size: p("enum", "font size", { values: SIZES, default: "md" }),
      weight: p("enum", "font weight", { values: WEIGHTS, default: "normal" }),
      tone: p("enum", "colour", { values: TONES, default: "default" }),
      mono: p("boolean", "monospace"),
      align: p("enum", "text alignment", { values: ["start", "center", "end"] }),
    },
  },
  md: {
    name: "md",
    category: "text",
    description: "在 JSX 里嵌一段 Markdown（列表、表格、加粗）。",
    summary: "Markdown inside JSX. `{expr}` inside it is interpolated.",
    children: "markdown",
    props: {},
  },
  callout: {
    name: "callout",
    category: "text",
    description: "提示块：左边线 + 图标 + 标题。",
    summary: "Callout for a note, success, warning or error.",
    children: "nodes",
    props: {
      tone: p("enum", "colour and icon", { values: CALLOUT_TONES, default: "info" }),
      title: p("string", "bold first line"),
    },
  },
  badge: {
    name: "badge",
    category: "text",
    description: "小胶囊标签。",
    summary: "Small pill for a status or a short tag.",
    children: "text",
    props: { tone: p("enum", "colour", { values: BADGE_TONES, default: "default" }) },
  },
  kbd: { name: "kbd", category: "text", description: "键帽。", summary: "Key cap.", children: "text", props: {} },
  figure: {
    name: "figure",
    category: "text",
    description: "图 + 居中灰色说明。",
    summary: "Wraps a drawing or chart with a caption.",
    children: "nodes",
    props: { caption: p("string", "muted caption under the content") },
  },

  /* ----------------------------------------------------------- media */
  image: {
    name: "image",
    category: "media",
    description: "图片：`src` 给地址，`query` 让宿主去找图（稍后回填）。",
    summary: "Image from a URL, or `query` to let the app find one.",
    children: "none",
    props: {
      src: p("string", "image URL"),
      query: p("string", "search query; the app resolves the photo"),
      alt: p("string", "alt text"),
      ratio: p("string", "aspect ratio", { default: "16/9" }),
      fit: p("enum", "object-fit", { values: ["contain", "cover"], default: "cover" }),
    },
  },
  icon: {
    name: "icon",
    category: "media",
    description: "图标：默认 lucide 线条图标；`set=\"emoji\"` 是微软 Fluent Emoji 扁平版（天气、食物、活动、出行…）。",
    summary: "Icon by name. Default set is lucide (line icons); `set=\"emoji\"` gives colourful pictographs for weather, food, activities and travel.",
    children: "none",
    props: {
      set: p("enum", "icon set", { values: ["lucide", "emoji"], default: "lucide" }),
      name: p("enum", "icon name in that set", { values: ICON_NAMES }),
      size: p("number", "size in px", { default: 16 }),
      tone: p("enum", "colour (lucide only)", { values: TONES, default: "default" }),
    },
  },
  brand: {
    name: "brand",
    category: "media",
    description: "品牌 logo：AI 厂商（OpenAI、Anthropic、Gemini、DeepSeek、Qwen…）和开发工具 / 平台（GitHub、Docker、Figma、Vercel…）。",
    summary: "Brand logo by name: AI vendors and dev tools / platforms.",
    children: "none",
    props: {
      name: p("enum", "brand name", { values: BRAND_NAMES }),
      size: p("number", "size in px", { default: 16 }),
    },
  },
  svg: {
    name: "svg",
    category: "media",
    description: "绘图画布，子节点是几何元素，属性可绑定表达式。",
    summary: "SVG canvas for diagrams; children are shape elements whose attributes take `{expr}`.",
    children: "nodes",
    props: {
      viewBox: p("string", "SVG viewBox", { default: "0 0 200 100" }),
      width: p("string", "CSS width", { default: "100%" }),
      height: p("number", "height in px"),
      label: p("string", "accessible name"),
    },
  },
  g: { name: "g", category: "media", description: "SVG 分组。", summary: "SVG group.", children: "nodes", props: { ...SVG_PAINT, transform: p("string", "SVG transform") } },
  path: { name: "path", category: "media", description: "SVG 路径。", summary: "SVG path.", children: "none", props: { d: p("string", "path data", { default: "" }), ...SVG_PAINT, "stroke-linecap": p("string", "butt | round | square") } },
  circle: { name: "circle", category: "media", description: "SVG 圆。", summary: "SVG circle.", children: "none", props: { cx: p("number", "center x"), cy: p("number", "center y"), r: p("number", "radius"), ...SVG_PAINT } },
  ellipse: { name: "ellipse", category: "media", description: "SVG 椭圆。", summary: "SVG ellipse.", children: "none", props: { cx: p("number", "center x"), cy: p("number", "center y"), rx: p("number", "x radius"), ry: p("number", "y radius"), ...SVG_PAINT } },
  rect: { name: "rect", category: "media", description: "SVG 矩形。", summary: "SVG rect.", children: "none", props: { x: p("number", "left"), y: p("number", "top"), width: p("number", "width"), height: p("number", "height"), rx: p("number", "corner radius"), ...SVG_PAINT } },
  line: { name: "line", category: "media", description: "SVG 线段。", summary: "SVG line.", children: "none", props: { x1: p("number", "start x"), y1: p("number", "start y"), x2: p("number", "end x"), y2: p("number", "end y"), ...SVG_PAINT, "stroke-linecap": p("string", "butt | round | square") } },
  polyline: { name: "polyline", category: "media", description: "SVG 折线。", summary: "SVG polyline.", children: "none", props: { points: p("string", "`x,y x,y …`"), ...SVG_PAINT } },
  polygon: { name: "polygon", category: "media", description: "SVG 多边形。", summary: "SVG polygon.", children: "none", props: { points: p("string", "`x,y x,y …`"), ...SVG_PAINT } },
  svgtext: { name: "svgtext", category: "media", description: "SVG 文字。", summary: "SVG text.", children: "text", props: { x: p("number", "anchor x"), y: p("number", "anchor y"), "font-size": p("number", "px", { default: 11 }), fill: p("string", "fill colour", { default: "currentColor" }), "text-anchor": p("enum", "horizontal anchor", { values: ["start", "middle", "end"], default: "start" }), "font-weight": p("string", "normal | semibold | bold") } },

  /* ------------------------------------------------------------ data */
  chart: {
    name: "chart",
    category: "data",
    description: "轻量 SVG 图表：折线 / 柱 / 面积，可高亮一个数据点。",
    summary: "Line, bar or area chart over an array of objects. `y` may be a key or a list of keys (series).",
    children: "none",
    props: {
      type: p("enum", "chart kind", { values: ["line", "bar", "area"], default: "line" }),
      data: p("array", "rows: `[{ x: 1, y: 2 }, …]`"),
      x: p("string", "key for the horizontal axis"),
      y: p("any", "key or array of keys for y-axis (multiple keys show legend)"),
      height: p("number", "height in px", { default: 200 }),
      selected: p("number", "0-based index of the highlighted point"),
      format: p("fn", "formats an axis value: `{(v) => v + \"g\"}`"),
    },
  },
  metric: {
    name: "metric",
    category: "data",
    description: "大数字 + 标签 + 变化。",
    summary: "Big number with a label and an optional delta.",
    children: "none",
    props: {
      value: p("any", "the number or text"),
      label: p("string", "caption under the value"),
      delta: p("any", "change to show under the label"),
      deltaTone: p("enum", "colour of the delta", { values: ["up", "down", "neutral"], default: "neutral" }),
    },
  },
  progress: {
    name: "progress",
    category: "data",
    description: "细进度条。",
    summary: "Thin progress bar.",
    children: "none",
    props: { value: p("number", "current value"), max: p("number", "full value", { default: 100 }), tone: p("enum", "colour", { values: ["accent", "positive", "negative"], default: "accent" }) },
  },

  /* --------------------------------------------------------- control */
  button: {
    name: "button",
    category: "control",
    description: "按钮，默认 secondary；primary 用于回答里唯一的主动作。",
    summary: "Button. One primary action per answer; everything else secondary.",
    children: "text",
    props: {
      variant: p("enum", "visual weight", { values: ["primary", "secondary", "ghost", "danger"], default: "secondary" }),
      icon: p("string", "icon name shown before the label", { values: ICON_NAMES }),
      onClick: p("fn", "click handler for local state"),
      prompt: p("string", "follow-up message sent back to the agent when clicked (bind `{expr}` to current state)"),
      disabled: p("boolean", "disabled", { default: false }),
      size: p("enum", "size", { values: ["sm", "md"], default: "md" }),
    },
  },
  buttongroup: {
    name: "buttongroup",
    category: "control",
    description: "分段选择（日 / 周 / 月，1–8）。",
    summary: "Segmented choice from a list of options.",
    children: "none",
    props: {
      value: p("any", "selected option"),
      options: p("array", "strings, numbers or `{ value, label }` objects"),
      onChange: p("fn", "called with the chosen option"),
      disabled: p("boolean", "disabled", { default: false }),
    },
  },
  slider: {
    name: "slider",
    category: "control",
    description: "滑块，带标签和当前值。",
    summary: "Slider with a visible label and value.",
    children: "none",
    props: {
      value: p("number", "current value"),
      min: p("number", "minimum", { default: 0 }),
      max: p("number", "maximum", { default: 100 }),
      step: p("number", "step", { default: 1 }),
      label: p("string", "label to the left"),
      format: p("fn", "formats the value shown on the right"),
      onChange: p("fn", "called with the new number"),
      disabled: p("boolean", "disabled", { default: false }),
    },
  },
  stepper: {
    name: "stepper",
    category: "control",
    description: "− 数字 +，改数量。",
    summary: "Numeric stepper.",
    children: "none",
    props: {
      value: p("number", "current value"),
      min: p("number", "minimum"),
      max: p("number", "maximum"),
      step: p("number", "step", { default: 1 }),
      label: p("string", "visible label to the left"),
      onChange: p("fn", "called with the new number"),
      disabled: p("boolean", "disabled", { default: false }),
    },
  },
  toggle: { name: "toggle", category: "control", description: "开关。", summary: "Switch.", children: "none", props: { value: p("boolean", "on"), label: p("string", "label and accessible name"), onChange: p("fn", "called with the new boolean"), disabled: p("boolean", "disabled", { default: false }) } },
  checkbox: { name: "checkbox", category: "control", description: "复选框。", summary: "Checkbox.", children: "none", props: { value: p("boolean", "checked"), label: p("string", "label"), onChange: p("fn", "called with the new boolean"), disabled: p("boolean", "disabled", { default: false }) } },
  radio: { name: "radio", category: "control", description: "单选组。", summary: "Radio group.", children: "none", props: { value: p("any", "selected option"), options: p("array", "strings or `{ value, label }`"), label: p("string", "group label"), onChange: p("fn", "called with the chosen option"), disabled: p("boolean", "disabled", { default: false }) } },
  select: { name: "select", category: "control", description: "下拉选择。", summary: "Dropdown select.", children: "none", props: { value: p("any", "selected option"), options: p("array", "strings, numbers or `{ value, label }`"), label: p("string", "visible label to the left"), onChange: p("fn", "called with the chosen option"), disabled: p("boolean", "disabled", { default: false }) } },
  input: { name: "input", category: "control", description: "单行输入框。", summary: "Text or number input.", children: "none", props: { value: p("string", "current text"), placeholder: p("string", "placeholder"), label: p("string", "visible label to the left"), type: p("enum", "input type", { values: ["text", "number"], default: "text" }), error: p("string", "validation error text; non-empty marks input invalid"), onChange: p("fn", "called with the text"), disabled: p("boolean", "disabled", { default: false }) } },

  /* ------------------------------------------------------- composite */
  comparison: {
    name: "comparison",
    category: "composite",
    description: "并排对比，子节点是 `item`。",
    summary: "Side-by-side comparison; children are `<item>` elements.",
    children: "nodes",
    props: {},
  },
  item: {
    name: "item",
    category: "composite",
    description: "对比里的一项。",
    summary: "One side of a comparison.",
    children: "nodes",
    props: { title: p("string", "heading"), badge: p("string", "short tag such as `更优`") },
  },
  diff: {
    name: "diff",
    category: "composite",
    description: "两段文字的增删对比，可切换原文 / 修改后。",
    summary: "Word-level diff between `before` and `after`, with tabs.",
    children: "none",
    props: {
      before: p("string", "original text"),
      after: p("string", "revised text"),
      mode: p("enum", "initial tab", { values: ["diff", "before", "after"], default: "diff" }),
    },
  },
  quiz: {
    name: "quiz",
    category: "composite",
    description: "单选题，选完即时反馈。",
    summary: "Single-choice question with instant feedback.",
    children: "none",
    props: {
      question: p("string", "the question"),
      options: p("array", "answer choices"),
      answer: p("number", "0-based index of the right answer"),
      explain: p("string", "shown after answering"),
    },
  },
  timeline: {
    name: "timeline",
    category: "composite",
    description: "竖向时间线：`events=[{ title, description }]`。",
    summary: "Vertical timeline.",
    children: "none",
    props: { events: p("array", "`[{ title, description }]`") },
  },
  statgrid: {
    name: "statgrid",
    category: "composite",
    description: "指标网格：`items=[{ value, label, delta }]`。",
    summary: "Grid of metrics.",
    children: "none",
    props: { items: p("array", "`[{ value, label, delta?, deltaTone? }]`") },
  },
};

/** 目录里所有标签名，按分类排序；解析器与画廊都用它。 */
export function catalogNames(): string[] {
  const order: ComponentCategory[] = ["layout", "container", "text", "media", "data", "control", "composite"];
  return Object.values(CATALOG).sort((a, b) => order.indexOf(a.category) - order.indexOf(b.category)).map((spec) => spec.name);
}

/** 解析器把 kebab-case 属性名（`stroke-width`）和 JSX 风格（`strokeWidth`）视为同一个属性。 */
export function attrKey(name: string): string {
  return name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
}
