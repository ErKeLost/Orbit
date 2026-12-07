import { StrictMode, act, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { createStore } from "zustand/vanilla";
import { expect, test, vi } from "vitest";
import { emptyTranscript, type RpcSessionState } from "../../lib/protocol";
import { SessionScopeContext, workspaceStore, type WorkspaceStore } from "../../lib/store";
import { useFrameStream } from "./useFrameStream";

test("switching panes and revealing a hidden pane commit its latest transcript immediately", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const frames = new Map<number, FrameRequestCallback>();
  let sequence = 0;
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { frames.set(++sequence, callback); return sequence; });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
  const session = (id: string) => createStore(() => ({
    ...workspaceStore.getInitialState(),
    connectionId: id,
    state: { sessionFile: id } as RpcSessionState,
    transcript: { ...emptyTranscript(), phase: id },
  }));
  const a = session("a");
  const b = session("b");
  const commits: string[] = [];
  function Pane({ visible }: { visible: boolean }) {
    const { sessionFile, transcript } = useFrameStream(visible);
    const text = `${sessionFile}/${transcript.phase}`;
    useLayoutEffect(() => { commits.push(text); });
    return text;
  }
  const host = document.createElement("div");
  const root = createRoot(host);
  const render = (store: WorkspaceStore, visible: boolean) => act(async () => root.render(
    <StrictMode><SessionScopeContext.Provider value={store}><Pane visible={visible} /></SessionScopeContext.Provider></StrictMode>,
  ));
  try {
    await render(a, true);
    await act(async () => a.setState({ transcript: { ...emptyTranscript(), running: true, phase: "pending a" } }));
    expect(frames.size).toBe(1);
    commits.length = 0;
    await render(b, true);
    expect(frames.size).toBe(0);
    expect(new Set(commits)).toEqual(new Set(["b/b"]));

    await render(b, false);
    commits.length = 0;
    await act(async () => b.setState({ transcript: { ...emptyTranscript(), running: true, phase: "latest b" } }));
    expect(commits).toEqual([]);
    expect(frames.size).toBe(0);
    await render(b, true);
    expect(new Set(commits)).toEqual(new Set(["b/latest b"]));
    await act(async () => b.setState({ transcript: { ...emptyTranscript(), running: true, phase: "token" } }));
    await act(async () => b.setState({ transcript: { ...emptyTranscript(), running: true, phase: "another token" } }));
    expect(frames.size).toBe(1);
    await act(async () => b.setState({ state: { sessionFile: "new-file" } as RpcSessionState, transcript: { ...emptyTranscript(), phase: "ready" } }));
    expect(frames.size).toBe(0);
    expect(host.textContent).toBe("new-file/ready");
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
