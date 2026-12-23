import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, test, vi } from "vitest";
import type { DingtalkBinding, DingtalkMode, DingtalkRecord } from "../../lib/dingtalk";
import { useWorkspace } from "../../lib/store";
import { DingtalkView } from "./DingtalkView";

const api = vi.hoisted(() => ({ status: vi.fn(), inbox: vi.fn(), bindingMode: vi.fn(), learnedMethod: vi.fn(), personalMemory: vi.fn(), groupCorrection: vi.fn(), send: vi.fn() }));
vi.mock("../../lib/dingtalk", async (original) => ({
  ...await original<typeof import("../../lib/dingtalk")>(),
  dingtalkStatus: api.status,
  dingtalkInbox: api.inbox,
  dingtalkBindingMode: api.bindingMode,
  dingtalkLearnedMethod: api.learnedMethod,
  dingtalkPersonalMemory: api.personalMemory,
  dingtalkGroupCorrection: api.groupCorrection,
  dingtalkSend: api.send,
}));
vi.mock("../shell/chrome", () => ({ TrafficLightSpacer: () => null }));
vi.mock("../shell/use-workspace-tabs", () => ({ useWorkspaceTabs: () => ({ openSession: vi.fn() }) }));

const binding: DingtalkBinding = {
  id: "binding-a", conversationId: "cid-a", title: "测试群", cwd: "/project", enabled: true,
  mode: "", permission: "readonly", allowedSenders: [], allowCode: false, sessionPath: "",
};

const sent: DingtalkRecord = {
  id: "sent-1", eventKey: "message-1", messageId: "message-1", conversationId: binding.conversationId,
  title: binding.title, sender: "访客", senderId: "user-a", text: "看看进度", quoted: "", ownerProfile: "org:owner",
  createdAt: Date.now(), receivedAt: Date.now(), status: "sent", bindingId: binding.id, cwd: binding.cwd,
  sessionPath: "", draft: "已更新。", confidence: 0.9, needsHuman: false, reply: "已更新。", sentAt: Date.now(),
  auto: false, attempts: 1, notes: [], error: "",
};

test("a sent message allows changing its group's mode and saving reusable personal knowledge", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const { panel, runtimeTarget } = useWorkspace.getState();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  let saved = binding;
  api.inbox.mockResolvedValue([{ ...sent, learnedMethod: true, memoryReceipt: {
    reads: [{ sourceId: "older", kind: "method", title: "先查当前分支" }],
    writes: [{ sourceId: sent.id, kind: "reply", title: sent.reply }],
  } }, { ...sent, id: "older", text: "排查老任务", receivedAt: sent.receivedAt - 1 }]);
  api.learnedMethod.mockImplementation(async (_id, withdraw) => withdraw ? null : "同一会话核对 idle\nplugin/events.ts:8");
  api.status.mockImplementation(async () => ({
    dws: { installed: true }, auth: { authenticated: true, ownerProfile: sent.ownerProfile }, listener: { state: "online" },
    login: { state: "idle" }, install: { state: "idle" }, counts: { waiting: 0 },
    config: { enabled: true, memory: true, mode: "draft", minConfidence: 0.7, bindings: [saved] },
  }));
  api.bindingMode.mockImplementation(async (_conversationId: string, mode: DingtalkMode) => {
    saved = { ...saved, mode };
    return saved;
  });
  api.personalMemory.mockImplementation(async (_id: string, note?: string) => note ?? "");
  api.groupCorrection.mockImplementation(async (_id: string, _binding: string, note?: string) => note ?? null);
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

    const receipt = [...host.querySelectorAll("button")].find((button) => button.textContent === "记忆回执 · 读取 1 · 写入 1");
    await act(async () => receipt!.click());
    expect(host.textContent).toContain("方法 · 先查当前分支");
    expect(host.textContent).toContain("问答 · 已更新。");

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

    const learned = [...host.querySelectorAll("button")].find((button) => button.textContent === "本轮自动学习的排查方法");
    await act(async () => learned!.click());
    await vi.waitFor(() => expect(host.textContent).toContain("plugin/events.ts:8"));
    const withdraw = [...host.querySelectorAll("button")].find((button) => button.textContent === "撤回排查方法");
    await act(async () => withdraw!.click());
    await vi.waitFor(() => expect(api.learnedMethod).toHaveBeenLastCalledWith(sent.id, true));
    await vi.waitFor(() => expect(host.textContent).not.toContain("plugin/events.ts:8"));

    const groupButton = (label: string) => [...host.querySelectorAll("button")].find(button => button.textContent === label)!;
    await act(async () => groupButton("本群记忆 · 更正或停用").click());
    const groupEditor = () => host.querySelector<HTMLTextAreaElement>('textarea[aria-label="本群更正结论"]');
    await vi.waitFor(() => expect(groupEditor()).toBeTruthy());
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(groupEditor(), "复测时使用预发布环境");
      groupEditor()!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => groupButton("保存本群更正").click());
    await vi.waitFor(() => expect(api.groupCorrection).toHaveBeenLastCalledWith(sent.id, binding.id, "复测时使用预发布环境"));
    await act(async () => groupButton("停用这条群记忆").click());
    await vi.waitFor(() => expect(host.textContent).toContain("已停用这条群记忆"));

    const memoryToggle = [...host.querySelectorAll("button")].find((button) => button.textContent === "个人经验 · 可跨群复用");
    expect(memoryToggle).toBeDefined();
    expect(api.personalMemory).not.toHaveBeenCalled();
    await act(async () => memoryToggle?.click());
    const editor = () => host.querySelector<HTMLTextAreaElement>('textarea[aria-label="可跨群复用的个人经验"]');
    await vi.waitFor(() => expect(editor()).toBeInstanceOf(HTMLTextAreaElement));
    const note = "验证登录修复前先对齐客户端版本";
    await act(async () => {
      const input = editor()!;
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(input, note);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const saveMemory = [...host.querySelectorAll("button")].find((button) => button.textContent === "保存个人经验");
    expect(saveMemory?.disabled).toBe(false);
    await act(async () => saveMemory?.click());
    await vi.waitFor(() => expect(api.personalMemory).toHaveBeenLastCalledWith(sent.id, note));
    await act(async () => {
      queryClient.setQueryData(["dingtalk", "status"], (current: Record<string, unknown> | undefined) => ({
        ...current, auth: { authenticated: true, ownerProfile: "another:account" },
      }));
    });
    await vi.waitFor(() => expect(editor()).toBeNull());
    expect(host.textContent).not.toContain("个人经验 · 可跨群复用");
    expect(host.textContent).not.toContain(sent.text);
    await act(async () => {
      queryClient.setQueryData(["dingtalk", "inbox"], [{ ...sent, id: "legacy", ownerProfile: "", text: "旧版问答", draft: "旧草稿",
        status: "drafted", sessionPath: "/sessions/legacy.jsonl" }]);
    });
    await vi.waitFor(() => expect(host.textContent).toContain("旧版记录未保存钉钉账号，仅供查看。"));
    expect(host.textContent).toContain("旧版问答");
    expect(host.querySelector('button[title="/sessions/legacy.jsonl"], button[aria-label="删除这条记录"], textarea')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    queryClient.clear();
    useWorkspace.getState().set({ panel, runtimeTarget });
    host.remove();
    vi.resetAllMocks();
    vi.unstubAllGlobals();
  }
});

