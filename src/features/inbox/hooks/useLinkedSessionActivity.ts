import { useEffect } from "react";
import { githubWorkItem, gitlabWorkItem, type WorkItem } from "../../../lib/inbox";
import { sessionPathKey } from "../../../lib/projects";
import { queryClient } from "../../../lib/rpc-core";
import { useWorkspace } from "../../../lib/store";
import { subscribeInboxLinks } from "../model/inboxLinks";
import { subscribeInboxSelfActivity } from "../model/inboxSelfActivity";
import {
  applyInboxListCache,
  applyLinkedWorkItems,
  getLinkedSessionActivity,
  linkedTargets,
  noteSessionContinued,
  rebuildLinkedSessions,
  useLinkedSessionActivity,
  wireLinkedSessionActivity,
} from "../model/linkedSessionActivity";
import { linkedWorkItemUpdateKey } from "../model/linkedSessionUpdates";

const POLL_MS = 120_000;

/** Reuse Inbox snapshots and refresh a bounded set of linked items while the app is visible. */
export function useLinkedSessionActivityPoller() {
  const { sessions } = useLinkedSessionActivity();
  const runtimeTarget = useWorkspace((state) => state.runtimeTarget);
  const activeFile = useWorkspace((state) => state.state?.sessionFile);
  const cwd = useWorkspace((state) => state.cwd);
  const targetsKey = JSON.stringify(sessions.map(({ id, cwd, linkedWorkItem }) => [id, cwd, linkedWorkItem]));

  useEffect(() => {
    const stopSeen = wireLinkedSessionActivity();
    const stopLinks = subscribeInboxLinks(() => rebuildLinkedSessions());
    const stopLive = useWorkspace.subscribe((next, previous) => {
      if (next.liveSessions !== previous.liveSessions) rebuildLinkedSessions();
    });
    const stopCache = queryClient.getQueryCache().subscribe((event) => {
      if (event.type !== "removed" && (event.type !== "updated" || event.action.type !== "success")) return;
      const [area, kind] = event.query.queryKey;
      if (area === "pi" && kind === "sessions") rebuildLinkedSessions();
      if (area === "inbox" && kind === "list") applyInboxListCache();
    });
    const onSettled = (event: Event) => {
      const detail = (event as CustomEvent<{ cwd?: string; sessionFile?: string }>).detail;
      const settledKey = detail?.sessionFile ? sessionPathKey(detail.sessionFile) : "";
      if (!settledKey || !getLinkedSessionActivity().sessions.some((session) => sessionPathKey(session.id) === settledKey)) return;
      noteSessionContinued(detail!.sessionFile!);
      if (detail?.cwd) void queryClient.invalidateQueries({ queryKey: ["pi", "sessions", detail.cwd] });
    };
    window.addEventListener("orbit-turn-settled", onSettled);
    rebuildLinkedSessions();
    applyInboxListCache();
    return () => {
      stopSeen();
      stopLinks();
      stopLive();
      stopCache();
      window.removeEventListener("orbit-turn-settled", onSettled);
    };
  }, []);

  useEffect(() => {
    if (runtimeTarget !== "desktop" && runtimeTarget !== "mobile") return;
    if (!cwd) return;
    rebuildLinkedSessions();
  }, [cwd, runtimeTarget]);

  useEffect(() => {
    if (runtimeTarget !== "desktop" && runtimeTarget !== "mobile") return;
    let cancelled = false;
    let inFlight = false;
    let offset = 0;
    const poll = async () => {
      if (inFlight || document.hidden) return;
      inFlight = true;
      try {
        const all = linkedTargets();
        const activeKey = activeFile ? sessionPathKey(activeFile) : "";
        const current = activeKey ? getLinkedSessionActivity().sessions.find((session) => sessionPathKey(session.id) === activeKey) : undefined;
        const currentKey = current && linkedWorkItemUpdateKey(current.linkedWorkItem);
        const active = all.find((target) => target.key === currentKey);
        const others = all.filter((target) => target !== active);
        const count = Math.min(8, others.length);
        const targets = Array.from({ length: count }, (_, index) => others[(offset + index) % others.length]);
        offset = others.length ? (offset + count) % others.length : 0;
        if (active) targets.unshift(active);
        for (let index = 0; !cancelled && index < targets.length; index += 3) {
          const results = await Promise.all(targets.slice(index, index + 3).map(async ({ item, cwd }): Promise<WorkItem | null> => {
            try {
              const result = item.provider === "github"
                ? await githubWorkItem(cwd, item.repo, item.kind, item.number, { force: true })
                : await gitlabWorkItem(item.repo, item.kind, item.number, { force: true });
              if (item.provider === "gitlab" && item.url && new URL(item.url).host !== new URL(result.url).host) return null;
              return result;
            } catch {
              return null;
            }
          }));
          if (!cancelled) applyLinkedWorkItems(results.filter((item): item is WorkItem => item !== null));
        }
      } finally {
        inFlight = false;
      }
    };
    const refresh = () => void poll();
    refresh();
    const stopSelfActivity = subscribeInboxSelfActivity(refresh);
    document.addEventListener("visibilitychange", refresh);
    const timer = window.setInterval(refresh, POLL_MS);
    return () => {
      cancelled = true;
      stopSelfActivity();
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [activeFile, runtimeTarget, targetsKey]);
}
