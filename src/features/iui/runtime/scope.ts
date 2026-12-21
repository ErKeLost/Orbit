import { InterpError, callFunction, evaluateAst, isArrowFn, parseExpression, type Ast, type Env, type Value } from "./interp";

/**
 * 一个 UI 块的作用域：`:::js` 块里的 `useState` 和派生值住在这里。
 *
 * 状态槽按**变量名**索引，不随程序文本更新而重置——这就是 OpenAI 文章里
 * 「用户在流式过程中拖了滑块，滑块不能弹回去」的实现：流式时每个 token 都会
 * 重新 `program()`，同名状态保留当前值，派生值重算。流结束后作用域随组件卸载。
 *
 * 派生值不做依赖追踪，每次状态变化全部重算：UI 块通常只有几行到几十行表达式，
 * 重算比维护依赖图便宜得多，也不会有漏追踪的 bug。
 */

type Binding =
  | { kind: "state"; getter: string; setter: string; init: Ast }
  | { kind: "derived"; name: string; expr: Ast };

interface ScriptDiagnostic {
  line: number;
  message: string;
}

// 变量名允许 Unicode（模型会写 `const 总价 = …`），和解释器的词法器一致。
const NAME = String.raw`[\p{ID_Start}_$][\p{ID_Continue}$]*`;
const STATEMENT_STATE = new RegExp(String.raw`^(?:const|let|var)\s+\[\s*(${NAME})\s*,\s*(${NAME})\s*\]\s*=\s*useState\s*(?:\(\s*([\s\S]*?)\s*\))?\s*;?$`, "u");
const STATEMENT_DERIVED = new RegExp(String.raw`^(?:const|let|var)\s+(${NAME})\s*=\s*([\s\S]+?)\s*;?$`, "u");

/** 去掉行尾的 `//` 注释（引号里的不算）。 */
function stripComment(line: string): string {
  let quote: string | null = null;
  for (let index = 0; index < line.length; index += 1) {
    const ch = line[index];
    if (quote) {
      if (ch === "\\") index += 1;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") quote = ch;
    else if (ch === "/" && line[index + 1] === "/") return line.slice(0, index);
  }
  return line;
}

/** 这一行让括号深度变化多少。 */
function balance(line: string): number {
  let depth = 0;
  let quote: string | null = null;
  for (let index = 0; index < line.length; index += 1) {
    const ch = line[index];
    if (quote) {
      if (ch === "\\") index += 1;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") quote = ch;
    else if (ch === "(" || ch === "[" || ch === "{") depth += 1;
    else if (ch === ")" || ch === "]" || ch === "}") depth -= 1;
  }
  return depth;
}

/** 把脚本切成语句：括号没配平的行和下一行接在一起，所以数组字面量可以跨行。 */
function* statements(script: string): Generator<{ line: number; text: string }> {
  let buffer = "";
  let startLine = 0;
  let depth = 0;
  const lines = script.split("\n");
  const emit = () => {
    const text = buffer.trim();
    buffer = "";
    depth = 0;
    return text ? text : null;
  };
  for (let index = 0; index < lines.length; index += 1) {
    const text = stripComment(lines[index]);
    if (!buffer && !text.trim()) continue;
    if (!buffer) startLine = index + 1;
    buffer += (buffer ? "\n" : "") + text;
    depth += balance(text);
    if (depth <= 0) {
      const statement = emit();
      if (statement) yield { line: startLine, text: statement };
    }
  }
  // 流式中最后一条语句可能还没写完：照常交给解析器，报成诊断而不是丢掉。
  const tail = emit();
  if (tail) yield { line: startLine, text: tail };
}

export class Scope {
  private values = new Map<string, Value>();
  private bindings: Binding[] = [];
  private listeners = new Set<() => void>();
  private revision = 0;
  private env: Env = {};
  private scripted = "";

  /** 载入（或流式中重新载入）`:::js` 块。同名状态保留当前值，派生值重算。 */
  program(script: string): ScriptDiagnostic[] {
    if (script === this.scripted) return [];
    this.scripted = script;
    const diagnostics: ScriptDiagnostic[] = [];
    const bindings: Binding[] = [];
    const seen = new Set<string>();
    for (const statement of statements(script)) {
      const state = STATEMENT_STATE.exec(statement.text);
      if (state) {
        const [, getter, setter, init] = state;
        if (seen.has(getter)) diagnostics.push({ line: statement.line, message: `${getter} 重复声明` });
        seen.add(getter);
        try {
          bindings.push({ kind: "state", getter, setter, init: init ? parseExpression(init) : { k: "undefined" } });
        } catch (error) {
          diagnostics.push({ line: statement.line, message: `${getter} 的初始值：${(error as Error).message}` });
        }
        continue;
      }
      const derived = STATEMENT_DERIVED.exec(statement.text);
      if (derived) {
        const [, name, expr] = derived;
        if (seen.has(name)) diagnostics.push({ line: statement.line, message: `${name} 重复声明` });
        seen.add(name);
        try {
          bindings.push({ kind: "derived", name, expr: parseExpression(expr) });
        } catch (error) {
          diagnostics.push({ line: statement.line, message: `${name}：${(error as Error).message}` });
        }
        continue;
      }
      if (/^(?:const|let|var)\s/.test(statement.text) || /^(?:import|export|function|class|if|for|while|return)\b/.test(statement.text)) {
        diagnostics.push({ line: statement.line, message: `不支持的语句：${statement.text.slice(0, 48)}` });
      }
    }
    this.bindings = bindings;
    this.recompute(diagnostics);
    return diagnostics;
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getRevision = () => this.revision;

  /** 当前所有可见的名字（状态、setter、派生值）。每次状态变化后都是新对象。 */
  getEnv = () => this.env;

  /** 状态 setter：接受新值，或接受 `(previous) => next` 的函数式更新。 */
  set(name: string, value: Value) {
    const current = this.values.get(name);
    this.values.set(name, isArrowFn(value) ? callFunction(value, [current]) : value);
    this.recompute();
    this.revision += 1;
    for (const listener of this.listeners) listener();
  }

  private recompute(diagnostics: ScriptDiagnostic[] = []) {
    const next = new Map<string, Value>();
    const env: Env = {};
    for (const binding of this.bindings) {
      if (binding.kind === "state") {
        const value = this.values.has(binding.getter) ? this.values.get(binding.getter) : this.safe(binding.init, env, diagnostics);
        next.set(binding.getter, value);
        env[binding.getter] = value;
        env[binding.setter] = (update: Value) => this.set(binding.getter, update);
      } else {
        const value = this.safe(binding.expr, env, diagnostics);
        next.set(binding.name, value);
        env[binding.name] = value;
      }
    }
    this.values = next;
    this.env = env;
  }

  private safe(ast: Ast, env: Env, diagnostics: ScriptDiagnostic[]): Value {
    try {
      return evaluateAst(ast, env);
    } catch (error) {
      if (error instanceof InterpError) diagnostics.push({ line: 0, message: error.message });
      return undefined;
    }
  }
}
