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
  const evalReport = {
    verdict: "pass",
    summary: "原题 5.0 → 9.0 (+4.0) · 历史回归 3/3 (+0.2) · 原题有提升且无回归，建议采用",
    evaluatedAt: 200,
    triggerBefore: 5.0,
    triggerAfter: 9.0,
    triggerDelta: 4.0,
    goldenCount: 3,
    goldenPassed: 3,
    goldenBeforeMean: 8.5,
    goldenAfterMean: 8.7,
    goldenDelta: 0.2,
    actionRegressions: 0,
    deltaChars: 120,
    cases: [
      {
        caseId: "task1",
        isTrigger: true,
        label: "原题：续接上次发布",
        expectedAction: "develop",
        before: { action: "answer", score: 5.0, replyPreview: "查一下", ms: 800 },
        after: { action: "develop", score: 9.0, replyPreview: "核对原分支后继续发布", ms: 820 },
        delta: 4.0,
      },
    ],
  };
  app.invoke.mockImplementation(async (command, args) => {
    expect(args.owner).toBe(owner);
    if (command === "dingtalk_skill_review") {
      expect(args.taskId).toBe("task1");
      view = { ...view, available: [], suggestions: [{ taskId: "task1", group: "研发群", title: "续接上次发布", proposal, before: null, signalLabel: "人工改稿", deltaChars: 120 }] } as typeof view;
      return true;
    }
    if (command === "dingtalk_skill_eval") {
      expect(args.taskId).toBe("task1");
      view = {
        ...view,
        suggestions: [{ taskId: "task1", group: "研发群", title: "续接上次发布", proposal, before: null, signalLabel: "人工改稿", deltaChars: 120, evalReport }],
      } as typeof view;
      return evalReport;
    }
    expect(command).toBe("dingtalk_skill_evolution");
    switch (args.action.op) {
      case "get":
        return view;
      case "setEnabled":
        return (view = { ...view, enabled: args.action.enabled });
      case "decide":
        expect(args.action).toEqual({ op: "decide", taskId: "task1", apply: true });
        return (view = {
          ...view,
          suggestions: [],
          skills: [{
            id: "skill1",
            group: "研发群",
            enabled: true,
            allowEvolution: true,
            revisions: [
              { version: 1, content, taskId: "task1", savedAt: 100, telemetry: { injected: 4, accepted: 4, edited: 0, corrected: 0, reworked: 0, lastUsedAt: 150 } },
              { version: 2, content: { ...content, instructions: "v2 规则" }, taskId: "task2", savedAt: 200, telemetry: { injected: 4, accepted: 1, edited: 2, corrected: 1, reworked: 0, lastUsedAt: 250 } },
            ],
            regressionAlert: { message: "v2 生效 4 次后改稿/纠偏率 75%（高于 v1 的 0%），建议回滚核查", rollbackVersion: 1 },
          }],
        } as typeof view);
      case "restore":
        expect(args.action).toEqual({ op: "restore", skillId: "skill1", version: 1, expectedVersion: 2 });
        return (view = {
          ...view,
          skills: [{
            id: "skill1",
            group: "研发群",
            enabled: true,
            allowEvolution: true,
            revisions: [{ version: 3, content, taskId: "task1", savedAt: 300 }],
            regressionAlert: null,
          }],
        } as typeof view);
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
    await click("续接发布 · 研发群 · 人工改稿");
    expect(host.textContent).toContain(content.instructions);
    expect(app.invoke).toHaveBeenCalledWith("dingtalk_skill_review", { owner, taskId: "task1" });
    await click("运行 A/B 评测");
    await vi.waitFor(() => expect(host.textContent).toContain("Eval 建议采用"));
    expect(host.textContent).toContain("原题：5.0 → 9.0 (+4.0)");
    expect(app.invoke.mock.calls.some(([, args]) => args.action?.op === "decide")).toBe(false);
    await click("采用建议");
    await vi.waitFor(() => expect(host.textContent).toContain("续接发布 · 研发群 · 版本 2 · 命中 4 次 / 直出 25% · ⚠ 效果退化"));
    await click("续接发布 · 研发群 · 版本 2 · 命中 4 次 / 直出 25% · ⚠ 效果退化");
    expect(host.textContent).toContain("建议回滚核查");
    await click("一键回滚 v1");
    await vi.waitFor(() => expect(host.textContent).toContain("续接发布 · 研发群 · 版本 3"));
  } finally {
    await act(async () => root.unmount());
    client.clear();
    host.remove();
    vi.unstubAllGlobals();
    vi.resetAllMocks();
  }
});
