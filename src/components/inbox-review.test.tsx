import { beforeEach, expect, test, vi } from "vitest";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

/**
 * The Review action is a sibling of Ask: same docked pane, different opening
 * move. Opening it must start the review protocol by itself (once), carrying the
 * item and its description — a review the user has to prompt manually is just
 * Ask with extra steps.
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

const sendPrompt = vi.hoisted(() => vi.fn(async () => ({ disposition: "started" })));
const ensureSessionModes = vi.hoisted(() => vi.fn(async () => undefined));
const openWorkspaceConnection = vi.hoisted(() => vi.fn(async () => "review-connection"));
const onlineSnapshot = {
  connection: "online",
  state: { sessionFile: "/sessions/review.jsonl" },
  transcript: { messages: [], running: false, submitted: false },
};

vi.mock("../lib/rpc", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/rpc")>()),
  sendPrompt,
  ensureSessionModes,
  openWorkspaceConnection,
  closeWorkspaceConnection: async () => undefined,
  connectionSnapshot: () => onlineSnapshot,
}));

vi.mock("../features/chat/ChatPane", () => ({
  ChatPane: ({ paneId }: { paneId?: string }) => <div data-chat-pane={paneId} />,
}));

import { useWorkspace } from "../lib/store";
import { InboxView } from "../features/inbox/InboxView";

const row = {
  kind: "pr",
  number: 637,
  title: "Draft: feat(sandbox): 接入 SRT 沙盒",
  url: "http://git.dcloud.io/ide-extensions/hbuilderx-ai-chat/-/merge_requests/637",
  state: "open",
  updatedAt: "2026-11-30T06:00:00Z",
  labels: [],
  assignees: [],
  draft: true,
  repo: "ide-extensions/hbuilderx-ai-chat",
  attentionReason: "review_requested",
};

beforeEach(() => {
  localStorage.clear();
  sendPrompt.mockClear();
  ensureSessionModes.mockClear();
  openWorkspaceConnection.mockClear();
  useWorkspace.setState({
    runtimeTarget: "desktop",
    cwd: "/Users/dcloud/hbuilderx-ai-chat",
    homeDir: "/Users/erkelost",
    workspaceMode: "project",
    panel: "inbox",
  });
  payloads.gitlab_status = { connected: true, url: "http://git.dcloud.io" };
  payloads.gitlab_list_todos = [row];
  payloads.gitlab_repo = row.repo;
  payloads.gitlab_list_work_items = [];
  payloads.gitlab_work_item_details = {
    body: "## 背景\n\n接入 SRT 沙盒，修掉启动竞争。",
    author: "guoxin",
    authorAvatarUrl: "",
    baseRefName: "dev",
    headRefName: "feat/srt",
    reviewDecision: "",
  };
  payloads.gitlab_work_item_thread = { comments: [], truncated: false, reviewDecision: "", baseRefName: "", headRefName: "" };
  payloads.gitlab_mr_diff = { additions: 1, deletions: 1, files: [], patch: "", truncated: false };
  // Default path: our own model, no optional CLI.
  payloads.coderabbit_status = { installed: false, authenticated: false };
});

async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 80));
  });
}

async function openItem() {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <InboxView />
      </QueryClientProvider>,
    );
  });
  await settle();
  const gitlabTab = [...host.querySelectorAll('[role="tab"]')].find((tab) => tab.textContent === "GitLab") as HTMLElement;
  await act(async () => {
    gitlabTab.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  await settle();
  const listRow = [...host.querySelectorAll("button")].find((button) => button.textContent?.includes("SRT 沙盒")) as HTMLElement;
  await act(async () => {
    listRow.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  await settle();
  return host;
}

test("Review opens its own pane and starts the protocol once", async () => {
  const host = await openItem();
  const review = host.querySelector("[data-inbox-review]") as HTMLElement;
  expect(review, "Review button").toBeTruthy();
  await act(async () => {
    review.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  await settle();
  await settle();

  expect(host.textContent).toContain("Review · ide-extensions/hbuilderx-ai-chat#637");
  expect(openWorkspaceConnection).toHaveBeenCalledTimes(1);
  expect(sendPrompt).toHaveBeenCalledTimes(1);
  const [command, target] = sendPrompt.mock.calls[0] as unknown as [{ message: string }, string];
  expect(target).toBe("review-connection");
  expect(command.message).toContain("# Code review protocol");
  expect(command.message).toContain('"ref":"ide-extensions/hbuilderx-ai-chat#637"');
  expect(command.message).toContain("接入 SRT 沙盒，修掉启动竞争。");
});

test("Ask still opens a plain conversation without sending anything", async () => {
  const host = await openItem();
  const ask = host.querySelector("[data-inbox-ask]") as HTMLElement;
  await act(async () => {
    ask.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  await settle();
  await settle();
  expect(host.textContent).toContain("Ask · ide-extensions/hbuilderx-ai-chat#637");
  expect(sendPrompt).not.toHaveBeenCalled();
});
