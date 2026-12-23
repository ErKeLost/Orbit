/**
 * 模型写的表达式在哪跑：一个不接受宿主函数、不碰原型链的解释器。
 *
 * 安全靠构造而不是靠过滤——这里没有 `new Function`，没有 `eval`，模型拿不到任何
 * 宿主对象的引用；数组 / 字符串 / 数字的方法全是下面手写的包装，参数和返回值
 * 都经过解释器自己。所以 OpenAI 文章里「运行时可能把数据送出去」的那一类风险
 * 在这一层不存在：没有网络、没有存储、没有 Tauri API，只有纯计算。
 *
 * 支持的语法是「表达式」：字面量、数组 / 对象字面量、成员与下标、调用、算术与比较、
 * 三元、`&& || ??`、单表达式箭头函数、模板字符串。不支持语句、赋值、`new`、`this`。
 */

export class InterpError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InterpError";
  }
}

export type Value = unknown;
export type Env = Record<string, Value>;

/* ------------------------------------------------------------------ AST */

export type Ast =
  | { k: "num"; v: number }
  | { k: "str"; v: string }
  | { k: "bool"; v: boolean }
  | { k: "null" }
  | { k: "undefined" }
  | { k: "tpl"; parts: (string | Ast)[] }
  | { k: "arr"; items: Ast[] }
  | { k: "obj"; entries: [string, Ast][] }
  | { k: "ident"; name: string }
  | { k: "member"; obj: Ast; name: string; optional: boolean }
  | { k: "index"; obj: Ast; key: Ast }
  | { k: "call"; callee: Ast; args: Ast[] }
  | { k: "unary"; op: "-" | "+" | "!"; arg: Ast }
  | { k: "binary"; op: string; left: Ast; right: Ast }
  | { k: "logical"; op: "&&" | "||" | "??"; left: Ast; right: Ast }
  | { k: "cond"; test: Ast; yes: Ast; no: Ast }
  | { k: "arrow"; params: string[]; body: Ast }
  | { k: "regex"; source: string; flags: string };

/** 解释器里的函数值：一个带闭包的箭头函数。渲染器把它包成普通函数交给组件。 */
interface ArrowFn {
  readonly __fn: true;
  readonly params: readonly string[];
  readonly body: Ast;
  readonly closure: Env;
}

export const isArrowFn = (value: Value): value is ArrowFn =>
  typeof value === "object" && value !== null && (value as { __fn?: unknown }).__fn === true;

/* ------------------------------------------------------------------ lexer */

type Tok =
  | { t: "num"; v: number }
  | { t: "str"; v: string }
  | { t: "ident"; v: string }
  | { t: "punc"; v: string }
  | { t: "tpl"; parts: string[] }
  | { t: "regex"; v: RegExp };

/** 报错时描述一个 token。 */
const show = (tok: Tok | undefined): string =>
  tok === undefined ? "结束" : tok.t === "tpl" ? "模板字符串" : tok.t === "regex" ? "正则表达式" : String(tok.v);

/** 标识符允许 Unicode（中文变量名、中文对象键），和 JS 一致。 */
const IDENT_START = /[\p{ID_Start}_$]/u;
const IDENT = /[\p{ID_Start}_$][\p{ID_Continue}$\u200C\u200D]*/u;

/** `/` 在这些 token 之后是正则的开始，其余情况是除号。没有语句，所以不用考虑 `if (x)` 这类例外。 */
function regexAllowed(toks: Tok[]): boolean {
  const previous = toks[toks.length - 1];
  if (!previous) return true;
  if (previous.t !== "punc") return false;
  return previous.v !== ")" && previous.v !== "]" && previous.v !== "}";
}

/** 从 `start`（指向开头的 `/`）读一个正则字面量。 */
function readRegexLiteral(src: string, start: number): { re: RegExp; end: number } {
  let index = start + 1;
  let inClass = false;
  let body = "";
  for (;;) {
    if (index >= src.length) throw new InterpError("正则表达式没有闭合");
    const ch = src[index];
    if (ch === "\\") {
      body += ch + (src[index + 1] ?? "");
      index += 2;
      continue;
    }
    if (ch === "\n") throw new InterpError("正则表达式不能跨行");
    if (ch === "[") inClass = true;
    else if (ch === "]") inClass = false;
    else if (ch === "/" && !inClass) break;
    body += ch;
    index += 1;
  }
  const flags = /^[a-z]*/.exec(src.slice(index + 1))?.[0] ?? "";
  try {
    return { re: new RegExp(body, flags), end: index + 1 + flags.length };
  } catch (error) {
    throw new InterpError(`无效的正则：${(error as Error).message}`);
  }
}

const PUNCT3 = ["===", "!=="];
const PUNCT2 = ["==", "!=", "<=", ">=", "&&", "||", "??", "=>", "?."];
const PUNCT1 = new Set("()[]{},:.?+-*/%<>!".split(""));

