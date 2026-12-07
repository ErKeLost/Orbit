import { act, Profiler } from "react";
import { createRoot } from "react-dom/client";
import { expect, test, vi } from "vitest";
import { emptyTranscript } from "../../../lib/protocol";
import { patchConnectionSnapshot, snapshotListeners, snapshots } from "../../../lib/rpc";
import { workspaceStore } from "../../../lib/store";
import { newWorkspaceTab } from "../shellModel";
import { useShell } from "../shellStore";
import { TitleBar } from "./TitleBar";

vi.mock("./useWorkspaceDiff", () => ({ useWorkspaceDiff: () => undefined }));

test("streaming preserves the focused tab and commits only changed labels and working indicators", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const previousWorkspace = workspaceStore.getState();
  const previousShell = useShell.getState();
  const cwd = "/work/title-bar";
  const id = "title-bar-render-test";
  const tab = newWorkspaceTab(cwd, id);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const commit = vi.fn();
  try {
    workspaceStore.setState({ cwd, connectionId: id });
    useShell.setState({ workspaces: [tab], activeWorkspaceId: tab.id });
    patchConnectionSnapshot(id, { connection: "connecting" });
    await act(async () => root.render(<Profiler id="tabs" onRender={commit}><TitleBar railsHidden={false} /></Profiler>));
    const button = host.querySelector<HTMLButtonElement>('[role="tab"]')!;
    expect(button.querySelector(".animate-pulse")).toBeTruthy();
    button.focus();
    await act(async () => patchConnectionSnapshot(id, { statuses: { "gui-session-name": '{"name":"Review"}' } }));
    expect(button.textContent).toBe("Review");
    expect(button.querySelector(".animate-pulse")).toBeNull();
    commit.mockClear();
    for (let i = 0; i < 50; i++) {
      const transcript = emptyTranscript();
      transcript.messages.push({ id: "assistant", message: { role: "assistant", content: String(i) } });
      await act(async () => patchConnectionSnapshot(id, { transcript }));
    }
    expect(commit).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(button);
    await act(async () => patchConnectionSnapshot(id, { transcript: { ...emptyTranscript(), running: true } }));
    expect(commit).toHaveBeenCalledTimes(1);
    expect(button.title).toBe("Review · 运行中");
    await act(async () => button.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true })));
    expect(document.body.textContent).toContain("关闭其他会话");
  } finally {
    await act(async () => root.unmount());
    host.remove();
    snapshots.delete(id);
    workspaceStore.setState(previousWorkspace);
    useShell.setState(previousShell);
    vi.unstubAllGlobals();
  }
  expect(snapshotListeners.has(id)).toBe(false);
});
