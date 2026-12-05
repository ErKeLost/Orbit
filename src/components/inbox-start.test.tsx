import { beforeEach, expect, onTestFinished, test, vi } from "vitest";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

/**
 * Two ways an inbox item becomes agent work, both from monocode:
 * "Send to agent" and "fix the selected failing checks". Both must start a
 * *background* session and carry the item / check evidence into the prompt.
 */

const payloads: Record<string, unknown> = {};
vi.mock("@tauri-apps/api/core", () => ({
  isTauri: () => true,
  invoke: async (command: string) => {
    if (command in payloads) return payloads[command];
    throw new Error(`unmocked command ${command}`);
  },
}));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: async () => undefined }));

const openBackground = vi.hoisted(() => vi.fn(async () => "repair-connection"));
const openSession = vi.hoisted(() => vi.fn(async () => undefined));
const sendPrompt = vi.hoisted(() => vi.fn(async () => ({ disposition: "started" })));
const connectionSnapshot = vi.hoisted(() => vi.fn());
const snapshotListeners = vi.hoisted(() => new Set<() => void>());
vi.mock("../features/shell/use-workspace-tabs", () => ({
  useWorkspaceTabs: () => ({ openBackground, openSession, create: vi.fn(async () => undefined) }),
  workspaceTabs: { openBackground, openSession },
}));
vi.mock("../lib/rpc", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/rpc")>()),
  connectionSnapshot,
  connectionCwd: () => "/repo",
  sendPrompt,
  subscribeSnapshot: (_id: string, listener: () => void) => {
    snapshotListeners.add(listener);
    return () => snapshotListeners.delete(listener);
  },
}));
vi.mock("../features/chat/ChatPane", () => ({
  ChatPane: ({ paneId }: { paneId?: string }) => <div data-chat-pane={paneId} />,
}));

import { useWorkspace } from "../lib/store";
import { InboxView } from "../features/inbox/InboxView";

const pr = {
  kind: "pr",
  number: 42,
  title: "修复 CI 失败",
  url: "https://github.com/o/r/pull/42",
  state: "open",
  updatedAt: "2026-11-30T06:00:00Z",
  labels: [],
  assignees: [],
  draft: false,
  repo: "o/r",
};

beforeEach(() => {
  localStorage.clear();
  openBackground.mockClear();
  sendPrompt.mockClear();
  snapshotListeners.clear();
  connectionSnapshot.mockReturnValue({
    connection: "online",
    state: { sessionFile: "/repo/repair.jsonl" },
    transcript: { running: false },
    dialogs: [],
  });
  useWorkspace.setState({
    runtimeTarget: "desktop",
    cwd: "/repo",
    homeDir: "/home",
    workspaceMode: "project",
    panel: "inbox",
  });
  payloads.git_github_status = { connected: true, installed: true, authenticated: true };
  payloads.git_github_repo = "o/r";
  payloads.git_github_work_items = [pr];
  payloads.git_github_work_item_details = {
    body: "CI 挂了，帮忙修一下。",
    author: "guoxin",
    authorAvatarUrl: "",
    baseRefName: "main",
    headRefName: "fix-ci",
    reviewDecision: "",
  };
  payloads.git_github_work_item_thread = { comments: [], commits: [], truncated: false, reviewDecision: "", baseRefName: "", headRefName: "" };
  payloads.git_github_pr_diff = { additions: 1, deletions: 1, files: [], patch: "", truncated: false };
  payloads.git_github_pr_checks = {
    headOid: "abc1234",
    checks: [
      { name: "lint", workflow: "ci", state: "fail", url: "https://github.com/o/r/actions/runs/1", startedAt: null, completedAt: null },
      { name: "test", workflow: "ci", state: "pass", url: null, startedAt: null, completedAt: null },
    ],
  };
});

async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 60));
  });
}

async function openPr() {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  onTestFinished(async () => {
    await act(async () => root.unmount());
    client.clear();
    host.remove();
  });
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <InboxView />
      </QueryClientProvider>,
    );
  });
  const row = await vi.waitFor(async () => {
    await act(async () => {});
    const button = [...host.querySelectorAll("button")].find(button => button.textContent?.includes(pr.title));
    if (!button) throw new Error("Waiting for the fixture PR to render");
    return button;
  });
  await act(async () => {
    row.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  await settle();
  return { host, client };
}

test("Send to agent starts a background session with the item in the prompt", async () => {
  const { host } = await openPr();
  const start = host.querySelector("[data-inbox-start]") as HTMLElement;
  expect(start, "Send to agent button").toBeTruthy();
  await act(async () => {
    start.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  await settle();
  expect(openBackground).toHaveBeenCalledTimes(1);
  const [cwd, options] = openBackground.mock.calls[0] as unknown as [string, { prompt: string }];
  expect(cwd).toBe("/repo");
  expect(options.prompt).toContain("o/r#42");
  expect(options.prompt).toContain("https://github.com/o/r/pull/42");
  expect(options.prompt).toContain("不要提交或推送");
});

test("the checks tab hands the failing checks to a background repair session", async () => {
  const { host, client } = await openPr();
  const checksTab = [...host.querySelectorAll('[role="tab"]')].find((tab) => tab.textContent?.startsWith("检查")) as HTMLElement;
  await act(async () => {
    checksTab.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  await settle();

  // The monocode-style checks tab lists the failure and offers the repair picker.
  expect(host.textContent).toContain("lint");
  const fix = host.querySelector('[aria-label="用 AI 修复 lint"]') as HTMLElement;
  expect(fix, "per-check fix button").toBeTruthy();
  await act(async () => {
    fix.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  await settle();

  // The picker defaults to a new background session; confirming starts it.
  const start = [...document.querySelectorAll("button")].find((button) => button.textContent?.includes("开始修复")) as HTMLElement | undefined;
  expect(start, "repair form start button").toBeTruthy();
  await act(async () => {
    start!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  await settle();
  await settle();

  expect(openBackground).toHaveBeenCalledTimes(1);
  const [command, connectionId] = sendPrompt.mock.calls[0] as unknown as [{ message: string }, string];
  expect(connectionId).toBe("repair-connection");
  expect(command.message).toContain("Fix the selected failed CI checks for o/r PR #42");
  expect(command.message).toContain("Checked commit: abc1234");
  expect(command.message).toContain("lint");
  expect(command.message).not.toContain('"name":"test"');
  expect(command.message).toContain("Do not commit or push unless asked.");
  expect(host.textContent).toContain("修复进行中");
  await act(async () => {
    for (const listener of snapshotListeners) {
      connectionSnapshot.mockReturnValue({ connection: "online", transcript: { running: true } });
      listener();
      connectionSnapshot.mockReturnValue({ connection: "online", transcript: { running: false, error: null } });
      listener();
    }
  });
  expect(host.textContent).toContain("等待新的 CI 结果");
  expect(host.querySelector('[aria-label="修复进度"]')?.textContent).not.toContain("CI 通过");
  await act(async () => {
    client.setQueryData(["inbox", "checks", "github", "o/r", 42], {
      headOid: "new-sha",
      checks: [{ name: "lint", workflow: "ci", state: "pass", url: null, startedAt: new Date(Date.now() + 1_000).toISOString(), completedAt: null }],
    });
  });
  await settle();
  expect(host.querySelector('[aria-label="修复进度"]')?.textContent).toContain("CI 通过");
});