function readStringLiteral(src: string, start: number, quote: string): { value: string; end: number } {
  let value = "";
  let index = start + 1;
  for (;;) {
    if (index >= src.length) throw new InterpError("字符串没有闭合");
    const ch = src[index];
    if (ch === quote) return { value, end: index + 1 };
    if (ch === "\\") {
      const next = src[index + 1];
      if (next === "u") {
        value += String.fromCharCode(Number.parseInt(src.slice(index + 2, index + 6), 16));
        index += 6;
        continue;
      }
      value += next === "n" ? "\n" : next === "t" ? "\t" : next ?? "";
      index += 2;
      continue;
    }
    if (ch === "$" && src[index + 1] === "{" && quote === "`") {
      let depth = 1;
      let cursor = index + 2;
      while (cursor < src.length && depth > 0) {
        if (src[cursor] === "{") depth += 1;
        else if (src[cursor] === "}") depth -= 1;
        cursor += 1;
      }
      if (depth !== 0) throw new InterpError("模板字符串没有闭合");
      value += `\u0000${src.slice(index + 2, cursor - 1)}\u0000`;
      index = cursor;
      continue;
    }
    value += ch;
    index += 1;
  }
}

function lex(src: string): Tok[] {
  const toks: Tok[] = [];
  let index = 0;
  while (index < src.length) {
    const ch = src[index];
    if (/\s/.test(ch)) {
      index += 1;
      continue;
    }
    if (/[0-9]/.test(ch) || (ch === "." && /[0-9]/.test(src[index + 1] ?? ""))) {
      const match = /^(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?/i.exec(src.slice(index));
      if (!match) throw new InterpError(`无法解析数字：${src.slice(index, index + 8)}`);
      toks.push({ t: "num", v: Number(match[0]) });
      index += match[0].length;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      const { value, end } = readStringLiteral(src, index, ch);
      if (ch === "`") {
        const parts = value.split("\u0000");
        toks.push({ t: "tpl", parts });
      } else toks.push({ t: "str", v: value });
      index = end;
      continue;
    }
    if (IDENT_START.test(ch)) {
      const match = IDENT.exec(src.slice(index));
      if (!match) throw new InterpError("无法解析标识符");
      toks.push({ t: "ident", v: match[0] });
      index += match[0].length;
      continue;
    }
    if (ch === "/" && regexAllowed(toks)) {
      const literal = readRegexLiteral(src, index);
      toks.push({ t: "regex", v: literal.re });
      index = literal.end;
      continue;
    }
    const three = src.slice(index, index + 3);
    const two = src.slice(index, index + 2);
    if (PUNCT3.includes(three)) {
      toks.push({ t: "punc", v: three });
      index += 3;
    } else if (PUNCT2.includes(two)) {
      toks.push({ t: "punc", v: two });
      index += 2;
    } else if (PUNCT1.has(ch)) {
      toks.push({ t: "punc", v: ch });
      index += 1;
    } else throw new InterpError(`不认识的字符 ${JSON.stringify(ch)}`);
  }
  return toks;
}

/* ----------------------------------------------------------------- parser */

const PRECEDENCE: Record<string, number> = {
  "??": 1,
  "||": 2,
  "&&": 3,
  "==": 4,
  "!=": 4,
  "===": 4,
  "!==": 4,
  "<": 5,
  "<=": 5,
  ">": 5,
  ">=": 5,
  "+": 6,
  "-": 6,
  "*": 7,
  "/": 7,
  "%": 7,
};

function parseTokens(toks: Tok[]): Ast {
  let position = 0;
  const peek = () => toks[position];
  const puncAt = (offset: number, v: string) => {
    const tok = toks[position + offset];
    return tok?.t === "punc" && tok.v === v;
  };
  const at = (v: string) => puncAt(0, v);
  const eat = (v: string) => {
    if (!at(v)) return false;
    position += 1;
    return true;
  };
  const expect = (v: string) => {
    if (!eat(v)) throw new InterpError(`期待 ${v}，实际是 ${show(peek())}`);
  };
  const ident = () => {
    const tok = peek();
    if (tok?.t !== "ident") throw new InterpError(`期待标识符，实际是 ${show(tok)}`);
    position += 1;
    return tok.v;
  };
  /** 找到与当前位置 `(` 配对的 `)` 的下标。 */
  const matchParen = () => {
    let depth = 0;
    for (let i = position; i < toks.length; i += 1) {
      if (toks[i].t === "punc" && (toks[i] as { v: string }).v === "(") depth += 1;
      if (toks[i].t === "punc" && (toks[i] as { v: string }).v === ")") {
        depth -= 1;
        if (depth === 0) return i;
      }
    }
    return -1;
  };

  function parseExpr(min: number): Ast {
    let left = parseUnary();
    for (;;) {
      if (at("?") && min <= 1) {
        position += 1;
        const yes = parseExpr(1);
        expect(":");
        const no = parseExpr(1);
        left = { k: "cond", test: left, yes, no };
        continue;
      }
      const tok = peek();
      if (tok?.t !== "punc") break;
      const prec = PRECEDENCE[tok.v];
      if (prec === undefined || prec < min) break;
      position += 1;
      const right = parseExpr(prec + 1);
      left = tok.v === "&&" || tok.v === "||" || tok.v === "??" ? { k: "logical", op: tok.v, left, right } : { k: "binary", op: tok.v, left, right };
    }
    return left;
  }

  function parseUnary(): Ast {
    const tok = peek();
    if (tok?.t === "punc" && (tok.v === "-" || tok.v === "+" || tok.v === "!")) {
      position += 1;
      return { k: "unary", op: tok.v, arg: parseUnary() };
    }
    return parsePostfix();
  }

  function parsePostfix(): Ast {
    let node = parsePrimary();
    for (;;) {
      if (eat(".")) node = { k: "member", obj: node, name: ident(), optional: false };
      else if (eat("?.")) node = { k: "member", obj: node, name: ident(), optional: true };
      else if (eat("[")) {
        const key = parseExpr(1);
        expect("]");
        node = { k: "index", obj: node, key };
      } else if (at("(")) {
        position += 1;
        const args: Ast[] = [];
        while (!at(")")) {
          args.push(parseExpr(1));
          if (!eat(",")) break;
        }
        expect(")");
        node = { k: "call", callee: node, args };
      } else break;
    }
    return node;
  }

  function parsePrimary(): Ast {
    const tok = peek();
    if (!tok) throw new InterpError("表达式意外结束");
    if (tok.t === "num") {
      position += 1;
      return { k: "num", v: tok.v };
    }
    if (tok.t === "str") {
      position += 1;
      return { k: "str", v: tok.v };
    }
    if (tok.t === "regex") {
      position += 1;
      return { k: "regex", source: tok.v.source, flags: tok.v.flags };
    }
    if (tok.t === "tpl") {
      position += 1;
      const parts: (string | Ast)[] = [];
      for (let i = 0; i < tok.parts.length; i += 1) parts.push(i % 2 ? parseExpression(tok.parts[i]) : tok.parts[i]);
      return { k: "tpl", parts };
    }
    if (tok.t === "ident") {
      if (puncAt(1, "=>")) {
        position += 2;
        return { k: "arrow", params: [tok.v], body: parseExpr(1) };
      }
      position += 1;
      if (tok.v === "true") return { k: "bool", v: true };
      if (tok.v === "false") return { k: "bool", v: false };
      if (tok.v === "null") return { k: "null" };
      if (tok.v === "undefined") return { k: "undefined" };
      return { k: "ident", name: tok.v };
    }
    if (at("(")) {
      const close = matchParen();
      if (close < 0) throw new InterpError("括号没有闭合");
      if (toks[close + 1]?.t === "punc" && (toks[close + 1] as { v: string }).v === "=>") {
        const params = toks
          .slice(position + 1, close)
          .filter((entry) => !(entry.t === "punc" && entry.v === ","))
          .map((entry) => {
            if (entry.t !== "ident") throw new InterpError("箭头函数参数只能是标识符");
            return entry.v;
          });
        position = close + 2;
        return { k: "arrow", params, body: parseExpr(1) };
      }
      position += 1;
      const inner = parseExpr(1);
      expect(")");
      return inner;
    }
    if (at("[")) {
      position += 1;
      const items: Ast[] = [];
      while (!at("]")) {
        items.push(parseExpr(1));
        if (!eat(",")) break;
      }
      expect("]");
      return { k: "arr", items };
    }
    if (at("{")) {
      position += 1;
      const entries: [string, Ast][] = [];
      while (!at("}")) {
        {
          const keyTok = peek();
          if (keyTok?.t === "ident") {
            position += 1;
            expect(":");
            entries.push([keyTok.v, parseExpr(1)]);
          } else if (keyTok?.t === "str") {
            position += 1;
            expect(":");
            entries.push([keyTok.v, parseExpr(1)]);
          } else if (at("[")) {
            position += 1;
            const key = parseExpr(1);
            expect("]");
            expect(":");
            entries.push([String(evaluate(key, {}, DEFAULT_BUDGET())), parseExpr(1)]);
          } else throw new InterpError("对象键只能是标识符或字符串");
        }
        if (!eat(",")) break;
      }
      expect("}");
      return { k: "obj", entries };
    }
    throw new InterpError(`不认识的 ${show(tok)}`);
  }

  const ast = parseExpr(1);
  if (position < toks.length) throw new InterpError(`多余的 ${show(toks[position])}`);
  return ast;
}

const astCache = new Map<string, Ast>();

/** 解析一段表达式；按源码缓存，流式重算时不重复解析。 */
export function parseExpression(source: string): Ast {
  const cached = astCache.get(source);
  if (cached) return cached;
  const ast = parseTokens(lex(source));
  if (astCache.size > 4096) astCache.clear();
  astCache.set(source, ast);
  return ast;
}

/* -------------------------------------------------------------- evaluator */

const BLOCKED = new Set([
  "__proto__",
  "constructor",
  "prototype",
  "Function",
  "eval",
  "window",
  "globalThis",
  "self",
  "process",
  "require",
  "fetch",
  "XMLHttpRequest",
  "WebSocket",
  "import",
  "document",
  "localStorage",
  "sessionStorage",
  "setTimeout",
  "setInterval",
  "this",
]);

/** Math 的每个成员都是 HostFn：参数是数组，不是位置参数。 */
const unary = <T extends (value: number) => number>(fn: T) => (args: Value[]) => fn(numeric(args[0], "Math"));
const MATH = Object.freeze({
  abs: unary(Math.abs),
  ceil: unary(Math.ceil),
  floor: unary(Math.floor),
  round: unary(Math.round),
  trunc: unary(Math.trunc),
  sign: unary(Math.sign),
  sqrt: unary(Math.sqrt),
  log: unary(Math.log),
  exp: unary(Math.exp),
  pow: (args: Value[]) => Math.pow(numeric(args[0], "pow"), numeric(args[1], "pow")),
  max: (args: Value[]) => Math.max(...args.map((value) => numeric(value, "max"))),
  min: (args: Value[]) => Math.min(...args.map((value) => numeric(value, "min"))),
  random: () => Math.random(),
  PI: Math.PI,
  E: Math.E,
});

/** 可调用的内置：`Number("28")` 能用，`Number.isInteger` 也能用。 */
function callable(fn: HostFn, props: Record<string, Value>): HostFn {
  return Object.assign(fn, props);
}
const PARSE_INT: HostFn = (args) => Number.parseInt(toStringValue(args[0]), args[1] === undefined ? undefined : numeric(args[1], "radix"));
const PARSE_FLOAT: HostFn = (args) => Number.parseFloat(toStringValue(args[0]));
const NUMBER_FN = callable((args) => Number(args.length === 0 || args[0] === undefined ? 0 : args[0]), {
  isFinite: (args: Value[]) => Number.isFinite(args[0]),
  isInteger: (args: Value[]) => Number.isInteger(args[0]),
  isNaN: (args: Value[]) => Number.isNaN(args[0]),
  parseInt: PARSE_INT,
  parseFloat: PARSE_FLOAT,
  MAX_SAFE_INTEGER: Number.MAX_SAFE_INTEGER,
  EPSILON: Number.EPSILON,
});
const STRING_FN = callable((args) => toStringValue(args[0]), {
  fromCharCode: (args: Value[]) => String.fromCharCode(...args.map((value) => numeric(value, "fromCharCode"))),
});
const BOOLEAN_FN: HostFn = (args) => truthy(args[0]);
const ARRAY_FN = callable((args) => (args.length === 1 && typeof args[0] === "number" ? Array.from({ length: args[0] }) : args), {
  isArray: (args: Value[]) => Array.isArray(args[0]),
});
const OBJECT_FN = Object.freeze({
  keys: (args: Value[]) => (isPlainObject(args[0]) ? Object.keys(args[0]) : []),
  values: (args: Value[]) => (isPlainObject(args[0]) ? Object.values(args[0]) : []),
  entries: (args: Value[]) => (isPlainObject(args[0]) ? Object.entries(args[0]).map(([key, value]) => [key, value]) : []),
  assign: (args: Value[]) => Object.assign({}, ...(args.filter(isPlainObject) as Record<string, Value>[])),
});
/** 内置函数对象：成员读取时放行它们自己的属性。 */
const BUILTIN_FNS = new Set<unknown>([NUMBER_FN, STRING_FN, BOOLEAN_FN, ARRAY_FN]);
const CURRENCY_SYMBOLS: Record<string, string> = {
  CNY: "¥",
  RMB: "¥",
  JPY: "¥",
  USD: "$",
  EUR: "€",
  GBP: "£",
  HKD: "HK$",
  TWD: "NT$",
  KRW: "₩",
};

function formatNumberValue(raw: Value, rawDigits?: Value): string {
  const n = numeric(raw, "fmtNumber");
  if (!Number.isFinite(n)) return "—";
  const digits = rawDigits === undefined ? undefined : Math.max(0, Math.min(8, Math.round(numeric(rawDigits, "digits"))));
  return new Intl.NumberFormat(
    "en-US",
    digits === undefined ? { maximumFractionDigits: 2 } : { minimumFractionDigits: digits, maximumFractionDigits: digits },
  ).format(n);
}

const FMT_NUMBER: HostFn = (args) => formatNumberValue(args[0], args[1]);
const FMT_CURRENCY: HostFn = (args) => {
  const n = numeric(args[0], "fmtCurrency");
  if (!Number.isFinite(n)) return "—";
  const unit = args[1] === undefined ? "CNY" : toStringValue(args[1]).trim() || "CNY";
  const digits = args[2] === undefined ? 0 : Math.max(0, Math.min(4, Math.round(numeric(args[2], "digits"))));
  const symbol = CURRENCY_SYMBOLS[unit.toUpperCase()] ?? unit;
  const sign = n < 0 ? "−" : "";
  const formatted = formatNumberValue(Math.abs(n), digits);
  return `${sign}${symbol}${formatted}`;
};
const FMT_PERCENT: HostFn = (args) => {
  const n = numeric(args[0], "fmtPercent");
  if (!Number.isFinite(n)) return "—";
  const digits = args[1] === undefined ? 0 : Math.max(0, Math.min(4, Math.round(numeric(args[1], "digits"))));
  return `${formatNumberValue(n * 100, digits)}%`;
};

const BUILTINS: Env = Object.freeze({
  Math: MATH,
  Infinity,
  NaN,
  undefined,
  Number: NUMBER_FN,
  String: STRING_FN,
  Boolean: BOOLEAN_FN,
  Array: ARRAY_FN,
  Object: OBJECT_FN,
  parseInt: PARSE_INT,
  parseFloat: PARSE_FLOAT,
  isNaN: (args: Value[]) => Number.isNaN(Number(args[0])),
  isFinite: (args: Value[]) => Number.isFinite(Number(args[0])),
  fmtNumber: FMT_NUMBER,
  fmtCurrency: FMT_CURRENCY,
  fmtPercent: FMT_PERCENT,
});

interface Budget {
  steps: number;
  depth: number;
}

const DEFAULT_BUDGET = (): Budget => ({ steps: 60_000, depth: 0 });
const MAX_DEPTH = 96;

type HostFn = (args: Value[]) => Value;
interface BoundMethod {
  readonly method: string;
  readonly receiver: Value;
}

const isBound = (value: Value): value is BoundMethod =>
  typeof value === "object" && value !== null && typeof (value as BoundMethod).method === "string" && "receiver" in (value as BoundMethod);

const isPlainObject = (value: Value): value is Record<string, Value> =>
  typeof value === "object" && value !== null && !Array.isArray(value) && !(value instanceof RegExp) && !isArrowFn(value) && !isBound(value);

/** 字符串方法的 `from` / `sep` 参数：正则原样用，其余转字符串。 */
const toRegExpOrString = (value: Value): string | RegExp => (value instanceof RegExp ? value : toStringValue(value));
/** 正则相关操作只接受有限长度的输入：模型写的正则无法在运行前判断会不会回溯爆炸，先卡住输入规模。 */
const REGEX_INPUT_LIMIT = 100_000;
function regexInput(value: Value, what: string): string {
  const text = toStringValue(value);
  if (text.length > REGEX_INPUT_LIMIT) throw new InterpError(`${what}：字符串太长，不能对它用正则`);
  return text;
}
const REGEXP_METHODS = new Map<string, HostFn>([
  ["test", ([re, s]) => (re as RegExp).test(regexInput(s, "test"))],
  ["exec", ([re, s]) => {
    const match = (re as RegExp).exec(regexInput(s, "exec"));
    return match === null ? null : [...match];
  }],
]);

function toStringValue(value: Value): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(toStringValue).join(",");
  return String(value);
}

