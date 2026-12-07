import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { invoke } from "../../lib/native";
import { useWorkspace } from "../../lib/store";
import { BranchPicker } from "./BranchPicker";

vi.mock("../../lib/native", () => ({ invoke: vi.fn() }));
const native = vi.mocked(invoke);
const original = useWorkspace.getState();
let host: HTMLDivElement;
let root: Root;
let client: QueryClient;
let branches: Record<string, string>;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useWorkspace.setState({ runtimeTarget: "desktop" });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  branches = { "/repo": "main", "/worktree": "worktree-branch" };
  native.mockImplementation(async (command, args) => {
    const cwd = String(args?.cwd);
    switch (command) {
      case "git_current_branch": return branches[cwd];
      case "git_branches": return { branches: ["main", "feature"].map(name => ({ name, current: branches[cwd] === name, remote: null })) };
      case "git_checkout":
      case "git_create_branch":
        branches[cwd] = String(args?.name);
        return branches[cwd];
      default: throw new Error(`Unexpected Git command ${command}`);
    }
  });
});

afterEach(async () => {
  await act(async () => root.unmount());
  client.clear();
  host.remove();
  useWorkspace.setState(original);
  vi.resetAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function render(cwd = "/repo") {
  await act(async () => root.render(<QueryClientProvider client={client}><BranchPicker key={cwd} cwd={cwd} /></QueryClientProvider>));
  await act(async () => vi.advanceTimersByTimeAsync(10));
}

function trigger() {
  return host.querySelector<HTMLButtonElement>("button");
}

async function openPicker() {
  await act(async () => trigger()!.click());
  await act(async () => vi.advanceTimersByTimeAsync(10));
  return document.querySelector('[role="dialog"][aria-label="分支"]')!;
}

test("allows browsing branches while running and prevents checkout or creation by mouse and keyboard", async () => {
  useWorkspace.setState({ transcript: { ...original.transcript, running: true } });
  await render();
  const dialog = await openPicker();
  const search = dialog.querySelector("input")!;
  const feature = dialog.querySelector<HTMLButtonElement>('button[role="option"][aria-selected="false"]')!;
  expect(feature.textContent).toBe("feature");
  expect(feature.disabled).toBe(true);
  await act(async () => feature.click());
  const searchFor = async (value: string) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, value);
    search.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const enter = async () => act(async () => {
    search.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  await searchFor("feature");
  expect(dialog.querySelectorAll('[role="option"]')).toHaveLength(1);
  await enter();
  expect(native).not.toHaveBeenCalledWith("git_checkout", expect.anything());

  await searchFor("new-branch");
  expect(dialog.textContent).toContain("没有匹配的分支");
  expect(dialog.textContent).not.toContain("创建分支 new-branch");
  await enter();
  expect(native).not.toHaveBeenCalledWith("git_create_branch", expect.anything());

  await act(async () => useWorkspace.setState({ transcript: original.transcript }));
  expect(dialog.textContent).toContain("创建分支 new-branch");
  await searchFor("feature");
  await enter();
  await act(async () => vi.advanceTimersByTimeAsync(10));
  expect(native).toHaveBeenCalledWith("git_checkout", { cwd: "/repo", name: "feature", remote: null });
  expect(trigger()?.textContent).toBe("feature");
  expect(document.body.contains(dialog)).toBe(false);
});

test("refreshes the current branch while the picker is closed and keeps worktrees separate", async () => {
  await render();
  expect(trigger()?.textContent).toBe("main");
  branches["/repo"] = "feature";
  await act(async () => vi.advanceTimersByTimeAsync(1_010));
  expect(trigger()?.textContent).toBe("feature");
  expect(native).not.toHaveBeenCalledWith("git_branches", expect.anything());

  const dialog = await openPicker();
  expect(dialog.querySelector('[aria-selected="true"]')?.textContent).toBe("feature");
  branches["/repo"] = "main";
  await act(async () => vi.advanceTimersByTimeAsync(1_010));
  expect(dialog.querySelector('[aria-selected="true"]')?.textContent).toBe("main");

  await render("/worktree");
  expect(trigger()?.textContent).toBe("worktree-branch");
});

test("creates a separate session at the requested Git ref and opens the checkout cwd", async () => {
  const { workspaceTabs } = await import("../shell/use-workspace-tabs");
  const opened = vi.spyOn(workspaceTabs, "openSession").mockResolvedValue();
  const standard = native.getMockImplementation()!;
  const tree = { id: "123", branch: "orbit/123", cwd: "/isolated/sub", project: "/repo", sessionPath: "/sessions/new.jsonl" };
  native.mockImplementation(async (command, args) => {
    if (command === "create_session_worktree") return tree;
    if (command === "list_session_worktrees") return [];
    return standard(command, args);
  });
  try {
    useWorkspace.setState({ cwd: "/repo" });
    await render();
    const dialog = await openPicker();
    const launch = [...dialog.querySelectorAll("button")].find(button => button.textContent?.includes("独立工作树会话"))!;
    await act(async () => launch.click());
    await act(async () => vi.advanceTimersByTimeAsync(10));
    const form = document.body.querySelector("form")!;
    const base = form.querySelector<HTMLInputElement>("input[list]")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(base, "release-1");
      base.dispatchEvent(new Event("input", { bubbles: true }));
      for (const checkbox of form.querySelectorAll<HTMLInputElement>("input[type=checkbox]")) checkbox.click();
    });
    await act(async () => form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    expect(native).toHaveBeenCalledWith("create_session_worktree", { project: "/repo", cwd: "/repo", base: "release-1", includeChanges: true, fetchLatest: true });
    expect(opened).toHaveBeenCalledWith({ cwd: tree.cwd, path: tree.sessionPath });
  } finally {
    opened.mockRestore();
  }
});
