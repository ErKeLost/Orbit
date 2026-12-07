import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, test, vi } from "vitest";
import type { DingtalkAssignment, DingtalkRecord } from "../../lib/dingtalk";
import { useWorkspace } from "../../lib/store";
import { EmployeeTask } from "./EmployeeTask";

const api = vi.hoisted(() => ({ employee: vi.fn(), status: vi.fn() }));
vi.mock("../../lib/dingtalk", async (original) => ({
  ...await original<typeof import("../../lib/dingtalk")>(),
  dingtalkEmployee: api.employee,
  dingtalkStatus: api.status,
}));
vi.mock("../shell/chrome", () => ({ TrafficLightSpacer: () => null }));

const assignment: DingtalkAssignment = {
  flow: "评审", revision: 1, source: "群消息", cursor: 1, total: 2, waiting: "confirm", finished: false,
  history: [{ stage: "需求梳理", author: "协调", text: "三条风险" }],
  trace: [{ at: Date.now(), kind: "wait_confirm", text: "等你确认后进入阶段「技术评审」" }],
};
const record: DingtalkRecord = {
  id: "task-1", eventKey: "employee:k", messageId: "", conversationId: "cid-a", title: "后端组", sender: "张三", senderId: "u1", text: "评审登录接口",
  quoted: "", ownerProfile: "org:owner", createdAt: Date.now(), receivedAt: Date.now(), status: "needs_you", bindingId: "binding-a", cwd: "/project",
  sessionPath: "", draft: "三条风险", confidence: null, needsHuman: true, orbitOnly: true, reply: "", sentAt: null, auto: false, attempts: 0, notes: [], error: "阶段「技术评审」开始前需要你确认上游结果",
  assignment,
};

async function mount(recordOverride: Partial<DingtalkRecord>) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const previous = { panel: useWorkspace.getState().panel, runtimeTarget: useWorkspace.getState().runtimeTarget };
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  useWorkspace.getState().set({ runtimeTarget: "desktop" });
  api.status.mockResolvedValue({ config: { bindings: [{ id: "binding-a", conversationId: "cid-a", cwd: "/project" }] }, auth: { authenticated: true, ownerProfile: "org:owner" } });
  api.employee.mockResolvedValue({ ...record, ...recordOverride });
  await act(async () => root.render(<QueryClientProvider client={client}><EmployeeTask record={{ ...record, ...recordOverride }} /></QueryClientProvider>));
  const button = (label: string) => [...host.querySelectorAll("button")].find((item) => item.textContent === label);
  const type = async (value: string) => act(async () => {
    const input = host.querySelector<HTMLTextAreaElement>("textarea")!;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  return {
    host, button, type,
    close: async () => {
      await act(async () => root.unmount());
      client.clear();
      useWorkspace.getState().set(previous);
      host.remove();
    },
  };
}

afterEach(() => { vi.resetAllMocks(); vi.unstubAllGlobals(); });

test("a task waiting for confirmation can be continued or rejected, and shows the stage history and trace", async () => {
  const view = await mount({});
  try {
    expect(view.host.textContent).toContain("流程「评审」");
    expect(view.host.textContent).toContain("三条风险");
    expect(view.host.textContent).toContain("阶段 2/2");
    expect(view.host.textContent).toContain("需求梳理");
    expect(view.button("确认继续")).toBeDefined();
    expect(view.button("拒绝并结束")).toBeDefined();
    expect(view.button("重试本阶段")).toBeUndefined();
    const trace = view.button("执行记录（1）");
    await act(async () => trace!.click());
    expect(view.host.textContent).toContain("等确认 · 等你确认后进入阶段「技术评审」");
    await act(async () => view.button("确认继续")!.click());
    await vi.waitFor(() => expect(api.employee).toHaveBeenLastCalledWith(
      { owner: "org:owner", bindingId: "binding-a", conversationId: "cid-a", cwd: "/project" },
      { op: "decide", id: "task-1", cursor: 1, answer: "", reject: false },
    ));
    await act(async () => view.button("拒绝并结束")!.click());
    await vi.waitFor(() => expect(api.employee).toHaveBeenLastCalledWith(expect.anything(), { op: "decide", id: "task-1", cursor: 1, answer: "", reject: true }));
  } finally {
    await view.close();
  }
});

test("a worker's question is answered in place and resubmits the same stage", async () => {
  const view = await mount({ assignment: { ...assignment, waiting: "input", cursor: 0 }, draft: "哪个分支？", error: "岗位「协调」需要你补充信息后继续" });
  try {
    expect(view.button("确认继续")).toBeUndefined();
    const submit = view.button("提交补充，重跑本阶段")!;
    expect(submit.disabled).toBe(true);
    await view.type("release 分支");
    await vi.waitFor(() => expect(view.button("提交补充，重跑本阶段")!.disabled).toBe(false));
    await act(async () => view.button("提交补充，重跑本阶段")!.click());
    await vi.waitFor(() => expect(api.employee).toHaveBeenLastCalledWith(expect.anything(), { op: "decide", id: "task-1", cursor: 0, answer: "release 分支", reject: false }));
  } finally {
    await view.close();
  }
});

test("a failed stage can be retried from the desktop only", async () => {
  const view = await mount({ assignment: { ...assignment, waiting: "", cursor: 0 }, status: "failed", needsHuman: false, orbitOnly: false, error: "agent 在 600 秒内没有答完" });
  try {
    await act(async () => view.button("重试本阶段")!.click());
    await vi.waitFor(() => expect(api.employee).toHaveBeenLastCalledWith(expect.anything(), { op: "retry", id: "task-1" }));
    useWorkspace.getState().set({ runtimeTarget: "mobile" });
    await act(async () => {});
    expect(view.button("重试本阶段")).toBeUndefined();
  } finally {
    await view.close();
  }
});
