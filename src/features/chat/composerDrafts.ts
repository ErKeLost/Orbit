import { useCallback, useSyncExternalStore } from "react";
import type { Attachment } from "./composerModel";

type ComposerDraft = { text: string; attachments: readonly Attachment[] };
const EMPTY_DRAFT: ComposerDraft = { text: "", attachments: [] };
const drafts = new Map<string, ComposerDraft>();
const listeners = new Map<string, Set<() => void>>();
const INACTIVE_DRAFT_LIMIT = 4;

function pruneDrafts() {
  const inactive = [...drafts.keys()].filter((key) => !listeners.has(key));
  for (const key of inactive.slice(0, -INACTIVE_DRAFT_LIMIT)) drafts.delete(key);
}

export function readComposerDraft(key: string): ComposerDraft {
  return drafts.get(key) ?? EMPTY_DRAFT;
}

/** Write to the owning session at the time of the edit, even if its view has unmounted. */
export function updateComposerDraft(key: string, update: (draft: ComposerDraft) => ComposerDraft): void {
  const previous = readComposerDraft(key);
  const next = update(previous);
  if (next.text === previous.text && next.attachments === previous.attachments) return;
  drafts.delete(key);
  if (next.text || next.attachments.length) drafts.set(key, next);
  pruneDrafts();
  listeners.get(key)?.forEach((listener) => listener());
}

/** Adopt input typed while a connection was starting, once it reports its session. */
export function moveComposerDraft(from: string, to: string): void {
  if (!drafts.has(from) || from === to) return;
  const pending = readComposerDraft(from);
  drafts.delete(from);
  updateComposerDraft(to, (draft) => ({
    text: pending.text + draft.text,
    attachments: [...pending.attachments, ...draft.attachments],
  }));
  listeners.get(from)?.forEach((listener) => listener());
}

export function useComposerDraft<T>(key: string, select: (draft: ComposerDraft) => T): T {
  const subscribe = useCallback((listener: () => void) => {
    const group = listeners.get(key) ?? new Set();
    listeners.set(key, group);
    group.add(listener);
    return () => {
      group.delete(listener);
      if (group.size > 0) return;
      listeners.delete(key);
      pruneDrafts();
    };
  }, [key]);
  const read = () => select(readComposerDraft(key));
  return useSyncExternalStore(subscribe, read, read);
}
