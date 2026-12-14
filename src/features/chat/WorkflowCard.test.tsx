import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { emptyTranscript, reduceEvent, type Part, type Tool } from "../../lib/protocol";
import { useWorkspace } from "../../lib/store";
import { workspaceTabs } from "../shell/use-workspace-tabs";
import { WorkflowToolRow } from "./WorkflowCard";

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useWorkspace.setState({ cwd: "/repo", statuses: {} });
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

describe("WorkflowToolRow inside call chain", () => {
  test("renders phases and tasks inline and opens each task's own session on click", async () => {
    const openSpy = vi.spyOn(workspaceTabs, "openSession").mockResolvedValue(undefined);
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
                    sessionPath: "/sessions/architect.jsonl",
                    cwd: "/repo",
                    summary: "号段发号器 + Base62",
                  },
                  {
                    name: "security_reviewer",
                    role: "verifier",
                    status: "completed",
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
    expect(openSpy).toHaveBeenCalledWith({ path: "/sessions/architect.jsonl", cwd: "/repo" });

    const secBtn = host.querySelector<HTMLButtonElement>('button[title*="security_reviewer"]')!;
    await act(async () => secBtn.click());
    expect(openSpy).toHaveBeenCalledWith({ path: "/sessions/security.jsonl", cwd: "/repo-wt" });
  });

  test("falls back to tool arguments for legacy sessions without details.workflow", async () => {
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
    expect(host.textContent).toContain("worker_a");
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
  });
});