function numeric(value: Value, what: string): number {
  if (typeof value === "number") return value;
  if (typeof value === "string" && value.trim() !== "" && !Number.isNaN(Number(value))) return Number(value);
  throw new InterpError(`${what} 需要数字，得到 ${toStringValue(value) || String(value)}`);
}

const STRING_METHODS = new Map<string, HostFn>([
  ["toUpperCase", ([s]) => toStringValue(s).toUpperCase()],
  ["toLowerCase", ([s]) => toStringValue(s).toLowerCase()],
  ["trim", ([s]) => toStringValue(s).trim()],
  ["split", ([s, sep]) => toStringValue(s).split(sep instanceof RegExp ? sep : toStringValue(sep))],
  ["slice", ([s, a, b]) => toStringValue(s).slice(a === undefined ? undefined : numeric(a, "slice"), b === undefined ? undefined : numeric(b, "slice"))],
  ["substring", ([s, a, b]) => toStringValue(s).substring(a === undefined ? 0 : numeric(a, "substring"), b === undefined ? undefined : numeric(b, "substring"))],
  ["indexOf", ([s, needle]) => toStringValue(s).indexOf(toStringValue(needle))],
  ["includes", ([s, needle]) => toStringValue(s).includes(toStringValue(needle))],
  ["startsWith", ([s, needle]) => toStringValue(s).startsWith(toStringValue(needle))],
  ["endsWith", ([s, needle]) => toStringValue(s).endsWith(toStringValue(needle))],
  ["replace", ([s, from, to]) => toStringValue(s).replace(toRegExpOrString(from), toStringValue(to))],
  ["replaceAll", ([s, from, to]) => toStringValue(s).replaceAll(toRegExpOrString(from), toStringValue(to))],
  ["match", ([s, re]) => {
    const found = regexInput(s, "match").match(toRegExpOrString(re));
    return found === null ? null : [...found];
  }],
  ["search", ([s, re]) => regexInput(s, "search").search(toRegExpOrString(re))],
  ["padStart", ([s, len, pad]) => toStringValue(s).padStart(numeric(len, "padStart"), pad === undefined ? " " : toStringValue(pad))],
  ["padEnd", ([s, len, pad]) => toStringValue(s).padEnd(numeric(len, "padEnd"), pad === undefined ? " " : toStringValue(pad))],
  ["repeat", ([s, n]) => toStringValue(s).repeat(numeric(n, "repeat"))],
  ["charAt", ([s, i]) => toStringValue(s).charAt(numeric(i, "charAt"))],
  ["concat", ([s, ...rest]) => toStringValue(s) + rest.map(toStringValue).join("")],
]);

