import { CATALOG } from "./catalog";

/**
 * 容错的 ```ui 解析器。
 *
 * 格式是 MDX-like：围栏里 Markdown 写文字，小写 JSX 写结构，`{expr}` 写绑定，
 * `:::js … :::` 写状态。这一层的责任只有两件：把流式到达的半成品解析成「能画的
 * 那部分」，以及把画不了的部分记成诊断而不是抛错——OpenUI 的「丢弃非法部分、
 * 渲染其余」和 OpenAI 的「自动闭合 JSX」都是这个意思。
 *
 * 它不做增量：每个 UI 块通常不到 2 KB，文本变化时整块重扫比维护检查点便宜，
 * 也不会有检查点错位的 bug。流式时上层每个 token 调一次，按帧合并。
 */

type AttrValue =
  | { type: "string"; value: string }
  | { type: "boolean"; value: true }
  | { type: "expr"; source: string };

export type UiNode =
  | {
      kind: "element";
      name: string;
      attrs: Record<string, AttrValue>;
      children: UiNode[];
      /** 流结束时仍没闭合，已被隐式闭合。 */
      incomplete?: boolean;
      /** 目录里没有的标签；渲染器降级为 box。 */
      unknown?: boolean;
    }
  | { kind: "text"; value: string }
  | { kind: "expr"; source: string }
  /** 只出现在顶层：两个 JSX 区域之间的 Markdown。 */
  | { kind: "markdown"; value: string };

type Segment = { kind: "markdown"; value: string } | { kind: "ui"; code: string; closed: boolean };

interface Diagnostic {
  message: string;
}

interface ParsedBlock {
  nodes: UiNode[];
  script: string;
  diagnostics: Diagnostic[];
  /** `false` = 流还没结束（围栏、标签或表达式被截断）。 */
  complete: boolean;
}

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})[ \t]*ui[ \t]*$/;

/** 把整段回答切成 Markdown 段和 UI 段。没闭合的 ```ui 围栏算一段（流式中）。 */
export function splitUiSource(source: string): Segment[] {
  const lines = source.split("\n");
  const out: Segment[] = [];
  let markdown: string[] = [];
  const flush = () => {
    if (markdown.length) out.push({ kind: "markdown", value: markdown.join("\n") });
    markdown = [];
  };
  let index = 0;
  while (index < lines.length) {
    const open = FENCE_OPEN.exec(lines[index]);
    if (!open) {
      markdown.push(lines[index]);
      index += 1;
      continue;
    }
    flush();
    const fence = open[1];
    const close = new RegExp(`^ {0,3}\\${fence[0]}{${fence.length},}[ \\t]*$`);
    let end = index + 1;
    while (end < lines.length && !close.test(lines[end])) end += 1;
    const closed = end < lines.length;
    out.push({ kind: "ui", code: lines.slice(index + 1, end).join("\n"), closed });
    index = closed ? end + 1 : lines.length;
  }
  flush();
  return out;
}

/* ------------------------------------------------------------- scanner */

type Item =
  | { type: "md"; value: string }
  | { type: "open"; name: string; attrs: Record<string, AttrValue>; self: boolean }
  | { type: "close"; name: string }
  | { type: "text"; value: string }
  | { type: "expr"; source: string };

interface Scan {
  items: Item[];
  complete: boolean;
  diagnostics: Diagnostic[];
}

const isNameStart = (ch: string | undefined) => ch !== undefined && /[A-Za-z]/.test(ch);
const isNameChar = (ch: string | undefined) => ch !== undefined && /[\w:-]/.test(ch);

/** 从 `start`（指向开引号）读一个字符串字面量，返回值和结束位置；没闭合返回 null。 */
function readQuoted(src: string, start: number, quote: string): { value: string; end: number } | null {
  let value = "";
  let index = start + 1;
  while (index < src.length) {
    const ch = src[index];
    if (ch === "\\") {
      const next = src[index + 1];
      value += next === "n" ? "\n" : next === "t" ? "\t" : next ?? "";
      index += 2;
      continue;
    }
    if (ch === quote) return { value, end: index + 1 };
    value += ch;
    index += 1;
  }
  return null;
}

