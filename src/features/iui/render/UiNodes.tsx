import { Fragment, type ReactNode } from "react";
import { Markdown } from "../../../components/Markdown";
import { CATALOG, attrKey } from "../catalog";
import { UI_COMPONENTS } from "../components";
import { Badge, Box } from "../components/primitives";
import { evaluateExpression, isArrowFn, toHostFunction, type Env } from "../runtime/interp";
import type { UiNode } from "../parse";

/**
 * 解析树 → React。模型写的每个 `{expr}` 在这里求值，每个回调在这里包成普通函数
 * 交给组件；未知组件降级为 box，求值失败只记诊断、不抛错——用户永远看到「能画的
 * 那部分」。重新渲染由外层按作用域的 revision 触发，这里是无状态的。
 */

const SVG_TAGS = new Set(["svg", "g", "path", "circle", "ellipse", "rect", "line", "polyline", "polygon", "svgtext"]);
const MAX_EACH_ITEMS = 200;

function renderEach(node: Extract<UiNode, { kind: "element" }>, key: number, env: Env, diagnostics: string[]): ReactNode {
  const itemsAttr = node.attrs.items;
  let list: unknown[] = [];
  if (itemsAttr?.type === "expr") {
    try {
      const value = evaluateExpression(itemsAttr.source, env);
      if (Array.isArray(value)) list = value;
    } catch (error) {
      diagnostics.push(`each.items={${itemsAttr.source}}：${(error as Error).message}`);
      return null;
    }
  }
  if (!list.length) return null;
  if (list.length > MAX_EACH_ITEMS) {
    diagnostics.push(`each 超过上限（${MAX_EACH_ITEMS} 项），已截断`);
    list = list.slice(0, MAX_EACH_ITEMS);
  }
  const asAttr = node.attrs.as;
  const indexAttr = node.attrs.index;
  const asName = asAttr?.type === "string" && asAttr.value.trim() ? asAttr.value.trim() : "item";
  const indexName = indexAttr?.type === "string" && indexAttr.value.trim() ? indexAttr.value.trim() : "index";
  return (
    <Fragment key={key}>
      {list.map((entry, idx) => {
        const itemEnv: Env = Object.create(env);
        itemEnv[asName] = entry;
        itemEnv[indexName] = idx;
        return <Fragment key={idx}>{childNodes(node.children, itemEnv, diagnostics)}</Fragment>;
      })}
    </Fragment>
  );
}

function collapse(value: string): string {
  return value.replace(/\s+/g, " ");
}

function stringify(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (Array.isArray(value)) return value.map(stringify).join("");
  if (typeof value === "object") return "";
  return String(value);
}

/** 在求值环境里算一个 `{expr}`；失败返回空串并记一条诊断。 */
function evalText(source: string, env: Env, diagnostics: string[]): string {
  try {
    return stringify(evaluateExpression(source, env));
  } catch (error) {
    diagnostics.push(`{${source}}：${(error as Error).message}`);
    return "";
  }
}