const NUMBER_METHODS = new Map<string, HostFn>([
  ["toFixed", (args) => numeric(args[0], "toFixed").toFixed(args[1] === undefined ? 0 : numeric(args[1], "digits"))],
  ["toPrecision", (args) => numeric(args[0], "toPrecision").toPrecision(args[1] === undefined ? undefined : numeric(args[1], "digits"))],
  ["toString", (args) => numeric(args[0], "toString").toString(args[1] === undefined ? 10 : numeric(args[1], "radix"))],
  ["toLocaleString", (args) => numeric(args[0], "toLocaleString").toLocaleString()],
]);

function callback(args: Value[], what: string): ArrowFn {
  const fn = args[0];
  if (!isArrowFn(fn)) throw new InterpError(`${what} 的第一个参数需要是函数`);
  return fn;
}

const ARRAY_METHODS = new Map<string, HostFn>([
  ["map", ([arr, ...args]) => (arr as Value[]).map((item, index, all) => callFunction(callback(args, "map"), [item, index, all]))],
  ["filter", ([arr, ...args]) => (arr as Value[]).filter((item, index, all) => truthy(callFunction(callback(args, "filter"), [item, index, all])))],
  ["reduce", ([arr, ...args]) => {
    const list = arr as Value[];
    const fn = callback(args, "reduce");
    let index = 0;
    let acc: Value = args.length > 1 ? args[1] : list[index++];
    for (; index < list.length; index += 1) acc = callFunction(fn, [acc, list[index], index, list]);
    return acc;
  }],
  ["join", ([arr, sep]) => (arr as Value[]).map(toStringValue).join(sep === undefined ? "," : toStringValue(sep))],
  ["slice", ([arr, a, b]) => (arr as Value[]).slice(a === undefined ? undefined : numeric(a, "slice"), b === undefined ? undefined : numeric(b, "slice"))],
  ["concat", ([arr, ...rest]) => (arr as Value[]).concat(...rest.map((item) => (Array.isArray(item) ? item : [item])))],
  ["includes", ([arr, needle]) => (arr as Value[]).some((item) => item === needle)],
  ["indexOf", ([arr, needle]) => (arr as Value[]).indexOf(needle)],
  ["find", ([arr, ...args]) => (arr as Value[]).find((item, index, all) => truthy(callFunction(callback(args, "find"), [item, index, all])))],
  ["findIndex", ([arr, ...args]) => (arr as Value[]).findIndex((item, index, all) => truthy(callFunction(callback(args, "findIndex"), [item, index, all])))],
  ["forEach", ([arr, ...args]) => {
    const fn = callback(args, "forEach");
    (arr as Value[]).forEach((item, index, all) => callFunction(fn, [item, index, all]));
    return undefined;
  }],
  ["some", ([arr, ...args]) => (arr as Value[]).some((item, index, all) => truthy(callFunction(callback(args, "some"), [item, index, all])))],
  ["every", ([arr, ...args]) => (arr as Value[]).every((item, index, all) => truthy(callFunction(callback(args, "every"), [item, index, all])))],
  ["sort", ([arr, ...args]) => {
    const copy = [...(arr as Value[])];
    if (args.length && isArrowFn(args[0])) copy.sort((a, b) => numeric(callFunction(args[0] as ArrowFn, [a, b]), "sort 返回值"));
    else copy.sort((a, b) => (toStringValue(a) < toStringValue(b) ? -1 : toStringValue(a) > toStringValue(b) ? 1 : 0));
    return copy;
  }],
  ["reverse", ([arr]) => [...(arr as Value[])].reverse()],
  ["flat", ([arr, depth]) => (arr as Value[]).flat(depth === undefined ? 1 : numeric(depth, "depth"))],
  ["flatMap", ([arr, ...args]) => (arr as Value[]).flatMap((item, index, all) => {
    const mapped = callFunction(callback(args, "flatMap"), [item, index, all]);
    return Array.isArray(mapped) ? mapped : [mapped];
  })],
  ["at", ([arr, index]) => (arr as Value[]).at(numeric(index, "at"))],
]);

