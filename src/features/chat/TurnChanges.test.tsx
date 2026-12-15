import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { workspaceStore } from "../../lib/store";
import { newWorkspaceTab, useShell } from "../shell/shellStore";
import { TurnChangesCard } from "./TurnChanges";
import { turnDiffSnapshot } from "./turnDiffTab";
import { invoke } from "../../lib/native";

vi.mock("../../lib/native", () => ({ invoke: vi.fn() }));

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.mocked(invoke).mockReset().mockResolvedValue([]);
  workspaceStore.setState({
    ...workspaceStore.getInitialState(),
    cwd: "/work/app",
    transcript: {
      ...workspaceStore.getInitialState().transcript,
      messages: [
        { id: "u1", message: { role: "user", content: "改一下" } },
        {
          id: "a1",
          message: {
            role: "assistant",
            content: [{ type: "toolCall", id: "call-1", name: "edit", arguments: { path: "/work/app/src/a.ts", oldText: "1", newText: "2" } }],
          },
        },
      ],
      tools: { "call-1": { name: "edit", details: undefined } },
    },
  } as never);
  const workspace = newWorkspaceTab("/work/app", "c1");
  useShell.setState({ workspaces: [workspace], activeWorkspaceId: workspace.id, entering: {} });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

/** 卡片拿的是「这一轮自己的消息」，和 AssistantTurn 传进来的一样。 */
const items = () => workspaceStore.getState().transcript.messages.filter((item) => item.message.role !== "user");
const tools = () => workspaceStore.getState().transcript.tools;
const show = async () => act(async () => root.render(<TurnChangesCard items={items()} tools={tools()} />));
const header = () => host.querySelector<HTMLButtonElement>("[data-turn-changes] button[aria-expanded]");
const rows = () => [...host.querySelectorAll<HTMLButtonElement>("[data-turn-changes] li button")];
const openedTabs = () => {
  const workspace = useShell.getState().workspaces[0]!;
  return Object.values(workspace.panes).flatMap((pane) => pane.files);
};

