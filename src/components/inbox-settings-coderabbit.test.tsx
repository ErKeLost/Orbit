import { beforeEach, expect, test, vi } from "vitest";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

/**
 * The optional review CLI is only worth mentioning if the app can tell the truth
 * about it: installed / authenticated / missing. This pins the three states to
 * the three sentences the settings page shows.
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
import { InboxSettings } from "../features/inbox/ui/InboxSettings";

async function render() {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <InboxSettings />
      </QueryClientProvider>,
    );
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 60));
  });
  return host.textContent ?? "";
}

beforeEach(() => {
  localStorage.clear();
  useWorkspace.setState({ runtimeTarget: "desktop" });
  payloads.git_github_status = { connected: true, installed: true, authenticated: true };
  payloads.gitlab_status = { connected: false, url: "" };
});

test("says the built-in protocol runs when CodeRabbit is missing", async () => {
  payloads.coderabbit_status = { installed: false, authenticated: false };
  const text = await render();
  expect(text).toContain("未安装");
  expect(text).toContain("Review 只用你自己的模型");
});

test("asks for login when the CLI is installed but not authenticated", async () => {
  payloads.coderabbit_status = { installed: true, authenticated: false };
  const text = await render();
  expect(text).toContain("未登录");
  expect(text).toContain("coderabbit auth login");
});

test("confirms the second opinion when the CLI is signed in", async () => {
  payloads.coderabbit_status = { installed: true, authenticated: true };
  const text = await render();
  expect(text).toContain("已登录");
  expect(text).toContain("coderabbit review --agent");
});