function truthy(value: Value): boolean {
  return Boolean(value);
}

/** 沿原型链查找：箭头函数的环境以闭包为原型。 */
function lookupEnv(env: Env, name: string): { found: boolean; value: Value } {
  let scope: Env | null = env;
  while (scope) {
    if (Object.prototype.hasOwnProperty.call(scope, name)) return { found: true, value: scope[name] };
    scope = Object.getPrototypeOf(scope) as Env | null;
  }
  return { found: false, value: undefined };
}

function getMember(obj: Value, name: string, optional: boolean): Value {
  if (name === "length") {
    if (typeof obj === "string" || Array.isArray(obj)) return obj.length;
  }
  if (obj === null || obj === undefined) {
    if (optional) return undefined;
    throw new InterpError(`无法读取 ${name}：值为 ${String(obj)}`);
  }
  if (BLOCKED.has(name)) throw new InterpError(`${name} 不可用`);
  const bound = (method: string): BoundMethod => ({ method, receiver: obj });
  if (typeof obj === "string") {
    if (STRING_METHODS.has(name)) return bound(name);
    throw new InterpError(`字符串没有 ${name}`);
  }
  if (typeof obj === "number") {
    if (NUMBER_METHODS.has(name)) return bound(name);
    throw new InterpError(`数字没有 ${name}`);
  }
  if (Array.isArray(obj)) {
    if (ARRAY_METHODS.has(name)) return bound(name);
    if (/^\d+$/.test(name)) return obj[Number(name)];
    throw new InterpError(`数组没有 ${name}`);
  }
  if (typeof obj === "boolean") {
    if (name === "toString") return bound("toString");
    throw new InterpError(`布尔值没有 ${name}`);
  }
  if (obj instanceof RegExp) {
    if (["source", "flags", "global", "ignoreCase", "multiline"].includes(name)) return (obj as unknown as Record<string, Value>)[name];
    if (REGEXP_METHODS.has(name)) return bound(name);
    throw new InterpError(`正则没有 ${name}`);
  }
  if (MATH === obj || obj === OBJECT_FN || BUILTIN_FNS.has(obj)) {
    if (Object.prototype.hasOwnProperty.call(obj, name)) return (obj as Record<string, Value>)[name];
    throw new InterpError(`${name} 不存在`);
  }
  if (isPlainObject(obj)) {
    if (Object.prototype.hasOwnProperty.call(obj, name)) return obj[name];
    return undefined;
  }
  throw new InterpError(`无法读取 ${String(obj)} 的 ${name}`);
}