/** 从 `start`（指向 `{`）读到配对的 `}`，返回内容和结束位置；没闭合返回 null。 */
function readBraced(src: string, start: number): { value: string; end: number } | null {
  let depth = 0;
  let index = start;
  while (index < src.length) {
    const ch = src[index];
    if (ch === '"' || ch === "'" || ch === "`") {
      const quoted = readQuoted(src, index, ch);
      if (!quoted) return null;
      index = quoted.end;
      continue;
    }
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return { value: src.slice(start + 1, index), end: index + 1 };
    }
    index += 1;
  }
  return null;
}

interface Tag {
  name: string;
  attrs: Record<string, AttrValue>;
  self: boolean;
  end: number;
}

/** 从 `start`（指向 `<`）读一个开始标签；流中被截断返回 null。 */
function readTag(src: string, start: number): Tag | null {
  let index = start + 1;
  let name = "";
  while (isNameChar(src[index])) name += src[index++];
  name = name.toLowerCase();
  const attrs: Record<string, AttrValue> = {};
  for (;;) {
    while (index < src.length && /\s/.test(src[index])) index += 1;
    if (index >= src.length) return null;
    if (src[index] === ">") return { name, attrs, self: false, end: index + 1 };
    if (src[index] === "/" && src[index + 1] === ">") return { name, attrs, self: true, end: index + 2 };
    let attr = "";
    while (isNameChar(src[index])) attr += src[index++];
    if (!attr) {
      // 不认识的字符：跳过，别让一个笔误吃掉后面整个标签。
      index += 1;
      continue;
    }
    while (index < src.length && /[ \t]/.test(src[index])) index += 1;
    if (src[index] !== "=") {
      attrs[attr] = { type: "boolean", value: true };
      continue;
    }
    index += 1;
    while (index < src.length && /[ \t]/.test(src[index])) index += 1;
    const ch = src[index];
    if (ch === '"' || ch === "'") {
      const quoted = readQuoted(src, index, ch);
      if (!quoted) return null;
      attrs[attr] = { type: "string", value: quoted.value };
      index = quoted.end;
    } else if (ch === "{") {
      const braced = readBraced(src, index);
      if (!braced) return null;
      attrs[attr] = { type: "expr", source: braced.value.trim() };
      index = braced.end;
    } else {
      let bare = "";
      while (index < src.length && !/[\s>]/.test(src[index])) bare += src[index++];
      attrs[attr] = { type: "string", value: bare };
    }
  }
}

/** 当前位置是不是「行首的 `<标签`」：只有这种 `<` 才从 Markdown 切进 JSX。 */
function lineStartsTag(src: string, index: number): boolean {
  let lineStart = index;
  while (lineStart > 0 && src[lineStart - 1] !== "\n") lineStart -= 1;
  if (src.slice(lineStart, index).trim()) return false;
  return src[index] === "<" && (isNameStart(src[index + 1]) || src[index + 1] === "/");
}

