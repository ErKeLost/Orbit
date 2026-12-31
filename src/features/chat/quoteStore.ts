import { useSyncExternalStore } from "react";
import { workspaceStore } from "../../lib/store";
import { sessionComposerKey } from "./composerModel";
import type { Quote } from "./quote";

/**
 * Quotes attached to a draft, per session (keyed like the composer draft:
 * `session-file:<path>`). A side chat's seed quote lands on the forked
 * session's key, so it never clobbers what the parent tab is still holding.
 */
const byKey = new Map<string, Quote[]>();
const listeners = new Set<() => void>();
const EMPTY: Quote[] = [];

function emit() {
  for (const listener of listeners) listener();
}

function bucket(key: string | null | undefined): string {
  return key ?? "pending";
}

function getQuotes(key: string | null | undefined): Quote[] {
  return byKey.get(bucket(key)) ?? EMPTY;
}

export function setQuotes(key: string | null | undefined, quotes: readonly Quote[] | null) {
  const next = quotes?.filter((quote) => quote.text.trim()) ?? [];
  if (next.length === 0) byKey.delete(bucket(key));
  else byKey.set(bucket(key), next);
  emit();
}

/** Appends a quote; the same words quoted twice stay once. */
function addQuote(key: string | null | undefined, quote: Quote) {
  const text = quote.text.trim();
  if (!text) return;
  const current = getQuotes(key);
  if (current.some((item) => item.text.trim() === text)) return;
  setQuotes(key, [...current, quote]);
}

export function removeQuote(key: string | null | undefined, index: number) {
  setQuotes(key, getQuotes(key).filter((_, position) => position !== index));
}

/** The session the shell is projecting — where a context menu's quote belongs. */
function activeQuoteKey(): string | null {
  const state = workspaceStore.getState().state;
  return sessionComposerKey(state?.sessionFile, state?.sessionId) ?? null;
}

/**
 * Replace the active session's quotes. Context menus and editor selections
 * run inside the active tab, so they never need to name the key themselves.
 */
export function setQuote(quote: Quote | null) {
  setQuotes(activeQuoteKey(), quote ? [quote] : null);
}

export function addQuoteToActive(quote: Quote) {
  addQuote(activeQuoteKey(), quote);
}

export function useQuotes(key: string | null | undefined): Quote[] {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => getQuotes(key),
    () => getQuotes(key),
  );
}