/** 调用一个解释器函数（箭头函数、内置函数或方法包装）。 */
export function callFunction(fn: Value, args: Value[], budget: Budget = DEFAULT_BUDGET()): Value {
  budget.steps -= 1;
  if (budget.steps < 0) throw new InterpError("计算步数超限");
  if (isArrowFn(fn)) {
    if (budget.depth > MAX_DEPTH) throw new InterpError("调用嵌套过深");
    const env: Env = Object.create(fn.closure);
    fn.params.forEach((param, index) => {
      env[param] = args[index];
    });
    budget.depth += 1;
    try {
      return evaluate(fn.body, env, budget);
    } finally {
      budget.depth -= 1;
    }
  }
  if (typeof fn === "function") {
    // 宿主函数里的原生异常（比如 replaceAll 用了不带 g 的正则）也包成 InterpError，渲染层只认这一种。
    try {
      return (fn as HostFn)(args);
    } catch (error) {
      if (error instanceof InterpError) throw error;
      throw new InterpError(String((error as Error)?.message ?? error));
    }
  }
  if (isBound(fn)) {
    if (fn.method === "toString" && typeof fn.receiver === "boolean") return String(fn.receiver);
    const table =
      typeof fn.receiver === "string" ? STRING_METHODS : typeof fn.receiver === "number" ? NUMBER_METHODS : fn.receiver instanceof RegExp ? REGEXP_METHODS : ARRAY_METHODS;
    const host = table.get(fn.method);
    if (!host) throw new InterpError(`${fn.method} 不能用在 ${typeof fn.receiver} 上`);
    try {
      return host([fn.receiver, ...args]);
    } catch (error) {
      if (error instanceof InterpError) throw error;
      throw new InterpError(String((error as Error)?.message ?? error));
    }
  }
  throw new InterpError(`${toStringValue(fn) || String(fn)} 不是函数`);
}

