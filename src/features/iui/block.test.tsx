// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { IntelligentUIFence } from "./IntelligentUIBlock";

/**
 * 文章里的两个承诺，用真实 DOM 验证：
 *  1. 控件写完就能用——点 + 之后数字和表格里的活值一起变；
 *  2. 流式中状态不丢——源码每个 token 都在变，重新解析、重新 program，
 *     但用户已经改过的值还在（滑块不回弹）。
 */
const RECIPE = `:::js
const [n, setN] = useState(7)
const factor = n / 3
:::

<box row gap="12" align="center">
  <stepper value={n} min={1} max={24} onChange={setN} label="贝果数量" />
  <text weight="semibold">{n} 个贝果</text>
</box>

<card title="配方">
| 材料 | {n} 个 |
|------|------|
| 面粉 | **{Math.round(525 * factor)} g** |
</card>`;

let container: HTMLDivElement;
let root: Root;

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe("IntelligentUIFence", () => {
  test("点 + 之后数字和表格里的活值一起变；流式追加源码后状态保留", async () => {
    await act(async () => root.render(createElement(IntelligentUIFence, { code: RECIPE, streaming: true })));
    expect(container.textContent).toContain("7 个贝果");
    expect(container.textContent).toContain("1225 g");

    const plus = container.querySelector<HTMLButtonElement>('button[aria-label="增加"]');
    expect(plus).not.toBeNull();
    await act(async () => plus?.click());
    expect(container.textContent).toContain("8 个贝果");
    expect(container.textContent).toContain("1400 g");

    // 流式：源码变长（模型继续写），重新解析与 program，状态槽按名字保留。
    const longer = `${RECIPE}\n\n<callout tone="info">面粉按比例上浮后水量略减。</callout>`;
    await act(async () => root.render(createElement(IntelligentUIFence, { code: longer, streaming: true })));
    expect(container.textContent).toContain("8 个贝果");
    expect(container.textContent).toContain("1400 g");
    expect(container.textContent).toContain("水量略减");
  });

  test("半截源码也能画出能画的部分：未闭合的标签被隐式闭合", async () => {
    await act(async () => root.render(createElement(IntelligentUIFence, { code: "<card title=\"进行中\"><text>已经能看到", streaming: true })));
    expect(container.textContent).toContain("进行中");
    expect(container.textContent).toContain("已经能看到");
  });

  test("模型写错时降级而不是白屏：未知组件按 box 渲染，文字还在", async () => {
    await act(async () =>
      root.render(createElement(IntelligentUIFence, { code: '<box><div style="color:red">内容</div><text>{missing}</text></box>' })),
    );
    expect(container.textContent).toContain("内容");
    // 正文里不能漏出原始的 `{missing}`；诊断列表（仅开发）里则应该有它。
    const clone = container.cloneNode(true) as HTMLElement;
    clone.querySelectorAll("details").forEach((node) => node.remove());
    expect(clone.textContent).not.toContain("{missing}");
    expect(container.textContent).toContain("Intelligent UI 诊断");
  });
});
