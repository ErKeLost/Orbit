import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, test, vi } from "vitest";
import { workspaceStore } from "../../lib/store";
import { TranscriptSelectionMenu } from "./TranscriptSelectionMenu";

vi.mock("../../lib/native", () => ({ invoke: vi.fn(async () => { throw new Error("no asset"); }) }));

afterEach(() => {
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

const selection = (text: string) => ({ text, edge: new DOMRect(100, 200, 120, 20), backward: false });
const button = (label: string) => Array.from(document.body.querySelectorAll<HTMLButtonElement>("button")).find((item) => item.textContent?.trim() === label);

test("「添加到对话」把选区文字交给回调并收起胶囊，同时清掉选区", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  workspaceStore.setState({ ...workspaceStore.getInitialState(), cwd: "/work/app" } as never);
  const onAddToChat = vi.fn();
  const onDismiss = vi.fn();
  try {
    await act(async () => root.render(
      <QueryClientProvider client={new QueryClient()}>
        <TranscriptSelectionMenu selection={selection("这段要引用")} onDismiss={onDismiss} onAddToChat={onAddToChat} />
      </QueryClientProvider>,
    ));
    expect(button("添加到对话")).toBeTruthy();
    expect(button("在侧边聊天中提问")).toBeUndefined();
    await act(async () => button("添加到对话")!.click());
    expect(onAddToChat).toHaveBeenCalledWith("这段要引用");
    expect(onDismiss).toHaveBeenCalledOnce();
  } finally {
    await act(async () => root.unmount());
  }
});

test("「在侧边聊天中提问」等待打开：成功才收起；失败留在原处；期间禁用并显示「正在打开…」", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  workspaceStore.setState({ ...workspaceStore.getInitialState(), cwd: "/work/app" } as never);
  const onDismiss = vi.fn();
  let resolveOpen: (opened: boolean) => void = () => undefined;
  const onAskInSideChat = vi.fn(() => new Promise<boolean>((resolve) => { resolveOpen = resolve; }));
  try {
    await act(async () => root.render(
      <QueryClientProvider client={new QueryClient()}>
        <TranscriptSelectionMenu selection={selection("另一个项目")} onDismiss={onDismiss} onAskInSideChat={onAskInSideChat} />
      </QueryClientProvider>,
    ));
    await act(async () => button("在侧边聊天中提问")!.click());
    expect(onAskInSideChat).toHaveBeenCalledWith("另一个项目");
    expect(button("正在打开…")?.disabled).toBe(true);
    expect(onDismiss).not.toHaveBeenCalled();

    await act(async () => resolveOpen(false));
    expect(onDismiss).not.toHaveBeenCalled();
    expect(button("在侧边聊天中提问")?.disabled).toBe(false);

    await act(async () => button("在侧边聊天中提问")!.click());
    await act(async () => resolveOpen(true));
    expect(onDismiss).toHaveBeenCalledOnce();
  } finally {
    await act(async () => root.unmount());
  }
});
