import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { archiveSession, restoreSession, useArchivedSessionPaths } from "../../../lib/session-archive";
import { useWorkspace } from "../../../lib/store";
import { GeneralSettingsPage } from "./GeneralSettingsPage";

it("restores an archived home chat from project settings", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const initial = useWorkspace.getState();
  const homeDir = "/home/test";
  const cwd = "/work/project";
  const path = "/sessions/archived.jsonl";
  const client = new QueryClient();
  client.setQueryData(["pi", "sessions", homeDir], [{
    path, cwd: homeDir, id: "archived", name: "已完成的讨论", firstMessage: "", modified: "", messageCount: 1,
  }]);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    useWorkspace.getState().set({ cwd, homeDir });
    await act(async () => root.render(<QueryClientProvider client={client}><GeneralSettingsPage /></QueryClientProvider>));
    expect(host.textContent).not.toContain("已归档聊天");
    await act(async () => archiveSession(path));
    const summary = [...host.querySelectorAll("summary")].find(item => item.textContent?.includes("已归档聊天"));
    expect(summary).toBeDefined();
    await act(async () => summary!.click());
    const restore = host.querySelector<HTMLButtonElement>('button[aria-label="恢复聊天：已完成的讨论"]');
    expect(restore).not.toBeNull();
    await act(async () => restore!.click());
    expect(useArchivedSessionPaths.getState().has(path)).toBe(false);
    expect(host.textContent).not.toContain("已归档聊天");
  } finally {
    await act(async () => root.unmount());
    host.remove();
    restoreSession(path);
    useWorkspace.getState().set({ cwd: initial.cwd, homeDir: initial.homeDir });
    client.clear();
    vi.unstubAllGlobals();
  }
});
