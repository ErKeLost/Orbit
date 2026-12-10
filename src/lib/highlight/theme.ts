import type { ThemeRegistration } from "shiki";

/**
 * Orbit 的语法配色主题。
 *
 * 这里**没有**调色板，只有 scope → CSS 变量的映射：每个颜色都指向主题里的
 * `--syntax-*`（工作区主题、明暗方案都会改写这些变量），文字默认色指向
 * `--color-content`；底色全透明，代码块真正的底座由它所在的那张卡片决定。
 *
 * 因此高亮结果与主题无关：同一份 tokenize 的产物在任何主题下都正确，换主题
 * 只是 CSS 变量变了，不需要重新跑 shiki —— 旧的 `--shiki-dark` 双调色板
 * 机制整套去掉了。
 *
 * 规则顺序有意义：宽泛的 scope 在前，具体的覆盖在后；同时避免使用裸
 * `keyword` / `variable` 这类前缀，否则 `keyword.operator.assignment`（`=`）
 * 会被当成关键字上色，`variable.language`（`this`）会被当成普通变量。
 */
const KEYWORD = [
  "keyword.control",
  "keyword.declaration",
  "keyword.other.special-method",
  "keyword.other.important",
  "keyword.operator.new",
  "keyword.operator.expression",
  "storage",
  "storage.type",
  "storage.modifier",
  "variable.language",
  "constant.language",
];

const CALLABLE = [
  "entity.name.function",
  "entity.name.function.member",
  "support.function",
  "variable.function",
  "meta.function-call.generic",
];

const STRING = [
  "string",
  "string.quoted",
  "string.template",
  "string.interpolated",
  "punctuation.definition.string",
  "constant.character.escape",
];

const TYPE = [
  "entity.name.type",
  "entity.name.class",
  "entity.name.interface",
  "entity.name.namespace",
  "support.type",
  "support.class",
  "support.interface",
  "storage.type.primitive",
];

const TAG = ["entity.name.tag", "punctuation.definition.tag"];

const NUMBER = [
  "constant.numeric",
  "constant.character",
  "constant.other",
  "support.constant",
  "keyword.other.unit",
];

const COMMENT = ["comment", "punctuation.definition.comment"];

const PROPERTY = [
  "variable.other",
  "variable.parameter",
  "support.variable",
  "meta.object-literal.key",
  "entity.name.variable.field",
  "meta.definition.variable",
];

const META = [
  "meta.decorator",
  "meta.preprocessor",
  "meta.annotation",
  "entity.name.function.decorator",
  "punctuation.definition.decorator",
];

const INVALID = ["invalid", "invalid.illegal", "invalid.deprecated"];

export const ORBIT_SYNTAX_THEME = {
  name: "orbit",
  type: "dark",
  colors: {
    // 全透明：shiki 会用 `color-mix` 之类的解析吃掉非十六进制值，
    // `#00000000` 是它唯一原样输出的「没有底色」。
    "editor.background": "#00000000",
    "editor.foreground": "var(--color-content)",
  },
  settings: [
    { settings: { foreground: "var(--color-content)" } },
    { scope: KEYWORD, settings: { foreground: "var(--syntax-keyword)" } },
    { scope: CALLABLE, settings: { foreground: "var(--syntax-callable)" } },
    { scope: STRING, settings: { foreground: "var(--syntax-string)" } },
    { scope: TYPE, settings: { foreground: "var(--syntax-type)" } },
    { scope: TAG, settings: { foreground: "var(--syntax-tag)" } },
    { scope: NUMBER, settings: { foreground: "var(--syntax-number)" } },
    { scope: COMMENT, settings: { foreground: "var(--syntax-comment)", fontStyle: "italic" } },
    { scope: PROPERTY, settings: { foreground: "var(--syntax-property)" } },
    { scope: META, settings: { foreground: "var(--syntax-meta)" } },
    { scope: INVALID, settings: { foreground: "var(--syntax-invalid)" } },
  ],
} satisfies ThemeRegistration;
