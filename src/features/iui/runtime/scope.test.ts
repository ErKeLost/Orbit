import { describe, expect, test } from "vitest";
import { evaluateExpression } from "./interp";
import { Scope } from "./scope";

describe("Scope", () => {
  test("useState 与派生值；setter 更新后派生值跟着变", () => {
    const scope = new Scope();
    const diagnostics = scope.program("const [n, setN] = useState(7)\nconst factor = n / 3\nconst label = n + \" 个\"");
    expect(diagnostics).toEqual([]);
    expect(scope.getEnv().n).toBe(7);
    expect(scope.getEnv().factor).toBeCloseTo(2.333);
    expect(scope.getEnv().label).toBe("7 个");
    (scope.getEnv().setN as (value: number) => void)(9);
    expect(scope.getEnv().n).toBe(9);
    expect(scope.getEnv().factor).toBe(3);
    expect(scope.getEnv().label).toBe("9 个");
  });

  test("函数式更新 setN(n => n + 1)", () => {
    const scope = new Scope();
    scope.program("const [n, setN] = useState(1)");
    (scope.getEnv().setN as (update: unknown) => void)(evaluateExpression("(prev) => prev + 1"));
    expect(scope.getEnv().n).toBe(2);
  });

  test("流式重新 program：同名状态保留当前值，新加的派生值出现", () => {
    const scope = new Scope();
    scope.program("const [wake, setWake] = useState(8)");
    (scope.getEnv().setWake as (value: number) => void)(10);
    scope.program("const [wake, setWake] = useState(8)\nconst overlap = 16 - wake\nconst [other, setOther] = useState(0)");
    expect(scope.getEnv().wake).toBe(10);
    expect(scope.getEnv().overlap).toBe(6);
    expect(scope.getEnv().other).toBe(0);
  });

  test("同一份脚本不会重复解析；跨行数组字面量能读", () => {
    const scope = new Scope();
    scope.program("const rows = [\n  [\"a\", 1],\n  [\"b\", 2],\n]\nconst total = rows.length");
    expect(scope.getEnv().total).toBe(2);
    expect(scope.program("const rows = [\n  [\"a\", 1],\n  [\"b\", 2],\n]\nconst total = rows.length")).toEqual([]);
  });

  test("不支持的语句和坏表达式变成诊断，而不是抛错", () => {
    const scope = new Scope();
    const diagnostics = scope.program("import x from \"y\"\nconst a = 1 +\nconst ok = 2");
    expect(diagnostics.map((d) => d.message)).toEqual(["不支持的语句：import x from \"y\"", "a：表达式意外结束"]);
    expect(scope.getEnv().ok).toBe(2);
    expect(scope.getEnv().a).toBeUndefined();
  });

  test("变量名允许中文（模型写 const 总价 = …）", () => {
    const scope = new Scope();
    const diagnostics = scope.program("const [数量, set数量] = useState(3)\nconst 单价 = 5\nconst 总价 = 单价 * 数量");
    expect(diagnostics).toEqual([]);
    expect(scope.getEnv().总价).toBe(15);
    expect(typeof scope.getEnv().set数量).toBe("function");
  });

  test("订阅者在 set 后收到通知，revision 递增", () => {
    const scope = new Scope();
    scope.program("const [n, setN] = useState(0)");
    let calls = 0;
    const unsubscribe = scope.subscribe(() => {
      calls += 1;
    });
    const before = scope.getRevision();
    scope.set("n", 5);
    expect(calls).toBe(1);
    expect(scope.getRevision()).toBe(before + 1);
    unsubscribe();
    scope.set("n", 6);
    expect(calls).toBe(1);
  });
});