test("an orbitOnly needs_you record provides a manual reply button that prefills and sends via dingtalkSend", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const { panel, runtimeTarget } = useWorkspace.getState();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  const stuckRecord: DingtalkRecord = {
    ...sent,
    id: "stuck-mr",
    status: "needs_you",
    orbitOnly: true,
    needsHuman: true,
    draft: "",
    reply: "",
    sentAt: null,
    error: "MR: http://git.example/mr/744\n已完成修改并全量通过单测。\nagent 没有给出有效的把握值，不会自动发送",
  };
  api.inbox.mockResolvedValue([stuckRecord]);
  api.status.mockResolvedValue({
    dws: { installed: true }, auth: { authenticated: true, ownerProfile: sent.ownerProfile }, listener: { state: "online" },
    login: { state: "idle" }, install: { state: "idle" }, counts: { waiting: 1 },
    config: { enabled: true, memory: true, mode: "auto", minConfidence: 0.6, bindings: [binding] },
  });
  api.send.mockResolvedValue({ ...stuckRecord, status: "sent", orbitOnly: false, reply: "MR: http://git.example/mr/744\n已完成修改并全量通过单测。" });
  try {
    useWorkspace.getState().set({ panel: "dingtalk", runtimeTarget: "desktop" });
    await act(async () => root.render(<QueryClientProvider client={queryClient}><DingtalkView /></QueryClientProvider>));
    const manualBtn = await vi.waitFor(() => {
      const button = [...host.querySelectorAll("button")].find((item) => item.textContent?.includes("手动回复并发送"));
      expect(button).toBeDefined();
      return button!;
    });
    await act(async () => manualBtn.click());
    const textarea = host.querySelector<HTMLTextAreaElement>("textarea#channel-draft");
    expect(textarea).not.toBeNull();
    expect(textarea!.value).toContain("MR: http://git.example/mr/744");
    expect(textarea!.value).not.toContain("不会自动发送");
    const sendBtn = [...host.querySelectorAll("button")].find((item) => item.textContent?.trim() === "发送");
    expect(sendBtn).toBeDefined();
    await act(async () => sendBtn!.click());
    expect(api.send).toHaveBeenCalledExactlyOnceWith("stuck-mr", "MR: http://git.example/mr/744\n已完成修改并全量通过单测。", false);
  } finally {
    await act(async () => root.unmount());
    queryClient.clear();
    useWorkspace.getState().set({ panel, runtimeTarget });
    host.remove();
    vi.resetAllMocks();
    vi.unstubAllGlobals();
  }
});
