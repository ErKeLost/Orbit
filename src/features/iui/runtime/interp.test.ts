import { describe, expect, test } from "vitest";
import { InterpError, evaluateExpression, parseExpression, toHostFunction, type Env } from "./interp";

const run = (source: string, env: Env = {}) => evaluateExpression(source, env);

describe("interp · 字面量与运算", () => {
  test("算术优先级、字符串拼接、模板字符串", () => {
    expect(run("1 + 2 * 3")).toBe(7);
    expect(run("(1 + 2) * 3")).toBe(9);
    expect(run("7 / 3")).toBeCloseTo(2.333);
    expect(run('"a" + 1')).toBe("a1");
    expect(run("`x=${1 + 1},y=${n}`", { n: 5 })).toBe("x=2,y=5");
    expect(run("-n", { n: 3 })).toBe(-3);
    expect(run("!0")).toBe(true);
  });

  test("比较、三元、短路运算", () => {
    expect(run("n > 2 ? \"big\" : \"small\"", { n: 3 })).toBe("big");
    expect(run("a ?? b", { a: null, b: 7 })).toBe(7);
    expect(run("a || b", { a: 0, b: "x" })).toBe("x");
    expect(run("a && a.length", { a: [1, 2] })).toBe(2);
    expect(run("1 == \"1\"")).toBe(true);
    expect(run("1 === \"1\"")).toBe(false);
  });

  test("数组与对象字面量、下标、成员", () => {
    expect(run("[1, 2, 3][1]")).toBe(2);
    expect(run("({ a: 1, b: { c: 2 } }).b.c")).toBe(2);
    expect(run('o["k"]', { o: { k: "v" } })).toBe("v");
    expect(run('"héllo"[1]')).toBe("é");
  });
});

describe("interp · 方法与函数", () => {
  test("字符串 / 数字 / 数组方法", () => {
    expect(run('"5.1267".slice(0, 4)')).toBe("5.12");
    expect(run("(2.34567).toFixed(2)")).toBe("2.35");
    expect(run("xs.map((x) => x * 2).join(\",\")", { xs: [1, 2, 3] })).toBe("2,4,6");
    expect(run("xs.filter((x, i) => i !== 1).length", { xs: ["a", "b", "c"] })).toBe(2);
    expect(run("xs.reduce((acc, x) => acc + x, 0)", { xs: [1, 2, 3, 4] })).toBe(10);
    expect(run("xs.includes(2)", { xs: [1, 2] })).toBe(true);
    expect(run('"ab".padStart(4, "0")')).toBe("00ab");
    expect(run("xs.sort((a, b) => b - a)", { xs: [3, 1, 2] })).toEqual([3, 2, 1]);
  });

  test("Math 与内置对象", () => {
    expect(run("Math.round(2.5)")).toBe(3);
    expect(run("Math.max(1, n, 3)", { n: 9 })).toBe(9);
    expect(run("Number.isInteger(1.5)")).toBe(false);
    expect(run('Number.parseInt("12px")')).toBe(12);
  });

  test("箭头函数：多参数、闭包、作为值返回", () => {
    const env: Env = {};
    const add = run("(a, b) => a + b", env);
    const host = toHostFunction(add);
    expect(host?.(2, 3)).toBe(5);
    expect(run("((x) => (y) => x + y)(1)(2)")).toBe(3);
    const fn = toHostFunction(run("(v) => v * factor", { factor: 3 }));
    expect(fn?.(4)).toBe(12);
  });

  test("可选链在 null 上返回 undefined", () => {
    expect(run("a?.b", { a: null })).toBeUndefined();
  });
});

