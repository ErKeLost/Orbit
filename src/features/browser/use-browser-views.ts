import { useEffect } from "react";
import { listen } from "@tauri-apps/api/event";
import { browserViewClose, browserViewRestore } from "../../lib/browser-view";
import { connectionSnapshot, subscribeSnapshot } from "../../lib/rpc-connection";
import { browserTabPaths, useShell } from "../shell/shellStore";
import { workspaceForScope } from "../shell/shellModel";

/** The Pi session a connection is on right now, by the id a run opens pages under. */
function sessionIdOf(connectionId: string): string | undefined {
  return connectionSnapshot(connectionId)?.state?.sessionId;
}

/**
 * The session tab a run's page belongs to, from the Pi session it was opened
 * under. A run in a background tab adds its page to that tab's strip; it never
 * lands in whatever conversation happens to be in front. A scope no tab is on
 * (a sub-agent's own session id, a session not opened yet) has no answer, and
 * the caller decides — the page goes to the tab in front, where its run is
 * almost certainly the one the reader is watching.
 */
function sessionForScope(scope: string | undefined): string | undefined {
  if (!scope) return undefined;
  return workspaceForScope(useShell.getState().workspaces, scope, sessionIdOf)?.id ?? useShell.getState().activeWorkspaceId;
}

/** Subscribe to native page lifetime events once per renderer. Rust owns the
 * live directory; reloading React restores it, while explicit tab removal closes
 * only the removed page. Hiding the panel leaves every native page running. */
export function useBrowserViews() {
  useEffect(() => {
    const attach = () => useShell.getState().attachBrowserScopes(sessionIdOf);
    const pending = listen<{ url?: string; tab?: string; scope?: string }>("browser:open", event => {
      // The tab id is the app's own (`browser_view.rs` generates it and returns
      // it to the run), so the agent and this document agree on which tab the
      // run owns. Without it the agent drove "whatever is in front". The scope
      // says which session's column that tab sits in, for the same reason.
      const tab = event.payload?.tab?.trim();
      useShell.getState().openBrowser(event.payload?.url ?? "", tab ? { path: tab, session: sessionForScope(event.payload?.scope?.trim() || undefined), scope: event.payload?.scope?.trim() || undefined } : undefined);
    });
    // A browser run now releases its lease when it ends. The page is deliberately
    // kept in the strip, so its cookies, scroll position and navigation history
    // remain available for the user and the next run.
    const closing = listen<{ tab?: string }>("browser:close", event => {
      const tab = event.payload?.tab?.trim();
      if (tab) useShell.getState().closeFile(tab);
    });
    const released = listen<{ tab?: string }>("browser:released", event => {
      const tab = event.payload?.tab?.trim();
      if (tab) useShell.getState().releaseBrowser(tab);
    });
    // View lifetime follows **tab** lifetime, not "which tab is in front".
    //
    // Opening a browser tab creates a native view, and the component that owns it
    // unmounts whenever another file becomes the pane's active tab — so closing
    // on unmount destroyed the page, its scroll and its session every time the
    // user merely switched tabs. A view may only be destroyed when its tab is
    // gone, and the store is the only thing that knows when that happened. The
    // app already owns the sweep (`browser_view_reconcile`); this is what calls
    // it after startup.
    //
    // The same subscription puts restored pages in their session's column as
    // soon as a tab is on that session, and teaches the host the session of a
    // page opened before its connection reported one (`attachBrowserScopes`).
    //
    // A connection reporting its session (on connect, on a session switch) is
    // what a restored page is waiting for; follow every connection a tab holds.
    const snapshots = new Map<string, () => void>();
    const follow = () => {
      const ids = new Set<string>();
      for (const workspace of useShell.getState().workspaces) {
        if (workspace.connectionId) ids.add(workspace.connectionId);
        for (const pane of Object.values(workspace.sessions)) if (pane.connectionId) ids.add(pane.connectionId);
      }
      for (const [id, unlisten] of snapshots) if (!ids.has(id)) { unlisten(); snapshots.delete(id); }
      for (const id of ids) if (!snapshots.has(id)) snapshots.set(id, subscribeSnapshot(id, attach));
    };
    let previous = new Set(browserTabPaths(useShell.getState().browserTabs));
    const unsubscribe = useShell.subscribe((state, before) => {
      const current = new Set(browserTabPaths(state.browserTabs));
      for (const tab of previous) if (!current.has(tab)) void browserViewClose(tab).catch(() => undefined);
      previous = current;
      if (state.workspaces !== before.workspaces) follow();
      if (state.workspaces !== before.workspaces || state.browserTabs !== before.browserTabs) attach();
    });
    follow();
    attach();
    // Subscribe first, then restore the host's directory. A renderer reload
    // cannot delete the page that an in-flight Pi task is still controlling.
    let disposed = false;
    void Promise.all([pending, closing, released]).then(() => browserViewRestore()).then(tabs => {
      if (disposed) return;
      useShell.setState(state => {
        const known = new Set(state.browserTabs.map(tab => tab.path));
        const restored = tabs.filter(tab => !known.has(tab.tab)).map(tab => ({ path: tab.tab, url: tab.url, ...(tab.scope ? { scope: tab.scope } : {}) }));
        if (!restored.length) return state;
        // Unattached until a tab is on their session; the store's own
        // subscription runs `attachBrowserScopes` on this very update.
        return { browserTabs: [...state.browserTabs, ...restored] };
      });
    }).catch(() => undefined);
    // ...and the third outcome of a run: it stopped where only the person can
    // go on — a sign-in wall, a checkout. The app keeps that view alive and says
    // so here; the tab becomes the column's own instead of vanishing and leaving
    // the reader on whatever page was in front before the run started.
    const handedOver = listen<{ url?: string; tab?: string; scope?: string }>("browser:handoff", event => {
      const tab = event.payload?.tab?.trim();
      if (tab) useShell.getState().adoptBrowser(tab, event.payload?.url);
    });
    return () => {
      disposed = true;
      unsubscribe();
      for (const unlisten of snapshots.values()) unlisten();
      void pending.then(unlisten => unlisten());
      void closing.then(unlisten => unlisten());
      void released.then(unlisten => unlisten());
      void handedOver.then(unlisten => unlisten());
    };
  }, []);
}
