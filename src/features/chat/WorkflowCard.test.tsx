import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { emptyTranscript, reduceEvent, type Part, type Tool } from "../../lib/protocol";
import { useWorkspace } from "../../lib/store";
import { newWorkspaceTab, useShell } from "../shell/shellStore";
import { workspaceTabs } from "../shell/use-workspace-tabs";
import { WorkflowToolRow } from "./WorkflowCard";

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useWorkspace.setState({ cwd: "/repo", connectionId: "conn-main", statuses: {} });
  const ws = newWorkspaceTab("/repo", "conn-main");
  useShell.setState({ workspaces: [ws], activeWorkspaceId: ws.id, entering: {} });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const rightPaneFiles = () => {
  const ws = useShell.getState().workspaces[0]!;
  return Object.values(ws.panes).flatMap((pane) => pane.files);
};

describe("WorkflowToolRow inside call chain", () => {
  test("clicking tasks opens multiple right-side panel tabs without switching the current session", async () => {
    const openSessionSpy = vi.spyOn(workspaceTabs, "openSession").mockResolvedValue(undefined);
    const activeBefore = useShell.getState().activeWorkspaceId;
    const part: Part = {
      type: "toolCall",
      id: "wf-call-1",
      name: "run_workflow",
      arguments: { title: "短链服务双阶段评审" },
    };
    const tools: Record<string, Tool> = {
      "wf-call-1": {
        name: "run_workflow",
        running: false,
        durationMs: 143_700,
        details: {
          workflow: {
            id: "wf-1",
            title: "短链服务双阶段评审",
            status: "completed",
            startedAt: 1000,
            endedAt: 144_700,
            phases: [
              {
                name: "Phase 1: 多视角并行评审",
                mode: "parallel",
                status: "completed",
                tasks: [
                  {
                    name: "architect",
                    role: "research",
                    status: "completed",
                    agentId: "agent-arch",
                    sessionPath: "/sessions/architect.jsonl",
                    cwd: "/repo",
                    summary: "号段发号器 + Base62",
                  },
                  {
                    name: "security_reviewer",
                    role: "verifier",
                    status: "completed",
                    agentId: "agent-sec",
                    sessionPath: "/sessions/security.jsonl",
                    cwd: "/repo-wt",
                    worktreeBranch: "orbit/sec",
                  },
                ],
              },
            ],
          },
        },
      },
    };

    await act(async () => {
      root.render(<WorkflowToolRow part={part} tools={tools} />);
    });

    expect(host.textContent).toContain("短链服务双阶段评审");
    expect(host.textContent).toContain("Phase 1: 多视角并行评审");
    expect(host.textContent).toContain("architect");
    expect(host.textContent).toContain("security_reviewer");
    expect(host.textContent).toContain("2/2");

    const architectBtn = host.querySelector<HTMLButtonElement>('button[title*="architect"]')!;
    expect(architectBtn).not.toBeNull();
    await act(async () => architectBtn.click());

    const secBtn = host.querySelector<HTMLButtonElement>('button[title*="security_reviewer"]')!;
    await act(async () => secBtn.click());

    // 绝不切走当前主会话，而是在右侧面板开出两个独立子 Agent 标签页。
    expect(openSessionSpy).not.toHaveBeenCalled();
    expect(useShell.getState().activeWorkspaceId).toBe(activeBefore);
    const tabs = rightPaneFiles();
    expect(tabs).toHaveLength(2);
    expect(tabs[0]?.subagent).toMatchObject({
      workflowId: "wf-1",
      name: "architect",
      sessionPath: "/sessions/architect.jsonl",
      cwd: "/repo",
    });
    expect(tabs[1]?.subagent).toMatchObject({
      workflowId: "wf-1",
      name: "security_reviewer",
      sessionPath: "/sessions/security.jsonl",
      cwd: "/repo-wt",
      worktreeBranch: "orbit/sec",
    });
  });

  test("prefers live gui-workflow status while running and shows live running indicator and summary", async () => {
    const part: Part = {
      type: "toolCall",
      id: "wf-run",
      name: "run_workflow",
      arguments: { title: "实时代码审计" },
    };
    const tools: Record<string, Tool> = {
      "wf-run": {
        name: "run_workflow",
        running: true,
        details: {
          workflow: {
            id: "wf-live",
            title: "实时代码审计",
            status: "running",
            startedAt: Date.now() - 5000,
            phases: [
              {
                name: "Phase 1",
                mode: "parallel",
                status: "running",
                tasks: [{ name: "auditor", role: "research", status: "pending" }],
              },
            ],
          },
        },
      },
    };
    useWorkspace.setState({
      statuses: {
        "gui-workflow": JSON.stringify({
          id: "wf-live",
          title: "实时代码审计",
          status: "running",
          startedAt: Date.now() - 5000,
          phases: [
            {
              name: "Phase 1",
              mode: "parallel",
              status: "running",
              tasks: [
                {
                  name: "auditor",
                  role: "research",
                  status: "running",
                  agentId: "agent-auditor",
                  startedAt: Date.now() - 4000,
                  summary: "read: src/App.tsx",
                },
              ],
            },
          ],
        }),
      },
    });

    await act(async () => {
      root.render(<WorkflowToolRow part={part} tools={tools} />);
    });

    expect(host.textContent).toContain("运行中");
    expect(host.textContent).toContain("read: src/App.tsx");
    expect(host.textContent).toContain("0/1");
  });

  test("falls back to tool arguments for legacy sessions without details.workflow and stays clickable", async () => {
    const part: Part = {
      type: "toolCall",
      id: "wf-legacy",
      name: "run_workflow",
      arguments: {
        title: "旧版工作流",
        phases: [{ name: "Phase 1", mode: "parallel", tasks: [{ name: "worker_a", role: "research" }] }],
      },
    };
    const tools: Record<string, Tool> = {
      "wf-legacy": { name: "run_workflow", running: false },
    };

    await act(async () => {
      root.render(<WorkflowToolRow part={part} tools={tools} />);
    });

    expect(host.textContent).toContain("旧版工作流");
    const btn = host.querySelector<HTMLButtonElement>('button[title*="worker_a"]')!;
    expect(btn).not.toBeNull();
    await act(async () => btn.click());
    expect(rightPaneFiles()).toHaveLength(1);
    expect(rightPaneFiles()[0]?.subagent?.name).toBe("worker_a");
  });

  test("protocol preserves live workflow snapshot from tool_execution_update partialResult", () => {
    let state = emptyTranscript();
    state = reduceEvent(state, {
      type: "tool_execution_start",
      toolCallId: "wf-live",
      toolName: "run_workflow",
      args: { title: "实时编排" },
    });
    state = reduceEvent(state, {
      type: "tool_execution_update",
      toolCallId: "wf-live",
      toolName: "run_workflow",
      partialResult: {
        content: [{ type: "text", text: "实时编排 (0/1)" }],
        details: {
          workflow: {
            id: "wf-live-1",
            title: "实时编排",
            status: "running",
            startedAt: 100,
            phases: [
              {
                name: "Phase 1",
                mode: "parallel",
                status: "running",
                tasks: [
                  {
                    name: "architect",
                    role: "research",
                    model: "anthropic/claude-sonnet-4-6",
                    status: "running",
                    sessionPath: "/sessions/live-architect.jsonl",
                  },
                ],
              },
            ],
          },
        },
      },
    });
    expect(state.tools["wf-live"]?.details?.workflow?.phases[0]?.tasks[0]?.sessionPath).toBe(
      "/sessions/live-architect.jsonl",
    );
    expect(state.tools["wf-live"]?.details?.workflow?.phases[0]?.tasks[0]?.model).toBe(
      "anthropic/claude-sonnet-4-6",
    );
  });
});
