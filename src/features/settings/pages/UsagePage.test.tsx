import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, test, vi } from "vitest";
import { UsagePage } from "./UsagePage";

const native = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("../../../lib/native", () => native);

type Totals = { input: number; output: number; cacheRead: number; cacheWrite: number; total: number; cost: number; requests: number };
const row = (cost: number, total: number, requests: number): Totals => ({ input: total * 0.05, output: total * 0.01, cacheRead: total * 0.93, cacheWrite: total * 0.01, total, cost, requests });

const MODELS = [
  { key: "xai/grok-4.7", ...row(209.26, 216e6, 1199) },
  { key: "opencode/gemini-4-neon", ...row(13.15, 38e6, 196) },
  { key: "opencode/claude-opus-5-5", ...row(4.13, 2.3e6, 11) },
  { key: "github-copilot/claude-sonnet-5-5", ...row(12.46, 55e6, 167) },
  { key: "moonshot/kimi-k2-thinking", ...row(0, 37e6, 88) },
];

function report(overrides: Record<string, unknown> = {}) {
  const totals = MODELS.reduce<Totals>(
    (acc, item) => ({ input: acc.input + item.input, output: acc.output + item.output, cacheRead: acc.cacheRead + item.cacheRead, cacheWrite: acc.cacheWrite + item.cacheWrite, total: acc.total + item.total, cost: acc.cost + item.cost, requests: acc.requests + item.requests }),
    { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, cost: 0, requests: 0 },
  );
  return {
    days: 30,
    totals,
    cacheReadShare: totals.cacheRead / (totals.cacheRead + totals.input),
    series: [
      { day: "2026-12-08", ...row(120, 120e6, 700) },
      { day: "2026-12-10", ...row(128.99, 130e6, 961) },
    ],
    seriesProviders: [
      { day: "2026-12-08", provider: "xai", ...row(110, 110e6, 600) },
      { day: "2026-12-08", provider: "opencode", ...row(10, 10e6, 100) },
      { day: "2026-12-10", provider: "xai", ...row(99.26, 106e6, 599) },
      { day: "2026-12-10", provider: "opencode", ...row(17.28, 20e6, 207) },
      { day: "2026-12-10", provider: "github-copilot", ...row(12.45, 4e6, 155) },
    ],
    providers: [
      { key: "xai", ...row(209.26, 216e6, 1199) },
      { key: "opencode", ...row(17.28, 40.3e6, 207) },
      { key: "github-copilot", ...row(12.46, 55e6, 167) },
      { key: "moonshot", ...row(0, 37e6, 88) },
    ],
    models: MODELS,
    projects: [{ key: "/work/pi-gui", ...row(239, 349e6, 1661) }],
    kinds: [{ key: "message", ...row(239, 349e6, 1661) }],
    sessions: 12,
    forked: 0,
    files: 20,
    root: "/tmp/sessions",
    ...overrides,
  };
}

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });

async function mount(data: ReturnType<typeof report>) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  native.invoke.mockImplementation(async (command: string) => (command === "usage_report" ? data : command === "usage_sessions" ? [] : null));
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => root.render(<QueryClientProvider client={client}><UsagePage /></QueryClientProvider>));
  await vi.waitFor(() => expect(host.textContent).toContain("按渠道"));
}

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  client.clear();
  native.invoke.mockReset();
  vi.unstubAllGlobals();
});

test("lists each provider with its real mark and spend, and folds unpriced ones away", async () => {
  await mount(report());
  const section = [...host.querySelectorAll("section")].find((item) => item.querySelector("h2")?.textContent === "按渠道")!;
  const text = section.textContent!;
  expect(text).toContain("xAI");
  expect(text).toContain("$209.26");
  expect(text).toContain("OpenCode");
  expect(text).toContain("GitHub Copilot");
  // moonshot 的模型没配价格：只以折叠行的形式出现，不单独占一行，也不进环形图。
  expect(text).toContain("1 个渠道没有配置价格");
  expect(section.querySelectorAll("circle").length).toBe(4); // 底环 + 3 个计价渠道（moonshot 不进环）
  // 没有悬停时中心是总计。
  expect(section.textContent).toContain("总费用");
  expect(section.textContent).toContain("$239.00");

  // 真实标记：有 logo 的渠道渲染 SVG，没有的才退回首字母。
  const marks = [...section.querySelectorAll(".provider-brand-mark")];
  expect(marks.filter((mark) => mark.querySelector("svg")).length).toBeGreaterThanOrEqual(3);
  expect(section.querySelector(".provider-fallback-mark")).toBeNull();

  // 悬停 OpenCode 那一行，环形图中心切成这个渠道的 logo 和读数。
  const openCodeLabel = [...section.querySelectorAll("span")].find((span) => span.textContent === "OpenCode")!;
  await act(async () => openCodeLabel.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })));
  const center = section.querySelector(".pointer-events-none.absolute.inset-0")!;
  expect(center.textContent).toContain("OpenCode");
  expect(center.textContent).toContain("$17.28");
  expect(center.textContent).toContain("7.2%");
  await act(async () => openCodeLabel.dispatchEvent(new MouseEvent("mouseout", { bubbles: true })));
  expect(section.textContent).toContain("总费用");
});

