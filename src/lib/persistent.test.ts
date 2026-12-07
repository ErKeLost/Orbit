import { expect, test, vi } from "vitest";
import { readLocalState, writeLocalState } from "./local-state";
import { setDesktopScope } from "./rpc-connection";
import { useWorkspace } from "./store";
import { useProjects } from "./projects";
import { persistState, restorePersistentState } from "./persistent";

const nativeStore = vi.hoisted(() => ({
  entries: vi.fn(), set: vi.fn().mockResolvedValue(undefined), delete: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@tauri-apps/plugin-store", () => ({ LazyStore: class { set = nativeStore.set; entries = nativeStore.entries; delete = nativeStore.delete; } }));

test("overlapping bootstraps share one read and preserve changes made during restore", async () => {
  localStorage.clear();
  const reply = Promise.withResolvers<[string, unknown][]>();
  nativeStore.entries.mockReturnValueOnce(reply.promise);
  const pending = restorePersistentState();
  expect(restorePersistentState()).toBe(pending);
  expect(nativeStore.entries).toHaveBeenCalledTimes(1);
  localStorage.setItem("orbit.startup.panel", "notes");
  persistState("orbit.remote.hostEnabled", null);
  reply.resolve([
    ["orbit.startup.panel", "inbox"], ["orbit.remote.hostEnabled", "true"],
    ["pi-gui.cwd", "/project"], ["orbit.remote.transport", 17], ["unrelated", "ignored"],
  ]);
  await pending;
  expect(localStorage.getItem("orbit.startup.panel")).toBe("notes");
  expect(localStorage.getItem("pi-gui.cwd")).toBe("/project");
  expect(localStorage.getItem("orbit.remote.hostEnabled")).toBeNull();
  expect(localStorage.getItem("orbit.remote.transport")).toBeNull();
  expect(localStorage.length).toBe(2);
});

test("restores and switches projects when WebView storage is unavailable", async () => {
  const broken = () => { throw new DOMException("WebView storage unavailable", "QuotaExceededError"); };
  vi.stubGlobal("localStorage", { getItem: broken, setItem: broken, removeItem: broken });
  try {
    nativeStore.entries.mockResolvedValueOnce([["pi-gui.cwd", "/saved"], ["pi-gui.workspaceMode", "home"]]);
    await restorePersistentState();
    expect(readLocalState("pi-gui.cwd")).toBe("/saved");
    expect(readLocalState("pi-gui.workspaceMode")).toBe("home");

    useProjects.getState().add(["/new"]);
    setDesktopScope("/new/", "project");
    expect(useProjects.getState().projects.some(item => item.path === "/new")).toBe(true);
    expect(useWorkspace.getState()).toMatchObject({ cwd: "/new", workspaceMode: "project" });
    expect(readLocalState("pi-gui.cwd")).toBe("/new");
    expect(nativeStore.set).toHaveBeenCalledWith("pi-gui.cwd", "/new");
    expect(nativeStore.set).toHaveBeenCalledWith("pi-gui.workspaceMode", "project");
  } finally {
    vi.unstubAllGlobals();
    for (const key of ["pi-gui.cwd", "pi-gui.workspaceMode", "pi-gui.projects.v1"]) writeLocalState(key, null);
  }
});