describe("本轮改动卡", () => {
  test("默认收起：居中紧凑单行，不带「本轮仍在进行」等冗余文案，文件列表点了向上展开", async () => {
    await show();
    const card = host.querySelector("[data-turn-changes]");
    expect(card?.className).toContain("justify-center");
    expect(card?.textContent).toContain("1 个文件改动");
    expect(card?.textContent).toContain("+1");
    expect(card?.textContent).toContain("−1");
    expect(card?.textContent).not.toContain("本轮仍在进行");
    expect(header()?.getAttribute("aria-expanded")).toBe("false");
    expect(rows()).toHaveLength(0);
    expect(card?.textContent).not.toContain("src/a.ts");

    await act(async () => header()?.click());
    expect(header()?.getAttribute("aria-expanded")).toBe("true");
    expect(rows()).toHaveLength(1);
    // 文件列表在切换栏上方展开，保持底部操作条位置不跳动。
    const inner = card?.firstElementChild;
    expect(inner?.firstElementChild?.tagName).toBe("UL");
    // 路径相对项目目录显示，别把 /work/app 前缀重复十几遍。
    expect(rows()[0]?.textContent).toContain("src/a.ts");
    expect(rows()[0]?.textContent).not.toContain("/work/app/");
  });

  test("点一行不在卡片里展开 diff，而是在右侧编辑面板里开「本轮改动」标签页", async () => {
    await show();
    await act(async () => header()?.click());
    await act(async () => rows()[0]?.click());

    const tabs = openedTabs();
    expect(tabs).toHaveLength(1);
    expect(tabs[0]?.path).toBe("/work/app/src/a.ts");
    expect(tabs[0]?.turn).toBe("turn:1");
    expect(tabs[0]?.diff).toBeUndefined();
    // 标签页拿的是打开那一刻的快照：下一轮换了卡片，这里仍是这一轮的改动。
    const snapshot = tabs[0]?.turn ? turnDiffSnapshot(tabs[0].turn) : undefined;
    expect(snapshot?.changes).toHaveLength(1);
    expect(snapshot?.changes[0]).toMatchObject({ kind: "snippet", before: "1", after: "2" });
    // 卡片本身只剩文件行，没有行内 diff。
    expect(host.querySelector("[data-turn-changes] .code-change")).toBeNull();
    expect(rows()[0]?.getAttribute("aria-expanded")).toBeNull();
  });

  test("再点一次标题收起", async () => {
    await show();
    await act(async () => header()?.click());
    expect(rows()).toHaveLength(1);
    await act(async () => header()?.click());
    expect(rows()).toHaveLength(0);
  });

  test("下一轮是另一个组件实例：不继承上一轮展开的文件列表", async () => {
    await show();
    await act(async () => header()?.click());
    expect(rows()).toHaveLength(1);
    // AssistantTurn 每一轮各渲染一个卡片，传进来的 items 就是那一轮自己的消息。
    const nextTurn = [{
      id: "a2",
      message: {
        role: "assistant" as const,
        content: [{ type: "toolCall" as const, id: "call-2", name: "edit", arguments: { path: "/work/app/src/b.ts", oldText: "x", newText: "y" } }],
      },
    }];
    workspaceStore.setState({
      ...workspaceStore.getState(),
      transcript: {
        ...workspaceStore.getState().transcript,
        tools: { ...workspaceStore.getState().transcript.tools, "call-2": { name: "edit", details: undefined } },
      },
    } as never);
    // 换轮时通过 key 重建实例：不继承上一轮展开的文件列表。
    await act(async () => root.render(<TurnChangesCard key="next-turn" items={nextTurn as never} tools={tools()} />));
    expect(header()?.getAttribute("aria-expanded")).toBe("false");
    expect(rows()).toHaveLength(0);
    await act(async () => header()?.click());
    expect(rows()).toHaveLength(1);
    expect(rows()[0]?.textContent).toContain("src/b.ts");
  });

  test("没有改动就不出现", async () => {
    workspaceStore.setState({
      ...workspaceStore.getState(),
      transcript: { ...workspaceStore.getState().transcript, messages: [{ id: "u1", message: { role: "user", content: "聊天" } }], tools: {} },
    } as never);
    await show();
    expect(host.querySelector("[data-turn-changes]")).toBeNull();
  });

  test("「查看改动」直接打开本轮对应文件的改动标签页", async () => {
    await show();
    const buttons = [...host.querySelectorAll("button")];
    const review = buttons.find((button) => button.textContent?.includes("查看改动"));
    await act(async () => review?.click());
    const tabs = openedTabs();
    expect(tabs).toHaveLength(1);
    expect(tabs[0]?.path).toBe("/work/app/src/a.ts");
    expect(tabs[0]?.turn).toMatch(/^turn:\d+$/);
    const snapshot = tabs[0]?.turn ? turnDiffSnapshot(tabs[0].turn) : undefined;
    expect(snapshot?.changes).toHaveLength(1);
    expect(snapshot?.additions).toBe(1);
    expect(snapshot?.deletions).toBe(1);
  });

  test("tool 只用了 bash 改文件时，用 shadow checkpoint 的 tree diff 补上本轮改动", async () => {
    workspaceStore.setState({
      ...workspaceStore.getState(),
      transcript: {
        ...workspaceStore.getState().transcript,
        messages: [
          { id: "u1", message: { role: "user", content: "用脚本改文件" } },
          { id: "a1", message: { role: "assistant", content: [{ type: "toolCall", id: "call-bash", name: "bash", arguments: { command: "python3 patch.py" } }] } },
          { id: "r1", message: { role: "toolResult", toolCallId: "call-bash", toolName: "bash", content: "ok" } },
        ],
        tools: { "call-bash": { name: "bash", details: undefined } },
      },
    } as never);
    vi.mocked(invoke).mockResolvedValue([
      { path: "/work/app/src/from-bash.ts", additions: 3, deletions: 1, patch: "diff --git a/src/from-bash.ts b/src/from-bash.ts\n--- a/src/from-bash.ts\n+++ b/src/from-bash.ts\n@@ -1 +1 @@\n-old\n+new" },
    ]);
    await act(async () => root.render(<TurnChangesCard items={items()} tools={tools()} sessionId="session-1" sinceMs={1000} running={false} />));
    expect(invoke).toHaveBeenCalledWith("shadow_git_turn_changes", { sessionId: "session-1", sinceMs: 1000 });
    expect(host.querySelector("[data-turn-changes]")?.textContent).toContain("1 个文件改动");
    await act(async () => header()?.click());
    expect(rows()).toHaveLength(1);
    expect(rows()[0]?.textContent).toContain("src/from-bash.ts");
    expect(rows()[0]?.textContent).toContain("+3");
    expect(rows()[0]?.textContent).toContain("−1");
  });
});