test("unpriced providers expand on demand and show tokens without a price", async () => {
  await mount(report());
  const toggle = [...host.querySelectorAll("button")].find((button) => button.textContent?.includes("个渠道没有配置价格"))!;
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  await act(async () => toggle.click());
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  const section = [...host.querySelectorAll("section")].find((item) => item.querySelector("h2")?.textContent === "按渠道")!;
  expect(section.textContent).toContain("Moonshot");
  expect(section.textContent).toContain("37.0M token 不计费");
});

test("models carry the model logo, the provider colour, and unpriced models sit behind a disclosure", async () => {
  await mount(report());
  const section = [...host.querySelectorAll("section")].find((item) => item.querySelector("h2")?.textContent === "按模型")!;
  const text = section.textContent!;
  expect(text).toContain("grok-4.7");
  expect(text).toContain("gemini-4-neon");
  // 模型行里的渠道 chip 用渠道色的小圆点，而不是再放一次 provider logo（列表已经有很多图标了）。
  expect(section.querySelectorAll(".model-logo").length).toBe(4); // 4 个计价模型各一枚；未定价的 kimi 收在折叠里，不占模型行
  expect(section.textContent).toContain("1 个模型没有配置价格");
  const toggle = [...section.querySelectorAll("button")].find((button) => button.textContent?.includes("个模型没有配置价格"))!;
  await act(async () => toggle.click());
  expect(section.textContent).toContain("kimi-k2-thinking");
});

test("falls back to deriving providers from model keys when the backend omits them", async () => {
  const data = report();
  delete (data as Record<string, unknown>).providers;
  delete (data as Record<string, unknown>).seriesProviders;
  await mount(data);
  const section = [...host.querySelectorAll("section")].find((item) => item.querySelector("h2")?.textContent === "按渠道")!;
  const text = section.textContent!;
  expect(text).toContain("xAI");
  expect(text).toContain("$209.26");
  // opencode 两个模型合成了一个渠道：13.15 + 4.13。
  expect(text).toContain("$17.28");
  expect(text).toContain("1 个渠道没有配置价格");
});

test("fills empty days so a 7-day range draws seven columns, not just the days with usage", async () => {
  await mount(report({ days: 7, series: [{ day: "2026-12-10", ...row(128.99, 130e6, 961) }] }));
  const section = [...host.querySelectorAll("section")].find((item) => item.querySelector("h2")?.textContent === "每日趋势")!;
  const columns = [...section.querySelectorAll('button[aria-label^="2026-"]')];
  expect(columns).toHaveLength(7);
  expect(columns[0].getAttribute("aria-label")).toContain("2026-12-04");
  // 没有调用的一天也要有可读的 0，而不是空白。
  expect(columns[0].getAttribute("aria-label")).toContain("$0");
  expect(section.textContent).toContain("6 天无调用");
});

test("switches the chart metric to tokens and requests in place", async () => {
  await mount(report());
  const section = () => [...host.querySelectorAll("section")].find((item) => item.querySelector("h2")?.textContent === "每日趋势")!;
  const press = async (label: string) => {
    const button = [...host.querySelectorAll('[aria-label="图表指标"] button')].find((item) => item.textContent === label)!;
    await act(async () => button.click());
  };
  expect(section().textContent).toContain("$150");
  await press("Token");
  // 峰值 130M 落在 1.5 × 10⁸ 的刻度上，而不是翻到 200M。
  expect(section().textContent).toContain("150M");
  await press("请求");
  expect(section().textContent).toContain("1,000");
});
