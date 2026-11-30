import { beforeEach, expect, test, vi } from "vitest";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

/**
 * Loose wiring probe for the inbox: clicking a GitLab row must never blank the
 * app, and the Ask button must open a conversation for that item.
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

const openWorkspaceConnection = vi.hoisted(() => vi.fn(async () => "ask-connection"));
const closeWorkspaceConnection = vi.hoisted(() => vi.fn(async () => undefined));

vi.mock("../lib/rpc", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/rpc")>()),
  openWorkspaceConnection,
  closeWorkspaceConnection,
}));

vi.mock("../features/chat/ChatPane", () => ({
  ChatPane: ({ paneId }: { paneId?: string }) => <div data-chat-pane={paneId} />,
}));

import { useWorkspace } from "../lib/store";
import { inboxAskFor } from "../lib/inbox-ask";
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
  openWorkspaceConnection.mockClear();
  closeWorkspaceConnection.mockClear();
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
    body: "## 背景\n\n接入 SRT 沙盒。",
    author: "guoxin",
    authorAvatarUrl: "",
    baseRefName: "dev",
    headRefName: "feat/srt",
    reviewDecision: "",
  };
  // No `commits`: exactly what the GitLab backend serializes.
  payloads.gitlab_work_item_thread = { comments: [], truncated: false, reviewDecision: "", baseRefName: "", headRefName: "" };
  payloads.gitlab_mr_diff = {
    additions: 1,
    deletions: 1,
    files: [{ path: "a.ts", additions: 1, deletions: 1 }],
    patch: "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-a\n+b\n",
    truncated: false,
  };
});

async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 60));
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

test("a GitLab thread that carries no commits renders in the summary", async () => {
  const host = await openItem();
  expect(host.textContent).toContain("接入 SRT 沙盒");
  expect(host.textContent).toContain("还没有讨论");
});

test("Ask opens a background conversation bound to the item", async () => {
  const host = await openItem();
  const ask = [...host.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Ask") as HTMLElement;
  expect(ask, "Ask button in the detail header").toBeTruthy();
  await act(async () => {
    ask.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  await settle();
  expect(openWorkspaceConnection).toHaveBeenCalledTimes(1);
  const [cwd, , options] = openWorkspaceConnection.mock.calls[0] as unknown as [string, string, { background?: boolean }];
  expect(cwd).toBe("/Users/dcloud/hbuilderx-ai-chat");
  expect(options.background).toBe(true);
  expect(host.textContent).toContain("Ask · ide-extensions/hbuilderx-ai-chat#637");
  expect(host.querySelector("[data-chat-pane]")).not.toBeNull();
  const context = inboxAskFor("ask-connection");
  expect(context?.url).toBe(row.url);
  expect(context?.title).toBe(row.title);
});