describe("interp · 模型会写的 JS", () => {
  test("标识符允许中文：对象键、变量名", () => {
    expect(run("({ 西雅图: 5, 波特兰: 6 }).西雅图")).toBe(5);
    expect(run("单价 * 数量", { 单价: 3, 数量: 4 })).toBe(12);
    expect(run("rows.map((r) => r.波特兰)", { rows: [{ 波特兰: 7 }, { 波特兰: 9 }] })).toEqual([7, 9]);
  });

  test("正则字面量：replace / test / split / match / search；除法不受影响", () => {
    expect(run('"5.0".replace(/\\.0$/, "")')).toBe("5");
    expect(run("(875.0).toString().replace(/\\.0$/, '')")).toBe("875");
    expect(run('/a+/g.test("baa")')).toBe(true);
    expect(run('"a1b2".split(/\\d/)')).toEqual(["a", "b", ""]);
    expect(run('"2026-12-21".match(/(\\d+)-(\\d+)/)[2]')).toBe("12");
    expect(run('"abc".search(/b/)')).toBe(1);
    expect(run('"".replace(/x/g, "y")')).toBe("");
    expect(run("8 / 2")).toBe(4);
    expect(run("(1 + 2) / 3")).toBe(1);
    expect(run("a / b", { a: 9, b: 3 })).toBe(3);
  });

  test("Number / String / Boolean / Array / Object 可调用，静态方法也在", () => {
    expect(run('Number("28")')).toBe(28);
    expect(run("Number()")).toBe(0);
    expect(run("Number.isInteger(3)")).toBe(true);
    expect(run('Number.parseInt("12px")')).toBe(12);
    expect(run("String(5)")).toBe("5");
    expect(run("String.fromCharCode(65)")).toBe("A");
    expect(run("Boolean(0)")).toBe(false);
    expect(run("Array.isArray([1])")).toBe(true);
    expect(run("Array(3).length")).toBe(3);
    expect(run("Object.keys({ a: 1, b: 2 })")).toEqual(["a", "b"]);
    expect(run("Object.values({ a: 1 })")).toEqual([1]);
    expect(run("Object.entries({ a: 1 })")).toEqual([["a", 1]]);
    expect(run("Object.assign({ a: 1 }, { b: 2 }).b")).toBe(2);
    expect(run('parseInt("12px")')).toBe(12);
    expect(run('parseFloat("1.5x")')).toBe(1.5);
    expect(run('isNaN("x")')).toBe(true);
    expect(run('isFinite("3")')).toBe(true);
  });

  test("内置格式化函数：fmtNumber / fmtCurrency / fmtPercent", () => {
    expect(run("fmtNumber(41062)")).toBe("41,062");
    expect(run("fmtNumber(3.14159, 2)")).toBe("3.14");
    expect(run("fmtCurrency(41062)")).toBe("¥41,062");
    expect(run('fmtCurrency(5727, "EUR")')).toBe("€5,727");
    expect(run('fmtCurrency(-120.5, "USD", 2)')).toBe("−$120.50");
    expect(run("fmtPercent(0.274)")).toBe("27%");
    expect(run("fmtPercent(0.274, 1)")).toBe("27.4%");
  });

  test("forEach 返回 undefined；原生异常包成 InterpError", () => {
    expect(run("[1, 2].forEach((x) => x)")).toBeUndefined();
    expect(() => run('"ab".replaceAll(/a/, "b")')).toThrow(InterpError);
    expect(() => run('Math.max("x")')).toThrow(InterpError);
    expect(() => run("(/(/)")).toThrow(InterpError);
  });
});

describe("interp · 边界", () => {
  test("未定义的名字抛 InterpError", () => {
    expect(() => run("nope")).toThrow(InterpError);
  });

  test("宿主相关名字一律不可用", () => {
    for (const source of ["fetch(\"x\")", "window", "globalThis", "constructor", "({}).constructor", "[].constructor", "Function", "require", "document", "setTimeout", "Object.constructor", "Math.constructor"]) {
      expect(() => run(source), source).toThrow(InterpError);
    }
  });

  test("不是函数的东西不能调用；属性不存在时报错", () => {
    expect(() => run("n()")).toThrow(InterpError);
    expect(() => run('"a".fetch')).toThrow(InterpError);
  });

  test("语法错误在解析期抛出", () => {
    for (const source of ["1 +", "(1", "{a}", "a => { return 1 }", "import x", "new Date()", "a = 1"]) {
      expect(() => parseExpression(source), source).toThrow(InterpError);
    }
  });

  test("步数上限：巨大的嵌套表达式被拒绝", () => {
    const deep = "(".repeat(200) + "1" + ")".repeat(200);
    expect(run(deep)).toBe(1);
    // 平衡树：5 万个叶子的表达式，深度只有十几层，但步数远超上限。
    const wide = (leaves: number): string => (leaves <= 1 ? "1" : `(${wide(Math.floor(leaves / 2))} + ${wide(Math.ceil(leaves / 2))})`);
    expect(() => run(wide(50_000))).toThrow(/超限/);
  });
});
