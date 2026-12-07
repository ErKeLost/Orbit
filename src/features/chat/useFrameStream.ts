import { startTransition, useLayoutEffect, useState } from "react";
import { useWorkspaceStore, type WorkspaceStore } from "../../lib/store";

function readFrame(store: WorkspaceStore, visible: boolean) {
  const state = store.getState();
  return { store, visible, transcript: state.transcript, sessionFile: state.state?.sessionFile };
}

/** Coalesce running updates per animation frame and catch up on the first visible render. */
export function useFrameStream(visible: boolean) {
  const store = useWorkspaceStore();
  const [frame, setFrame] = useState(() => readFrame(store, visible));
  // Capture the file and messages together. Switching scope or revealing a pane
  // must never commit a previous visit's transcript under the new title.
  const changed = frame.store !== store || frame.visible !== visible;
  const view = changed ? readFrame(store, visible) : frame;
  if (changed) setFrame(view);

  useLayoutEffect(() => {
    if (!visible) return;
    let pending: number | undefined;
    const commit = () => {
      pending = undefined;
      const next = readFrame(store, visible);
      setFrame(current => current.store === store && current.visible === visible &&
        current.transcript === next.transcript && current.sessionFile === next.sessionFile ? current : next);
    };
    const unsubscribe = store.subscribe((state, previous) => {
      const switched = state.connectionId !== previous.connectionId || state.state?.sessionFile !== previous.state?.sessionFile;
      if (!switched && state.transcript === previous.transcript) return;
      if (switched || !state.transcript.running) {
        if (pending !== undefined) cancelAnimationFrame(pending);
        commit();
      } else if (pending === undefined) {
        pending = requestAnimationFrame(() => startTransition(commit));
      }
    });
    // An event can land between rendering and installing the listener.
    commit();
    return () => {
      unsubscribe();
      if (pending !== undefined) cancelAnimationFrame(pending);
    };
  }, [store, visible]);
  return view;
}
