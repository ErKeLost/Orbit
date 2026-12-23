import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { currentPanelRevision, workspaceStore } from "../../../lib/store";
import { newWorkspaceTab, useShell } from "../shellStore";
import * as rpc from "../../../lib/rpc";
import { SubagentSessionView } from "./SubagentSessionView";

vi.mock("../../../lib/native", () => ({ invoke: vi.fn(async () => { throw new Error("no asset"); }) }));

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  workspaceStore.setState({
    ...workspaceStore.getInitialState(),
    cwd: "/repo",
    connectionId: "conn-main",
    statuses: {},
    agents: null,
  } as never);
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

describe("SubagentSessionView right-side panel tab", () => {
  test("subscribes to live stream when running, renders thinking/tools/text via native TranscriptGroupView & ComposerBox, and supports steer & interrupt", async () => {
    const inspectSpy = vi.spyOn(rpc, "inspectSubagent").mockResolvedValue(undefined as never);
    const messageSpy = vi.spyOn(rpc, "messageSubagent").mockResolvedValue(undefined as never);
    const interruptSpy = vi.spyOn(rpc, "interruptSubagent").mockResolvedValue(undefined as never);
    vi.spyOn(rpc, "sessionStamp").mockResolvedValue(undefined);
    vi.spyOn(rpc, "sessionProject").mockResolvedValue(undefined);

    workspaceStore.setState({
      ...workspaceStore.getState(),
      statuses: {
        "gui-agent-stream": JSON.stringify({
          agentId: "agent-1",
          path: "/root/architect",
          name: "architect",
          role: "research",
          model: "zai-coding-cn/glm-5.4",
          status: "running",
          entries: [
            { kind: "tool_start", timestamp: 1000, toolName: "read", text: "read(src/App.tsx)" },
          ],
          streamingThinking: "先分析整体架构依赖",
          streamingText: "已完成核心模块扫描。",
          updatedAt: Date.now(),
        }),
      },
    } as never);

    await act(async () => {
      root.render(
        <SubagentSessionView
          info={{
            agentId: "agent-1",
            name: "architect",
            role: "research",
            model: "zai-coding-cn/glm-5.4",
            status: "running",
            startedAt: Date.now() - 4000,
            connectionId: "conn-main",
          }}
        />,
      );
    });

    expect(inspectSpy).toHaveBeenCalledWith("agent-1", "conn-main");
    expect(host.textContent).toContain("architect");
    expect(host.textContent).toContain("运行中");
    expect(host.textContent).toContain("读取了 1 个文件");
    expect(host.textContent).toContain("已完成核心模块扫描。");
    expect(host.querySelector("[data-composer-box]")).not.toBeNull();
    expect(host.textContent).toContain("glm-5.4");

    // 展开工作阶段后，应按主 Agent 原生 StepRow / ThinkingRow 展示工具与思考内容。
    const phaseBtn = [...host.querySelectorAll("button")].find((btn) => btn.textContent?.includes("读取了 1 个文件"))!;
    expect(phaseBtn).toBeTruthy();
    await act(async () => phaseBtn.click());
    expect(host.textContent).toContain("src/App.tsx");
    expect(host.textContent).toContain("先分析整体架构依赖");

    const input = host.querySelector<HTMLInputElement>("input[type='text']")!;
    expect(input).not.toBeNull();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
      setter?.call(input, "顺便看看缓存层");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const sendBtn = host.querySelector<HTMLButtonElement>('button[aria-label="发送纠偏"]')!;
    await act(async () => sendBtn.click());
    expect(messageSpy).toHaveBeenCalledWith("agent-1", "顺便看看缓存层", "steer", "conn-main");

    const stopBtn = [...host.querySelectorAll("button")].find((btn) => btn.textContent?.includes("中止"))!;
    await act(async () => stopBtn.click());
    expect(interruptSpy).toHaveBeenCalledWith("agent-1", "conn-main");
  });

  test("deduplicates identical streamingThinking and streamingText so thinking is never rendered twice", async () => {
    vi.spyOn(rpc, "inspectSubagent").mockResolvedValue(undefined as never);
    vi.spyOn(rpc, "sessionStamp").mockResolvedValue(undefined);
    vi.spyOn(rpc, "sessionProject").mockResolvedValue(undefined);

    const thought = "ImageMagick magick is available — let me check geometry first.";
    workspaceStore.setState({
      ...workspaceStore.getState(),
      statuses: {
        "gui-agent-stream": JSON.stringify({
          agentId: "agent-dedupe",
          path: "/root/code_review",
          name: "code_review",
          role: "verifier",
          status: "running",
          entries: [],
          streamingThinking: thought,
          streamingText: thought,
          updatedAt: Date.now(),
        }),
      },
    } as never);

    await act(async () => {
      root.render(
        <SubagentSessionView
          info={{
            agentId: "agent-dedupe",
            name: "code_review",
            role: "verifier",
            status: "running",
            startedAt: Date.now() - 2000,
            connectionId: "conn-main",
          }}
        />,
      );
    });

    // 思考折叠在主会话同款「正在思考」阶段里，不作为重复正文出现在回答区。
    expect(host.textContent).toContain("正在思考");
    expect(host.querySelectorAll('[data-chat-message-role="assistant"]')).toHaveLength(0);
  });

  test("hydrates real Pi JSONL transcript via sessionProject and strips inter-agent task envelope from user bubble", async () => {
    vi.spyOn(rpc, "sessionStamp").mockResolvedValue({ size: 512, mtimeMs: 12345 });
    vi.spyOn(rpc, "sessionProject").mockResolvedValue({
      count: 2,
      exact: true,
      leaf: "a1",
      messages: [
        {
          role: "user",
          content: "Message Type: NEW_TASK\nTask name: /root/architect\nSender: /root\nRole: verifier\nPayload:\n请评审短链服务架构",
          timestamp: 1000,
        },
        { role: "assistant", content: [{ type: "text", text: "推荐号段发号器 + Base62 编码方案。" }], timestamp: 2000 },
      ],
    });

    await act(async () => {
      root.render(
        <SubagentSessionView
          info={{
            name: "architect",
            role: "research",
            model: "zai-coding-cn/glm-5.4",
            status: "completed",
            sessionPath: "/sessions/subagents/a1/session.jsonl",
            cwd: "/repo",
          }}
        />,
      );
    });

    expect(host.textContent).toContain("请评审短链服务架构");
    expect(host.textContent).not.toContain("Message Type:");
    expect(host.textContent).not.toContain("Task name:");
    expect(host.textContent).not.toContain("Payload:");
    expect(host.textContent).toContain("推荐号段发号器 + Base62 编码方案。");
    expect(host.textContent).toContain("独立会话");
    expect(host.textContent).toContain("glm-5.4");
  });

  test("openFile commits once, focusFile skips no-op clicks, and workspaceStore.set skips identical values", () => {
    const ws = newWorkspaceTab("/repo", "conn-main");
    useShell.setState({ workspaces: [ws], activeWorkspaceId: ws.id, entering: {} });

    let shellNotifies = 0;
    const unsubShell = useShell.subscribe(() => { shellNotifies += 1; });
    try {
      useShell.getState().openFile("subagent:agent:a1", {
        pin: true,
        name: "architect",
        subagent: { agentId: "a1", name: "architect", status: "completed" },
      });
      // 一次 openFile 只触发一次 Zustand commit（不再先 set fileOpenSeq 再 patchActive）。
      expect(shellNotifies).toBe(1);

      const wsRefAfterOpen = useShell.getState().workspaces;
      // 再次点击已经激活的同一个 tab，workspaces 引用保持不变且只更新 fileOpenSeq。
      useShell.getState().openFile("subagent:agent:a1", {
        pin: true,
        name: "architect",
        subagent: { agentId: "a1", name: "architect", status: "completed" },
      });
      expect(useShell.getState().workspaces).toBe(wsRefAfterOpen);

      shellNotifies = 0;
      const paneId = Object.keys(useShell.getState().workspaces[0]!.panes)[0]!;
      // focusFile 命中当前已聚焦文件时零通知、零重渲。
      useShell.getState().focusFile("subagent:agent:a1", paneId);
      expect(shellNotifies).toBe(0);
    } finally {
      unsubShell();
    }

    let wsNotifies = 0;
    const unsubWs = workspaceStore.subscribe(() => { wsNotifies += 1; });
    try {
      const revBefore = currentPanelRevision();
      workspaceStore.getState().set({ panel: "chat" });
      expect(currentPanelRevision()).toBe(revBefore + 1);
      expect(wsNotifies).toBe(0);
    } finally {
      unsubWs();
    }
  });
});
