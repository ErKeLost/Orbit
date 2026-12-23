// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { IUI_PROMPT_EVENT, IuiActionProvider, type IuiPromptDetail } from "./action";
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
    await act(async () => container.querySelector<HTMLElement>("label.cursor-pointer")?.click());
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

  test("buttongroup / radio：切换选中并触发 onChange，未选中 radio 保留外圈", async () => {
    await mount(`${SCRIPT}<buttongroup value={pick} options={[1, 2, 3]} onChange={setPick} />\n<radio value={choice} options={[{ value: 1, label: "一" }, { value: 2, label: "二" }]} label="选" onChange={setChoice} />`);
    const toggles = container.querySelectorAll<HTMLElement>('[data-slot="toggle-group-item"]');
    expect(toggles).toHaveLength(3);
    expect(toggles[1]?.getAttribute("aria-pressed")).toBe("true");
    await act(async () => toggles[2]?.click());
    expect(toggles[2]?.getAttribute("aria-pressed")).toBe("true");
    expect(toggles[1]?.getAttribute("aria-pressed")).toBe("false");

    const radios = container.querySelectorAll<HTMLElement>('[role="radio"]');
    expect(radios).toHaveLength(2);
    expect(radios[0]?.className).toContain("rounded-full");
    expect(radios[1]?.className).toContain("rounded-full");
    expect(radios[0]?.getAttribute("aria-checked")).toBe("true");
    await act(async () => radios[1]?.click());
    expect(radios[1]?.getAttribute("aria-checked")).toBe("true");
    expect(radios[0]?.getAttribute("aria-checked")).toBe("false");
  });

  test("tabs：点击标签切换面板，只有活动面板可见", async () => {
    await mount(`${SCRIPT}<tabs value={tab} onChange={setTab}>\n<tab label="甲" value="a"><text>甲的内容</text></tab>\n<tab label="乙" value="b"><text>乙的内容</text></tab>\n</tabs>`);
    const tabs = container.querySelectorAll<HTMLElement>('[role="tab"]');
    expect(tabs).toHaveLength(2);
    expect(tabs[1]?.className).toContain("border-transparent");
    expect(tabs[1]?.className).not.toContain("data-inactive:");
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
    expect(slider?.getAttribute("aria-valuenow")).toBe("5");
    expect(slider?.disabled).toBe(true);
    expect(container.querySelector('[data-disabled][data-orientation]')).not.toBeNull();
    const trigger = container.querySelector<HTMLElement>('[aria-haspopup="listbox"]');
    expect(trigger?.textContent).toContain("乙");
    expect(trigger?.className).toContain("flex");
    expect(trigger?.className).toContain("items-center");
  });

  test("stepper：传入 label 时可见显示，不传时仅保留无障碍名", async () => {
    await mount(`${SCRIPT}<stepper value={10} label="天数" /><stepper value={2} />`);
    expect(container.textContent).toContain("天数");
    const groups = container.querySelectorAll<HTMLElement>('[role="group"]');
    expect(groups).toHaveLength(2);
    expect(groups[0]?.getAttribute("aria-label")).toBe("天数");
    expect(groups[1]?.getAttribute("aria-label")).toBe("数量");
  });

  test("button prompt：点击携带当前状态回发动作事件，并支持 IuiActionProvider 拦截", async () => {
    const received: string[] = [];
    await act(async () =>
      root.render(
        createElement(
          IuiActionProvider,
          { onPrompt: (prompt) => received.push(prompt) },
          createElement(IntelligentUIFence, {
            code: ':::js\nconst [days, setDays] = useState(10)\n:::\n<stepper value={days} onChange={setDays} /><button variant="primary" prompt={"排 " + days + " 天行程"}>生成行程</button>',
          }),
        ),
      ),
    );
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="增加"]')?.click());
    await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="生成行程"]')?.click());
    expect(received).toEqual(["排 11 天行程"]);

    // 默认路径（不包 Provider）会派发 window 自定义事件给 Composer。
    const events: IuiPromptDetail[] = [];
    const onEvent = (event: Event) => events.push((event as CustomEvent<IuiPromptDetail>).detail);
    window.addEventListener(IUI_PROMPT_EVENT, onEvent);
    try {
      await mount('<button prompt="重新按一人一间算">重算</button>');
      await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="重算"]')?.click());
      expect(events).toHaveLength(1);
      expect(events[0]?.prompt).toBe("重新按一人一间算");
      expect(events[0]?.submit).toBe(true);
    } finally {
      window.removeEventListener(IUI_PROMPT_EVENT, onEvent);
    }
  });

  test("input error：非空时标记 aria-invalid 并显示校验提示", async () => {
    await mount(':::js\nconst [v, setV] = useState(-100)\n:::\n<input type="number" value={v} label="预算" error={v < 0 ? "不能为负数" : ""} onChange={setV} />');
    const input = container.querySelector<HTMLInputElement>("input");
    expect(input?.getAttribute("aria-invalid")).toBe("true");
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("不能为负数");
  });

  test("each：按数组循环渲染并保留循环变量闭包，响应状态过滤", async () => {
    await mount(
      ':::js\nconst [picked, setPicked] = useState(-1)\nconst [onlyHigh, setOnlyHigh] = useState(false)\nconst items = [{ name: "机票", cost: 11000 }, { name: "流量卡", cost: 359 }, { name: "住宿", cost: 11615 }]\nconst shown = onlyHigh ? items.filter((x) => x.cost > 5000) : items\n:::\n<toggle value={onlyHigh} label="只看大项" onChange={setOnlyHigh} />\n<text>选中:{picked}</text>\n<each items={shown} as="row" index="i"><button onClick={() => setPicked(i)}>{row.name}:{fmtCurrency(row.cost)}</button></each>',
    );
    expect(container.textContent).toContain("机票:¥11,000");
    expect(container.textContent).toContain("流量卡:¥359");
    expect(container.textContent).toContain("住宿:¥11,615");
    // 点击第 3 个按钮（index 2）验证闭包捕获了各自循环索引。
    const buttons = container.querySelectorAll<HTMLButtonElement>('[data-slot="button"]');
    await act(async () => buttons[2]?.click());
    expect(container.textContent).toContain("选中:2");
    // 打开过滤开关，小项消失。
    await act(async () => container.querySelector<HTMLElement>('[role="switch"]')?.click());
    expect(container.textContent).not.toContain("流量卡");
    expect(container.textContent).toContain("住宿:¥11,615");
  });
});
