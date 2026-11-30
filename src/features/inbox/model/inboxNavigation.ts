import { useEffect, useRef } from "react";
import { useWorkspace } from "../../../lib/store";
import type { InboxProvider, WorkItemKind } from "../../../lib/inbox";

/**
 * "Show this item in the Inbox", from surfaces that are not the Inbox — the
 * linked-activity notice over a session, for instance. The Inbox keeps its own
 * selection state, so the request travels through this tiny mailbox: the
 * panel opens, and the view picks the request up once its list is on screen.
 */

export type InboxOpenRequest = {
  provider: InboxProvider;
  repo: string;
  kind: WorkItemKind;
  number: number;
  url: string;
};

let pending: InboxOpenRequest | null = null;
const listeners = new Set<() => void>();

export function requestOpenInboxItem(request: InboxOpenRequest) {
  pending = request;
  useWorkspace.getState().set({ panel: "inbox" });
  for (const listener of [...listeners]) listener();
}

/** Hand the pending request to its one consumer. */
export function takeInboxOpenRequest(): InboxOpenRequest | null {
  const request = pending;
  pending = null;
  return request;
}

export function subscribeInboxOpenRequest(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useInboxOpenRequest(onRequest: (request: InboxOpenRequest) => void) {
  const handler = useRef(onRequest);
  handler.current = onRequest;
  useEffect(() => {
    const deliver = () => {
      const request = takeInboxOpenRequest();
      if (request) handler.current(request);
    };
    // The Inbox may have mounted because of the request itself: nothing notified yet.
    deliver();
    return subscribeInboxOpenRequest(deliver);
  }, []);
}