/** Markdown 里的 `{expr}`（代码 span / 围栏之外）替换成当前值；算不出来的原样保留。 */
function interpolateMarkdown(markdown: string, env: Env, diagnostics: string[] = []): string {
  const parts = markdown.split(/(```[\s\S]*?(?:```|$)|`[^`\n]*`)/);
  return parts
    .map((part, index) =>
      index % 2
        ? part
        : part.replace(/\{([^{}\n]+)\}/g, (whole, source: string) => {
            try {
              const value = evaluateExpression(source.trim(), env);
              return value === undefined || value === null ? "" : stringify(value);
            } catch (error) {
              diagnostics.push(`{${source.trim()}}：${(error as Error).message}`);
              return whole;
            }
          }),
    )
    .join("");
}

/** 去掉公共缩进：`<md>` 子节点通常带着标签的缩进。 */
function dedent(value: string): string {
  const lines = value.replace(/^\n+/, "").replace(/\s+$/, "").split("\n");
  let common: number | null = null;
  for (const line of lines.slice(1)) {
    if (!line.trim()) continue;
    const indent = line.length - line.trimStart().length;
    common = common === null ? indent : Math.min(common, indent);
  }
  const first = lines[0]?.trimStart() ?? "";
  return [first, ...lines.slice(1).map((line) => (common ? line.slice(common) : line))].join("\n");
}

function childText(children: UiNode[], env: Env, diagnostics: string[]): ReactNode {
  const out: ReactNode[] = [];
  let buffer = "";
  const flush = () => {
    if (buffer.trim()) out.push(collapse(buffer));
    else if (buffer) out.push(" ");
    buffer = "";
  };
  for (const child of children) {
    if (child.kind === "text") buffer += child.value;
    else if (child.kind === "expr") {
      const value = evalText(child.source, env, diagnostics);
      if (value === "") continue;
      buffer += value;
    } else {
      flush();
      out.push(child.kind === "element" ? renderElement(child, out.length, env, diagnostics) : null);
    }
  }
  flush();
  return out.length === 1 ? out[0] : out;
}

function childMarkdown(children: UiNode[], env: Env, diagnostics: string[]): string {
  let text = "";
  for (const child of children) {
    if (child.kind === "text") text += child.value;
    else if (child.kind === "expr") text += evalText(child.source, env, diagnostics);
  }
  return dedent(text);
}

/**
 * `nodes` 子节点：和 MDX 一样，元素之间的文字按 Markdown 渲染（去掉公共缩进），
 * `{expr}` 先求值再送进 Markdown，所以表格单元格里可以放活值。
 */
function childNodes(children: UiNode[], env: Env, diagnostics: string[]): ReactNode {
  const out: ReactNode[] = [];
  let buffer = "";
  const flush = () => {
    const markdown = dedent(buffer);
    if (markdown.trim()) out.push(<Markdown key={`md-${out.length}`} content={markdown} />);
    buffer = "";
  };
  for (const child of children) {
    if (child.kind === "text") buffer += child.value;
    else if (child.kind === "expr") buffer += evalText(child.source, env, diagnostics);
    else {
      flush();
      out.push(renderNode(child, out.length, env, diagnostics));
    }
  }
  flush();
  return out;
}

function renderElement(node: Extract<UiNode, { kind: "element" }>, key: number, env: Env, diagnostics: string[]): ReactNode {
  if (node.name === "each") return renderEach(node, key, env, diagnostics);
  const spec = CATALOG[node.name];
  const Component = UI_COMPONENTS[node.name];
  const props: Record<string, unknown> = {};
  const svg = SVG_TAGS.has(node.name);
  for (const [rawName, attr] of Object.entries(node.attrs)) {
    // 组件 prop 保留模型写的 camelCase（`onChange`）；SVG 属性归一化成 kebab（`strokeWidth` → `stroke-width`）。
    const name = svg ? attrKey(rawName) : rawName;
    if (attr.type === "string") props[name] = attr.value;
    else if (attr.type === "boolean") props[name] = true;
    else {
      try {
        const value = evaluateExpression(attr.source, env);
        props[name] = isArrowFn(value) ? toHostFunction(value) : value;
      } catch (error) {
        diagnostics.push(`${node.name}.${name}={${attr.source}}：${(error as Error).message}`);
      }
    }
  }
  const kind = spec?.children ?? "nodes";
  const children: ReactNode =
    kind === "none"
      ? undefined
      : kind === "text"
        ? childText(node.children, env, diagnostics)
        : kind === "markdown"
          ? childMarkdown(node.children, env, diagnostics)
          : childNodes(node.children, env, diagnostics);
  if (!Component || !spec) {
    return (
      <Box key={key} data-iui-unknown={node.name} gap={8}>
        {import.meta.env.DEV ? <Badge tone="negative">未知组件 {node.name}</Badge> : null}
        {children}
      </Box>
    );
  }
  if (node.incomplete) props["data-streaming"] = "";
  return kind === "none" ? <Component key={key} {...props} /> : <Component key={key} {...props}>{children}</Component>;
}

function renderNode(node: UiNode, key: number, env: Env, diagnostics: string[]): ReactNode {
  if (node.kind === "markdown") return <Markdown key={key} content={interpolateMarkdown(node.value, env, diagnostics)} />;
  if (node.kind === "text") return <Fragment key={key}>{collapse(node.value)}</Fragment>;
  if (node.kind === "expr") return <Fragment key={key}>{evalText(node.source, env, diagnostics)}</Fragment>;
  return renderElement(node, key, env, diagnostics);
}

/** 一棵（或几棵）顶层节点。诊断数组由调用方持有，渲染过程往里追加。 */
export function UiNodes({ nodes, env, diagnostics }: { nodes: UiNode[]; env: Env; diagnostics: string[] }) {
  return <>{nodes.map((node, index) => renderNode(node, index, env, diagnostics))}</>;
}