function evaluate(ast: Ast, env: Env, budget: Budget): Value {
  budget.steps -= 1;
  if (budget.steps < 0) throw new InterpError("计算步数超限");
  switch (ast.k) {
    case "num":
    case "str":
    case "bool":
      return ast.v;
    case "null":
      return null;
    case "undefined":
      return undefined;
    case "regex":
      return new RegExp(ast.source, ast.flags);
    case "tpl": {
      let out = "";
      for (const part of ast.parts) out += typeof part === "string" ? part : toStringValue(evaluate(part, env, budget));
      return out;
    }
    case "arr":
      return ast.items.map((item) => evaluate(item, env, budget));
    case "obj": {
      const out: Record<string, Value> = {};
      for (const [key, value] of ast.entries) {
        if (BLOCKED.has(key)) throw new InterpError(`${key} 不可用`);
        out[key] = evaluate(value, env, budget);
      }
      return out;
    }
    case "ident": {
      if (BLOCKED.has(ast.name)) throw new InterpError(`${ast.name} 不可用`);
      const local = lookupEnv(env, ast.name);
      if (local.found) return local.value;
      if (Object.prototype.hasOwnProperty.call(BUILTINS, ast.name)) return BUILTINS[ast.name];
      throw new InterpError(`${ast.name} 未定义`);
    }
    case "member":
      return getMember(evaluate(ast.obj, env, budget), ast.name, ast.optional);
    case "index": {
      const obj = evaluate(ast.obj, env, budget);
      const key = evaluate(ast.key, env, budget);
      if (Array.isArray(obj) && typeof key === "number") return obj[key];
      if (isPlainObject(obj) && typeof key === "string") return getMember(obj, key, false);
      if (typeof obj === "string" && typeof key === "number") return obj[key];
      return undefined;
    }
    case "call": {
      const callee = evaluate(ast.callee, env, budget);
      const args = ast.args.map((arg) => evaluate(arg, env, budget));
      return callFunction(callee, args, budget);
    }
    case "unary": {
      const value = evaluate(ast.arg, env, budget);
      if (ast.op === "!") return !truthy(value);
      return ast.op === "-" ? -numeric(value, "一元 -") : numeric(value, "一元 +");
    }
    case "binary": {
      const left = evaluate(ast.left, env, budget);
      const right = evaluate(ast.right, env, budget);
      switch (ast.op) {
        case "+":
          return typeof left === "string" || typeof right === "string" ? toStringValue(left) + toStringValue(right) : numeric(left, "+") + numeric(right, "+");
        case "-":
          return numeric(left, "-") - numeric(right, "-");
        case "*":
          return numeric(left, "*") * numeric(right, "*");
        case "/":
          return numeric(left, "/") / numeric(right, "/");
        case "%":
          return numeric(left, "%") % numeric(right, "%");
        case "<":
          return (left as number) < (right as number);
        case "<=":
          return (left as number) <= (right as number);
        case ">":
          return (left as number) > (right as number);
        case ">=":
          return (left as number) >= (right as number);
        case "==":
          // eslint-disable-next-line eqeqeq
          return left == right;
        case "!=":
          // eslint-disable-next-line eqeqeq
          return left != right;
        case "===":
          return left === right;
        case "!==":
          return left !== right;
        default:
          throw new InterpError(`不支持的运算符 ${ast.op}`);
      }
    }
    case "logical": {
      const left = evaluate(ast.left, env, budget);
      if (ast.op === "&&") return truthy(left) ? evaluate(ast.right, env, budget) : left;
      if (ast.op === "||") return truthy(left) ? left : evaluate(ast.right, env, budget);
      return left === null || left === undefined ? evaluate(ast.right, env, budget) : left;
    }
    case "cond":
      return truthy(evaluate(ast.test, env, budget)) ? evaluate(ast.yes, env, budget) : evaluate(ast.no, env, budget);
    case "arrow":
      return { __fn: true, params: ast.params, body: ast.body, closure: env ?? {} } satisfies ArrowFn;
    default:
      throw new InterpError("未知的表达式节点");
  }
}

/** 解释一段表达式（按源码缓存 AST）。步数与深度都有上限。 */
export function evaluateExpression(source: string, env: Env = {}): Value {
  return evaluate(parseExpression(source), env, DEFAULT_BUDGET());
}

/** 已经解析过的 AST 再算一次：作用域重算时不走缓存查找。 */
export function evaluateAst(ast: Ast, env: Env = {}): Value {
  return evaluate(ast, env, DEFAULT_BUDGET());
}

/** 把解释器函数包成普通函数，交给 React 组件当 `onChange` / `format` 用。 */
export function toHostFunction(fn: Value): ((...args: Value[]) => Value) | undefined {
  if (!isArrowFn(fn)) return undefined;
  return (...args: Value[]) => callFunction(fn, args);
}
