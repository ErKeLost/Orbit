// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { IntelligentUIFence } from "./IntelligentUIBlock";

/**
 * Base UI 换进来之后，控件在真实 DOM 里的行为：点击要真的改状态、回调要真的触发、
 * 键盘可达性靠 role / aria 属性体现。模型写法不变，所以测试用的还是 ```ui 源码。
 */
const SCRIPT = ":::js\nconst [on, setOn] = useState(false)\nconst [tab, setTab] = useState('a')\nconst [pick, setPick] = useState(2)\nconst [choice, setChoice] = useState(1)\n:::\n\n";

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

async function mount(code: string) {
  await act(async () => root.render(createElement(IntelligentUIFence, { code })));
  // Base UI 的一些状态在 effect 里落定，多刷一帧。
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
}

describe("Base UI 控件", () => {
  test("switch：点击翻转 aria-checked，文字标签也能点，disabled 不响应", async () => {
    await mount(`${SCRIPT}<toggle value={on} label="通知" onChange={setOn} /><toggle value={on} disabled />`);
    const switches = container.querySelectorAll<HTMLElement>('[role="switch"]');
    expect(switches).toHaveLength(2);
    expect(switches[0]?.getAttribute("aria-checked")).toBe("false");
    await act(async () => switches[0]?.click());
    expect(switches[0]?.getAttribute("aria-checked")).toBe("true");
    await act(async () => container.querySelector("span.cursor-pointer")?.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect(switches[0]?.getAttribute("aria-checked")).toBe("false");
    expect(switches[1]?.hasAttribute("data-disabled")).toBe(true);
    await act(async () => switches[1]?.click());
    expect(switches[1]?.getAttribute("aria-checked")).toBe("false");
  });

  test("checkbox：点击翻转，勾选后带 data-checked", async () => {
    await mount(`${SCRIPT}<checkbox value={on} label="同意" onChange={setOn} />`);
    const box = container.querySelector<HTMLElement>('[role="checkbox"]');
    expect(box?.getAttribute("aria-checked")).toBe("false");
    await act(async () => box?.click());
    expect(box?.getAttribute("aria-checked")).toBe("true");
    expect(box?.hasAttribute("data-checked")).toBe(true);
  });

  test("buttongroup / radio：role=radio，点击切换选中并触发 onChange", async () => {
    await mount(`${SCRIPT}<buttongroup value={pick} options={[1, 2, 3]} onChange={setPick} />\n<radio value={choice} options={[{ value: 1, label: "一" }, { value: 2, label: "二" }]} label="选" onChange={setChoice} />`);
    const radios = container.querySelectorAll<HTMLElement>('[role="radio"]');
    expect(radios.length).toBe(5);
    expect(radios[1]?.getAttribute("aria-checked")).toBe("true");
    await act(async () => radios[2]?.click());
    expect(radios[2]?.getAttribute("aria-checked")).toBe("true");
    expect(radios[1]?.getAttribute("aria-checked")).toBe("false");
    // 第二组是独立的 radio，选中自己的第二项，第一项取消。
    expect(radios[3]?.getAttribute("aria-checked")).toBe("true");
    await act(async () => radios[4]?.click());
    expect(radios[4]?.getAttribute("aria-checked")).toBe("true");
    expect(radios[3]?.getAttribute("aria-checked")).toBe("false");
  });

  test("tabs：点击标签切换面板，只有活动面板可见", async () => {
    await mount(`${SCRIPT}<tabs value={tab} onChange={setTab}>\n<tab label="甲" value="a"><text>甲的内容</text></tab>\n<tab label="乙" value="b"><text>乙的内容</text></tab>\n</tabs>`);
    const tabs = container.querySelectorAll<HTMLElement>('[role="tab"]');
    expect(tabs).toHaveLength(2);
    expect(tabs[0]?.getAttribute("aria-selected")).toBe("true");
    expect(container.textContent).toContain("甲的内容");
    expect(container.textContent).not.toContain("乙的内容");
    await act(async () => tabs[1]?.click());
    expect(tabs[1]?.getAttribute("aria-selected")).toBe("true");
    expect(container.textContent).toContain("乙的内容");
    expect(container.textContent).not.toContain("甲的内容");
  });

  test("slider / select：有 role=slider 与触发按钮，禁用态带 data-disabled", async () => {
    await mount(`${SCRIPT}<slider value={5} min={0} max={10} label="数量" disabled />\n<select value="b" options={[{ value: "a", label: "甲" }, { value: "b", label: "乙" }]} label="选" />`);
    // Base UI 的滑块是隐藏的原生 range input（隐式 role=slider，没有显式 role 属性）。
    const slider = container.querySelector<HTMLInputElement>('input[type="range"]');
    expect(slider).not.toBeNull();
    expect(slider?.value).toBe("5");
    expect(slider?.getAttribute("aria-valuetext")).toBe("5");
    expect(slider?.disabled).toBe(true);
    expect(container.querySelector('[data-disabled][data-orientation]')).not.toBeNull();
    const trigger = container.querySelector<HTMLElement>('[aria-haspopup="listbox"]');
    expect(trigger?.textContent).toContain("乙");
  });
});
