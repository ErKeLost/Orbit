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
      case "list_session_worktree_refs": return { hasHead: true, refs: ["refs/heads/main", "refs/remotes/origin/main", "refs/tags/main", "refs/tags/v1"] };
      case "list_session_worktrees": return [];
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

async function openWorktreePicker() {
  const picker = await openPicker();
  const launch = [...picker.querySelectorAll("button")].find(button => button.textContent?.includes("独立工作树会话"))!;
  await act(async () => launch.click());
  await act(async () => vi.advanceTimersByTimeAsync(10));
  return document.body.querySelector<HTMLDivElement>('[role="dialog"][aria-modal="true"]')!;
}

test("offers local, remote and tag choices before searching and creates from the exact chosen ref", async () => {
  const { workspaceTabs } = await import("../shell/use-workspace-tabs");
  const opened = vi.spyOn(workspaceTabs, "openSession").mockResolvedValue();
  const standard = native.getMockImplementation()!;
  const tree = { id: "123", branch: "orbit/123", cwd: "/isolated/sub", project: "/repo", sessionPath: "/sessions/new.jsonl" };
  native.mockImplementation(async (command, args) => {
    if (command === "create_session_worktree") return tree;
    return standard(command, args);
  });
  try {
    useWorkspace.setState({ cwd: "/repo" });
    await render("/worktree");
    const modal = await openWorktreePicker();
    const search = modal.querySelector<HTMLInputElement>('input[aria-label="搜索起始版本"]')!;
    const option = (value: string) => modal.querySelector<HTMLButtonElement>(`button[title="${value}"]`)!;
    expect(search.value).toBe("");
    expect(option("HEAD").getAttribute("aria-pressed")).toBe("true");
    expect(option("refs/heads/main").textContent).toBe("main");
    expect(option("refs/remotes/origin/main").textContent).toBe("origin/main");
    expect(option("refs/tags/main").textContent).toBe("main");
    expect(native).toHaveBeenCalledWith("list_session_worktree_refs", { cwd: "/worktree" });
    expect(native).toHaveBeenCalledWith("list_session_worktrees", { project: "/repo" });

    const form = modal.querySelector("form")!;
    const [includeChanges, fetchLatest] = form.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
    await act(async () => { option("refs/remotes/origin/main").click(); fetchLatest.click(); });
    expect(fetchLatest.checked).toBe(true);
    await act(async () => option("refs/tags/main").click());
    expect(fetchLatest.disabled).toBe(true);
    expect(fetchLatest.checked).toBe(false);
    await act(async () => option("refs/remotes/origin/main").click());
    await act(async () => { includeChanges.click(); fetchLatest.click(); });
    await act(async () => form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    expect(native).toHaveBeenCalledWith("create_session_worktree", {
      project: "/repo", cwd: "/worktree", base: "refs/remotes/origin/main", includeChanges: true, fetchLatest: true,
    });
    expect(opened).toHaveBeenCalledWith({ cwd: tree.cwd, path: tree.sessionPath });
  } finally {
    opened.mockRestore();
  }
});

test("shows a failed catalog, retries and accepts a manually entered commit without submitting the form", async () => {
  const standard = native.getMockImplementation()!;
  let fail = true;
  native.mockImplementation(async (command, args) => {
    if (command === "list_session_worktree_refs" && fail) throw new Error("无法读取仓库");
    return standard(command, args);
  });
  await render();
  const modal = await openWorktreePicker();
  expect(modal.querySelector('[role="alert"]')?.textContent).toContain("无法读取仓库");
  fail = false;
  await act(async () => [...modal.querySelectorAll("button")].find(button => button.textContent === "重试")!.click());
  await act(async () => vi.advanceTimersByTimeAsync(10));
  expect(modal.querySelector('button[title="refs/heads/main"]')).toBeTruthy();
  const search = modal.querySelector<HTMLInputElement>('input[aria-label="搜索起始版本"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "d9b2abb");
    search.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(modal.querySelector('button[title="refs/heads/main"]')).toBeNull();
  const enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
  await act(async () => search.dispatchEvent(enter));
  expect(enter.defaultPrevented).toBe(true);
  expect(modal.querySelector('button[title="d9b2abb"]')?.getAttribute("aria-pressed")).toBe("true");
  expect(native).not.toHaveBeenCalledWith("create_session_worktree", expect.anything());
});

test("disables branches checked out in sibling worktrees and hides managed orbit/* branches until searched", async () => {
  const standard = native.getMockImplementation()!;
  native.mockImplementation(async (command, args) => {
    if (command === "git_branches") {
      return {
        current: "feature",
        detached: false,
        branches: [
          { name: "feature", current: true, remote: null, managedWorktree: false },
          { name: "main", current: false, remote: null, checkedOutAt: "/repo", managedWorktree: false },
          { name: "orbit/abc-123", current: false, remote: null, checkedOutAt: "/wt/abc", managedWorktree: true },
        ],
      };
    }
    return standard(command, args);
  });
  await render("/worktree");
  const dialog = await openPicker();
  const options = [...dialog.querySelectorAll<HTMLButtonElement>('button[role="option"]')];
  // Managed `orbit/*` branch is hidden until searched.
  expect(options.map(o => o.textContent)).not.toContain(expect.stringContaining("orbit/abc-123"));
  const mainBtn = options.find(o => o.textContent?.includes("main"))!;
  expect(mainBtn.disabled).toBe(true);
  expect(mainBtn.textContent).toContain("工作树占用");
});
