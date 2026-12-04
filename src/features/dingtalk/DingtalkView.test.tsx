import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, test, vi } from "vitest";
import type { DingtalkBinding, DingtalkMode, DingtalkRecord } from "../../lib/dingtalk";
import { useWorkspace } from "../../lib/store";
import { DingtalkView } from "./DingtalkView";

const api = vi.hoisted(() => ({ status: vi.fn(), inbox: vi.fn(), bindingMode: vi.fn() }));
vi.mock("../../lib/dingtalk", async (original) => ({
  ...await original<typeof import("../../lib/dingtalk")>(),
  dingtalkStatus: api.status,
  dingtalkInbox: api.inbox,
  dingtalkBindingMode: api.bindingMode,
}));
vi.mock("../shell/chrome", () => ({ TrafficLightSpacer: () => null }));
vi.mock("../shell/use-workspace-tabs", () => ({ useWorkspaceTabs: () => ({ openSession: vi.fn() }) }));

const binding: DingtalkBinding = {
  id: "binding-a", conversationId: "cid-a", title: "测试群", cwd: "/project", enabled: true,
  mode: "", permission: "readonly", allowedSenders: [], allowCode: false, sessionPath: "",
};

const sent: DingtalkRecord = {
  id: "sent-1", eventKey: "message-1", messageId: "message-1", conversationId: binding.conversationId,
  title: binding.title, sender: "访客", senderId: "user-a", text: "看看进度", quoted: "",
  createdAt: Date.now(), receivedAt: Date.now(), status: "sent", bindingId: binding.id, cwd: binding.cwd,
  sessionPath: "", draft: "已更新。", confidence: 0.9, needsHuman: false, reply: "已更新。", sentAt: Date.now(),
  auto: false, attempts: 1, notes: [], error: "",
};

test("an already-sent DingTalk message exposes the group's reply switch and saves both choices", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const { panel, runtimeTarget } = useWorkspace.getState();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  let saved = binding;
  api.inbox.mockResolvedValue([sent]);
  api.status.mockImplementation(async () => ({
    dws: { installed: true }, auth: { authenticated: true }, listener: { state: "online" },
    login: { state: "idle" }, install: { state: "idle" }, counts: { waiting: 0 },
    config: { enabled: true, mode: "draft", minConfidence: 0.7, bindings: [saved] },
  }));
  api.bindingMode.mockImplementation(async (_conversationId: string, mode: DingtalkMode) => {
    saved = { ...saved, mode };
    return saved;
  });
  const replySwitch = () => host.querySelector<HTMLButtonElement>('button[role="switch"][aria-label="本群直接发送"]');
  try {
    useWorkspace.getState().set({ panel: "dingtalk", runtimeTarget: "desktop" });
    await act(async () => root.render(<QueryClientProvider client={queryClient}><DingtalkView /></QueryClientProvider>));
    await vi.waitFor(() => {
      const listenerStatus = host.querySelector('[role="status"]');
      expect(listenerStatus?.querySelector('[class~="bg-positive/10"]')?.textContent?.trim()).toBe("监听中");
      expect(listenerStatus?.textContent).toContain("等有人 @ 你");
    });
    const all = [...host.querySelectorAll("button")].find((button) => button.textContent === "全部");
    expect(all).toBeDefined();
    await act(async () => all?.click());
    await vi.waitFor(() => expect(replySwitch()?.getAttribute("aria-checked")).toBe("false"));
    expect(host.textContent).toContain("已由你确认发送");

    await act(async () => replySwitch()?.click());
    await vi.waitFor(() => {
      expect(replySwitch()?.getAttribute("aria-checked")).toBe("true");
      expect(replySwitch()?.disabled).toBe(false);
    });
    expect(api.bindingMode).toHaveBeenNthCalledWith(1, binding.conversationId, "auto");
    expect(host.textContent).toContain("把握达到 70%");

    await act(async () => replySwitch()?.click());
    await vi.waitFor(() => expect(replySwitch()?.getAttribute("aria-checked")).toBe("false"));
    expect(api.bindingMode).toHaveBeenNthCalledWith(2, binding.conversationId, "draft");
    expect(host.textContent).toContain("本群的草稿由你确认后发出");
  } finally {
    await act(async () => root.unmount());
    queryClient.clear();
    useWorkspace.getState().set({ panel, runtimeTarget });
    host.remove();
    vi.resetAllMocks();
    vi.unstubAllGlobals();
  }
});
