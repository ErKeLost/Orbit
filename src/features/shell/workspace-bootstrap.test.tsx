import { act, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { useWorkspace } from "../../lib/store";
import { useProjects } from "../../lib/projects";
import { useWorktreeProjects } from "../../lib/worktree-projects";
import { useWorkspaceBootstrap } from "../../hooks/use-workspace-shell";

const { detect, restore, restoreHost, discovery } = vi.hoisted(() => ({
  detect: vi.fn(async () => ({ target: "desktop", platform: "macos" })),
  restore: vi.fn<() => Promise<void>>(),
  restoreHost: vi.fn(async () => null),
  discovery: { data: undefined as { cwd: string; home: string; piVersion: string; worktreeProjects?: { cwd: string; project: string; shadow?: boolean }[] } | undefined },
}));
vi.mock("../../lib/runtime-environment", () => ({ detectRuntimeEnvironment: detect }));
vi.mock("../../lib/persistent", () => ({ restorePersistentState: restore, persistState: vi.fn() }));
vi.mock("../../lib/remote-host", () => ({ restoreRemoteHost: restoreHost }));
vi.mock("../../lib/runtime-diagnostics", () => ({ useRuntimeDiscovery: () => discovery }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function Shell() {
  useWorkspaceBootstrap();
  const panel = useWorkspace(state => state.panel);
  return <button onClick={() => useWorkspace.getState().set({ panel: "settings" })}>{panel}</button>;
}

it("keeps the first click and project selection when StrictMode startup finishes later", async () => {
  const host = document.createElement("div");
  const root = createRoot(host);
  let finish!: () => void;
  restore.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
  try {
    await act(async () => root.render(<StrictMode><Shell /></StrictMode>));
    expect(detect).toHaveBeenCalledOnce();
    expect(restore).toHaveBeenCalledOnce();
    expect(restoreHost).not.toHaveBeenCalled();

    await act(async () => {
      host.querySelector("button")!.click();
      useWorkspace.getState().set({ cwd: "/chosen", workspaceMode: "project" });
      localStorage.setItem("orbit.startup.panel", "inbox");
      localStorage.setItem("pi-gui.cwd", "/saved");
      discovery.data = { cwd: "/fallback", home: "/home", piVersion: "1" };
      finish();
    });

    expect(host.textContent).toBe("settings");
    expect(useWorkspace.getState().cwd).toBe("/chosen");
    expect(useWorkspace.getState().homeDir).toBe("/home");
    expect(restoreHost).toHaveBeenCalledOnce();
  } finally {
    await act(async () => root.unmount());
    localStorage.clear();
  }
});

it.each([false, true])("restores the launch directory after restart (private shadow checkout: %s)", async shadow => {
  const host = document.createElement("div");
  const root = createRoot(host);
  const checkout = shadow ? "/shadow/worktree" : "/managed/worktree";
  const project = "/project";
  const oldOwners = useWorktreeProjects.getState();
  const oldProjects = useProjects.getState().projects;
  useProjects.setState({ projects: [] });
  useWorkspace.getState().set({ runtimeTarget: "desktop", cwd: "", workspaceMode: "project" });
  localStorage.setItem("pi-gui.cwd", checkout);
  discovery.data = { cwd: "/fallback", home: "/home", piVersion: "1", worktreeProjects: [{ cwd: checkout, project, shadow }] };
  restore.mockResolvedValue(undefined);
  try {
    await act(async () => root.render(<Shell />));
    expect(useWorkspace.getState().cwd).toBe(shadow ? project : checkout);
    expect(useProjects.getState().projects.map(p => p.path)).toEqual([project]);
  } finally {
    await act(async () => root.unmount());
    useWorktreeProjects.setState(oldOwners, true);
    useProjects.setState({ projects: oldProjects });
    localStorage.clear();
  }
});
