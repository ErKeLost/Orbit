import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, test, vi } from "vitest";
import { DingtalkSkillEvolution } from "./DingtalkSkillEvolution";

const app = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("../../../lib/native", () => ({ invoke: app.invoke }));

test("review proposes a local group skill and settings apply it after inspecting the result", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  const owner = "org:owner";
  const content = { name: "续接发布", description: "继续已有发布任务", instructions: "先核对原仓库与目标分支。" };
  const proposal = { skillId: null, baseVersion: null, reason: "检查与交付已确认", content };
  const available = [{ taskId: "task1", group: "研发群", title: "续接上次发布", error: null, reviewed: false }];
  let view = { enabled: false, reviewing: false, skills: [], suggestions: [], available };
  app.invoke.mockImplementation(async (command, args) => {
    expect(args.owner).toBe(owner);
    if (command === "dingtalk_skill_review") {
      expect(args.taskId).toBe("task1");
      view = { ...view, available: [], suggestions: [{ taskId: "task1", group: "研发群", title: "续接上次发布", proposal, before: null }] } as typeof view;
      return true;
    }
    expect(command).toBe("dingtalk_skill_evolution");
    switch (args.action.op) {
      case "get":
        return view;
      case "setEnabled":
        return (view = { ...view, enabled: args.action.enabled });
      case "decide":
        expect(args.action).toEqual({ op: "decide", taskId: "task1", apply: true });
        return (view = { ...view, suggestions: [], skills: [{ id: "skill1", group: "研发群", enabled: true, allowEvolution: true, revisions: [{ version: 1, content, taskId: "task1", savedAt: 100 }] }] } as typeof view);
      default:
        throw new Error("unexpected operation");
    }
  });
  const click = async (label: string) => {
    const button = () => [...host.querySelectorAll<HTMLButtonElement>("button")]
      .find((item) => item.textContent?.trim() === label || item.getAttribute("aria-label") === label);
    await vi.waitFor(() => expect(button(), label).toBeDefined());
    await act(async () => button()!.click());
  };
  try {
    await act(async () => root.render(<QueryClientProvider client={client}><DingtalkSkillEvolution owner={owner} /></QueryClientProvider>));
    await click("自进化 Skill");
    await click("启用 Skill 自进化");
    await click("复盘已完成任务");
    await click("复盘");
    await click("续接发布 · 研发群");
    expect(host.textContent).toContain(content.instructions);
    expect(app.invoke).toHaveBeenCalledWith("dingtalk_skill_review", { owner, taskId: "task1" });
    expect(app.invoke.mock.calls.some(([, args]) => args.action?.op === "decide")).toBe(false);
    await click("采用建议");
    await vi.waitFor(() => expect(host.textContent).toContain("续接发布 · 研发群 · 版本 1"));
  } finally {
    await act(async () => root.unmount());
    client.clear();
    host.remove();
    vi.unstubAllGlobals();
    vi.resetAllMocks();
  }
});
