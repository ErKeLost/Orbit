import { act, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { expect, test, vi } from "vitest";
import { patchConnectionSnapshot, snapshotListeners, snapshots } from "../../lib/rpc";
import { useWorkspace, useWorkspaceStore, workspaceStore } from "../../lib/store";
import { SessionScope } from "./session-scope";

test("a kept-alive pane sees global preferences, ignores other drafts and releases its listener", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const previous = workspaceStore.getState();
  const id = "background-pane";
  const globalId = "foreground-pane";
  const host = document.createElement("div");
  const root = createRoot(host);
  let renders = 0;
  function Probe() {
    renders++;
    const scoped = useWorkspaceStore();
    expect(scoped.getState()).toBe(scoped.getState());
    const draft = useWorkspace(state => state.draft);
    const platform = useWorkspace(state => state.runtimePlatform);
    return <span>{platform}/{draft}</span>;
  }
  try {
    workspaceStore.setState({ connectionId: globalId, runtimePlatform: "unknown", draft: "elsewhere" });
    patchConnectionSnapshot(id, { draft: "local" });
    await act(async () => root.render(<StrictMode><SessionScope connectionId={id}><Probe /></SessionScope></StrictMode>));
    expect(host.textContent).toBe("unknown/local");
    expect(snapshotListeners.get(id)?.size).toBe(1);
    const count = renders;
    await act(async () => workspaceStore.setState({ draft: "typing elsewhere" }));
    expect(renders).toBe(count);
    await act(async () => workspaceStore.setState({ runtimePlatform: "macos" }));
    expect(host.textContent).toBe("macos/local");
    await act(async () => patchConnectionSnapshot(id, { draft: "updated" }));
    expect(host.textContent).toBe("macos/updated");
  } finally {
    await act(async () => root.unmount());
    workspaceStore.setState(previous);
    snapshots.delete(id);
    vi.unstubAllGlobals();
  }
  expect(snapshotListeners.has(id)).toBe(false);
});