function scan(rest: string, diagnostics: Diagnostic[]): Scan {
  const items: Item[] = [];
  let index = 0;
  let depth = 0;
  let complete = true;
  // 顶层刚闭合 / 自闭合过一个元素：它后面紧跟的标签（同一行写多个元素）还是 JSX，不是 Markdown。
  let justClosed = false;
  let text = "";
  const flushText = () => {
    if (text) items.push({ type: "text", value: text });
    text = "";
  };
  while (index < rest.length) {
    const ch = rest[index];
    // Markdown 模式（depth 0 且还没进入 JSX 区域）：只有行首的 `<tag` 才切进来；
    // 例外是紧跟在刚闭合的顶层元素后面的标签，以及任意位置的 `</x>`。
    const adjacentTag = justClosed && ch === "<" && isNameStart(rest[index + 1]);
    if (depth === 0 && !lineStartsTag(rest, index) && !adjacentTag && !(ch === "<" && rest[index + 1] === "/")) {
      // 刚闭合的元素后面只跟着空白和另一个标签：这些空白不是 Markdown。
      if (justClosed) {
        const probe = /^\s*(?=<[A-Za-z])/.exec(rest.slice(index));
        if (probe) {
          index += probe[0].length;
          continue;
        }
      }
      // 找到下一个行首标签的位置，之前的都是 Markdown。
      let next = index;
      while (next < rest.length && !lineStartsTag(rest, next)) next += 1;
      items.push({ type: "md", value: rest.slice(index, next) });
      justClosed = false;
      index = next;
      continue;
    }
    if (ch === "<" && rest[index + 1] === "/") {
      let cursor = index + 2;
      let name = "";
      while (isNameChar(rest[cursor])) name += rest[cursor++];
      while (cursor < rest.length && /\s/.test(rest[cursor])) cursor += 1;
      if (rest[cursor] !== ">") {
        complete = false;
        break;
      }
      flushText();
      items.push({ type: "close", name: name.toLowerCase() });
      index = cursor + 1;
      depth = Math.max(0, depth - 1);
      justClosed = depth === 0;
      continue;
    }
    if (ch === "<" && isNameStart(rest[index + 1])) {
      const tag = readTag(rest, index);
      if (!tag) {
        complete = false;
        break;
      }
      flushText();
      items.push({ type: "open", name: tag.name, attrs: tag.attrs, self: tag.self });
      justClosed = tag.self && depth === 0;
      if (!tag.self) depth += 1;
      index = tag.end;
      continue;
    }
    if (ch === "{" && depth > 0) {
      const braced = readBraced(rest, index);
      if (!braced) {
        complete = false;
        break;
      }
      flushText();
      items.push({ type: "expr", source: braced.value.trim() });
      index = braced.end;
      continue;
    }
    // 普通文字：吃到下一个 `<标签`、`</` 或 `{`（JSX 内）。
    let next = index + 1;
    while (next < rest.length) {
      const c = rest[next];
      if (c === "<" && (isNameStart(rest[next + 1]) || rest[next + 1] === "/")) break;
      if (c === "{" && depth > 0) break;
      next += 1;
    }
    text += rest.slice(index, next);
    index = next;
  }
  flushText();
  if (depth > 0) complete = false;
  return { items, complete, diagnostics };
}

/* ----------------------------------------------------------- tree building */

function buildTree(items: Item[], diagnostics: Diagnostic[]): UiNode[] {
  const root: UiNode[] = [];
  const stack: { name: string; node: Extract<UiNode, { kind: "element" }> }[] = [];
  const current = () => (stack.length ? stack[stack.length - 1].node.children : root);
  const push = (node: UiNode) => {
    const list = current();
    const last = list[list.length - 1];
    if (node.kind === "text" && last?.kind === "text") last.value += node.value;
    else if (node.kind === "markdown" && last?.kind === "markdown") last.value += node.value;
    else list.push(node);
  };
  const unknown = new Set<string>();
  for (const item of items) {
    switch (item.type) {
      case "md":
        if (item.value.trim()) push({ kind: "markdown", value: item.value });
        break;
      case "text":
        if (item.value.trim()) push({ kind: "text", value: item.value });
        break;
      case "expr":
        if (item.source) push({ kind: "expr", source: item.source });
        break;
      case "open": {
        if (!CATALOG[item.name]) unknown.add(item.name);
        const node: Extract<UiNode, { kind: "element" }> = {
          kind: "element",
          name: item.name,
          attrs: item.attrs,
          children: [],
          unknown: !CATALOG[item.name],
        };
        push(node);
        if (!item.self) stack.push({ name: item.name, node });
        break;
      }
      case "close": {
        const match = stack.findIndex((entry) => entry.name === item.name);
        if (match < 0) {
          diagnostics.push({ message: `多余的闭合标签 </${item.name}>` });
          break;
        }
        // 中间没闭合的元素被这个闭合标签一起带上（隐式闭合）。
        for (let i = stack.length - 1; i >= match; i -= 1) stack[i].node.incomplete = i !== match;
        stack.length = match;
        break;
      }
    }
  }
  for (const entry of stack) entry.node.incomplete = true;
  if (unknown.size) diagnostics.push({ message: `未知组件：${[...unknown].join("、")}，已降级为 box` });
  return root;
}

const JS_BLOCK = /(^|\n)[ \t]*:::js[^\n]*\n([\s\S]*?)(?:\n[ \t]*:::[ \t]*(?=\n|$)|$)/g;

/** 解析一个 ```ui 围栏的内部。 */
export function parseUiBlock(code: string): ParsedBlock {
  const diagnostics: Diagnostic[] = [];
  let script = "";
  const rest = code.replace(JS_BLOCK, (_match, lead: string, body: string) => {
    script += `${body.trim()}\n`;
    return lead;
  });
  const scanned = scan(rest, diagnostics);
  return { nodes: buildTree(scanned.items, diagnostics), script, diagnostics, complete: scanned.complete };
}
