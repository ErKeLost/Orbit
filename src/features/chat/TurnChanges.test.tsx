import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { workspaceStore } from "../../lib/store";
import { useShell } from "../shell/shellStore";
import { TurnChangesCard } from "./TurnChanges";



let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  workspaceStore.setState({
    ...workspaceStore.getInitialState(),
    transcript: {
      ...workspaceStore.getInitialState().transcript,
      messages: [
        { id: "u1", message: { role: "user", content: "改一下" } },
        {
          id: "a1",
          message: {
            role: "assistant",
            content: [{ type: "toolCall", id: "call-1", name: "edit", arguments: { path: "src/a.ts", oldText: "1", newText: "2" } }],
          },
        },
      ],
      tools: { "call-1": { name: "edit", details: undefined } },
    },
  } as never);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

const show = async () => act(async () => root.render(<TurnChangesCard running={false} />));

describe("本轮改动卡", () => {
  test("标题是「N 个文件改动」加总行数，一行一个文件", async () => {
    await show();
    const card = host.querySelector("[data-turn-changes]");
    expect(card?.textContent).toContain("1 个文件改动");
    expect(card?.textContent).toContain("+1");
    expect(card?.textContent).toContain("−1");
    expect(card?.textContent).toContain("src/a.ts");
    expect(card?.textContent).not.toContain("正在加载");
  });

  test("默认全部折叠，点一行才展开那次改动的 diff", async () => {
    await show();
    const row = host.querySelector<HTMLButtonElement>("[data-turn-changes] li button");
    expect(row?.getAttribute("aria-expanded")).toBe("false");
    await act(async () => row?.click());
    expect(host.querySelector("[data-turn-changes] li button")?.getAttribute("aria-expanded")).toBe("true");
  });

  test("没有改动就不出现", async () => {
    workspaceStore.setState({
      ...workspaceStore.getState(),
      transcript: { ...workspaceStore.getState().transcript, messages: [{ id: "u1", message: { role: "user", content: "聊天" } }], tools: {} },
    } as never);
    await show();
    expect(host.querySelector("[data-turn-changes]")).toBeNull();
  });

  test("「查看改动」把检视栏与侧边栏切到变更历史页", async () => {
    useShell.setState({ sessionSidebarOpen: false, sidebarTab: "files", inspectorOpen: false, inspectorTab: "explorer" });
    await show();
    const buttons = [...host.querySelectorAll("button")];
    const review = buttons.find((button) => button.textContent?.includes("查看改动"));
    await act(async () => review?.click());
    expect(useShell.getState().sessionSidebarOpen).toBe(true);
    expect(useShell.getState().sidebarTab).toBe("changes");
    expect(useShell.getState().inspectorOpen).toBe(true);
    expect(useShell.getState().inspectorTab).toBe("history");
  });
});
