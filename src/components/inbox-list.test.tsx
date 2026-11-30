import { beforeEach, expect, test, vi } from "vitest";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

/**
 * List surface: a row has to say what it is and why it is here, and the filter
 * menu has to actually narrow the list. Both are pure render behaviour, so they
 * are checked against the real component with a stubbed backend.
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

import { useWorkspace } from "../lib/store";
import { InboxView } from "../features/inbox/InboxView";

const row = {
  kind: "pr",
  number: 637,
  title: "Draft: feat(sandbox): 接入 SRT 沙盒",
  url: "http://git.dcloud.io/ide-extensions/hbuilderx-ai-chat/-/merge_requests/637",
  state: "open",
  updatedAt: "2026-11-30T06:00:00Z",
  labels: [{ name: "sandbox", color: "fca326" }],
  assignees: [],
  draft: true,
  repo: "ide-extensions/hbuilderx-ai-chat",
  attentionReason: "review_requested",
};

beforeEach(() => {
  localStorage.clear();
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
});

async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 60));
  });
}

async function mount() {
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
  return host;
}

test("a GitLab row names its kind, ref and why it needs you", async () => {
  const host = await mount();
  const text = host.textContent ?? "";
  expect(text).toContain("Merge request · ide-extensions/hbuilderx-ai-chat#637 · 等待你评审");
  expect(text).toContain("sandbox");
});

test("the filter menu narrows the list to unseen items", async () => {
  const host = await mount();
  expect(host.textContent).toContain("接入 SRT 沙盒");
  const funnel = [...host.querySelectorAll("button")].find((button) => button.getAttribute("aria-label") === "筛选") as HTMLElement;
  await act(async () => {
    funnel.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  await settle();
  expect(host.textContent).toContain("只看新内容");
  const unseen = [...host.querySelectorAll('[role="menuitemradio"]')].find((item) => item.textContent?.includes("只看新内容")) as HTMLElement;
  await act(async () => {
    unseen.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  await settle();
  // The first snapshot seeded the list as read, so nothing is new yet.
  expect(host.textContent).toContain("没有新内容");
});

test("switching the kind filter to issues empties a PR-only list", async () => {
  const host = await mount();
  const funnel = [...host.querySelectorAll("button")].find((button) => button.getAttribute("aria-label") === "筛选") as HTMLElement;
  await act(async () => {
    funnel.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  await settle();
  const issue = [...host.querySelectorAll('[role="menuitemradio"]')].find((item) => item.textContent?.trim() === "Issue") as HTMLElement;
  await act(async () => {
    issue.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  await settle();
  expect(host.textContent).not.toContain("接入 SRT 沙盒");
});
