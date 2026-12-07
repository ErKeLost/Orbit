import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, test, vi } from "vitest";
import type { DingtalkBinding, DingtalkDefinition, DingtalkEmployeeView, DingtalkRecord } from "../../lib/dingtalk";
import { useWorkspace } from "../../lib/store";
import { EmployeePanel } from "./EmployeePanel";

const api = vi.hoisted(() => ({ employee: vi.fn() }));
vi.mock("../../lib/dingtalk", async (original) => ({
  ...await original<typeof import("../../lib/dingtalk")>(),
  dingtalkEmployee: api.employee,
}));
vi.mock("../shell/chrome", () => ({ TrafficLightSpacer: () => null }));

const binding: DingtalkBinding = {
  id: "binding-a", conversationId: "cid-a", title: "后端组", cwd: "/project", enabled: true, mode: "", permission: "readonly", allowedSenders: [], allowCode: false, sessionPath: "",
};
const spec: DingtalkDefinition = {
  workers: [{ name: "协调", duty: "拆分需求" }, { name: "研发", duty: "实现" }],
  references: [{ title: "交付约定", content: "MR 提到 dev", source: "", worker: "", member: "" }],
  flows: [{ name: "发布", keywords: ["发布"], stages: [{ title: "检查", instruction: "查清单", worker: "协调", when: "", confirm: false }] }],
  fallback: "",
  schedules: [],
};
const view: DingtalkEmployeeView = { current: { revision: 3, savedAt: Date.now(), spec }, history: [{ revision: 1, savedAt: Date.now(), spec: { ...spec, workers: [] } }], clocks: {}, runs: [] };
const scope = { owner: "org:owner", bindingId: "binding-a", conversationId: "cid-a", cwd: "/project" };

async function mount() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const previous = { panel: useWorkspace.getState().panel, runtimeTarget: useWorkspace.getState().runtimeTarget };
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  useWorkspace.getState().set({ runtimeTarget: "desktop", panel: "settings" });
  api.employee.mockImplementation(async (_scope, action) => {
    if (action.op === "get") return view;
    if (action.op === "save") return { current: { revision: 4, savedAt: Date.now(), spec: action.spec } };
    if (action.op === "restore") return { current: { revision: 5, savedAt: Date.now(), spec: spec } };
    if (action.op === "launch") return { id: "launched-1", assignment: { flow: action.flow || "发布" }, text: action.input } as DingtalkRecord;
    throw new Error(`unexpected ${action.op}`);
  });
  await act(async () => root.render(<QueryClientProvider client={client}><EmployeePanel binding={binding} owner="org:owner" /></QueryClientProvider>));
  const button = (label: string) => [...host.querySelectorAll("button")].find((item) => item.textContent?.trim() === label);
  const disclosure = (title: string) => [...host.querySelectorAll("button[aria-expanded]")].find((item) => item.textContent?.includes(title));
  const open = async (title: string) => act(async () => disclosure(title)!.click());
  const setTextarea = async (label: string, value: string) => act(async () => {
    const input = host.querySelector<HTMLTextAreaElement>(`textarea[aria-label="${label}"]`)!;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await vi.waitFor(() => expect(disclosure("数字员工")).toBeDefined());
  await open("数字员工");
  return {
    host, button, open, setTextarea,
    close: async () => {
      await act(async () => root.unmount());
      client.clear();
      useWorkspace.getState().set(previous);
      host.remove();
    },
  };
}

afterEach(() => { vi.resetAllMocks(); vi.unstubAllGlobals(); });

test("the panel shows the saved version, validates the flow script before saving and saves with the current revision", async () => {
  const ui = await mount();
  try {
    await vi.waitFor(() => expect(ui.host.textContent).toContain("版本 3"));
    expect(ui.host.textContent).toContain("2 个岗位 · 1 个流程");
    expect(ui.host.querySelector<HTMLInputElement>('input[aria-label="资料标题"]')?.value).toBe("交付约定");
    expect(api.employee).toHaveBeenCalledWith(scope, { op: "get" });
    expect(ui.button("保存员工定义")!.disabled).toBe(true);

    // 岗位不存在：脚本错误显示出来，保存被拦。
    await ui.setTextarea("流程脚本", "流程 评审\n阶段 梳理 | 不存在 | 列风险\n默认 评审");
    await vi.waitFor(() => expect(ui.host.textContent).toContain("岗位「不存在」不存在"));
    expect(ui.button("保存员工定义")!.disabled).toBe(false);
    await act(async () => ui.button("保存员工定义")!.click());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(api.employee).not.toHaveBeenCalledWith(scope, expect.objectContaining({ op: "save" }));

    await ui.setTextarea("流程脚本", "流程 评审\n触发 评审, CR\n阶段 梳理 | 协调 | 列风险\n阶段 评审 | 研发 | 给方案 [确认]\n默认 评审");
    await vi.waitFor(() => expect(ui.host.textContent).not.toContain("岗位「不存在」不存在"));
    await act(async () => ui.button("保存员工定义")!.click());
    await vi.waitFor(() => expect(api.employee).toHaveBeenCalledWith(scope, {
      op: "save", revision: 3,
      spec: expect.objectContaining({
        fallback: "评审",
        // 脚本是流程的唯一来源：脚本里只剩「评审」，保存后就只有它。
        flows: [expect.objectContaining({ name: "评审", keywords: ["评审", "CR"], stages: [expect.objectContaining({ worker: "协调" }), expect.objectContaining({ worker: "研发", confirm: true })] })],
      }),
    }));
    await vi.waitFor(() => expect(useWorkspace.getState().panel).toBe("settings"));
  } finally {
    await ui.close();
  }
});

test("a task can be launched from the panel and opens in the inbox; history can be restored", async () => {
  const ui = await mount();
  try {
    await vi.waitFor(() => expect(ui.host.textContent).toContain("版本 3"));
    await ui.open("发起任务");
    await ui.setTextarea("任务输入", "准备本周发布检查");
    await act(async () => ui.button("发起")!.click());
    await vi.waitFor(() => expect(api.employee).toHaveBeenCalledWith(scope, { op: "launch", revision: 3, flow: "发布", input: "准备本周发布检查", key: expect.stringMatching(/^[0-9a-f-]{36}$/) }));
    await vi.waitFor(() => expect(useWorkspace.getState().panel).toBe("dingtalk"));

    await ui.open("版本历史");
    await act(async () => ui.button("恢复")!.click());
    await vi.waitFor(() => expect(api.employee).toHaveBeenCalledWith(scope, { op: "restore", revision: 3, version: 1 }));
  } finally {
    await ui.close();
  }
});
