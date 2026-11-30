import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Session } from "../../../lib/protocol";
import type { WorkItem, WorkItemThread } from "../../../lib/inbox";
import { linkInboxSession, resetInboxLinksCache } from "./inboxLinks";
import {
  acknowledgeLinkedSessionUpdate,
  applyLinkedWorkItems,
  getLinkedSessionActivity,
  rebuildLinkedSessions,
  revealLinkedSessionUpdate,
  wireLinkedSessionActivity,
} from "./linkedSessionActivity";

const { gitlabWorkItemThread } = vi.hoisted(() => ({ gitlabWorkItemThread: vi.fn() }));
vi.mock("../../../lib/inbox", () => ({ githubWorkItemThread: vi.fn(), gitlabWorkItemThread }));

const session: Session = {
  id: "activity", path: "/sessions/activity.jsonl", cwd: "/project",
  modified: "2026-11-30T10:00:00Z", messageCount: 1, firstMessage: "Review this change",
};
const item: WorkItem = {
  provider: "gitlab", kind: "pr", repo: "team/project", number: 4,
  url: "https://git.example/team/project/-/merge_requests/4", title: "Review this change", state: "open",
  updatedAt: "2026-11-30T11:00:00Z", labels: [], assignees: [], draft: false,
};
const thread: WorkItemThread = {
  comments: [],
  commits: [{ oid: "541abc", messageHeadline: "Apply feedback", author: "maya", committedDate: item.updatedAt, url: "" }],
  truncated: false, reviewDecision: "", baseRefName: "", headRefName: "",
};

let stop: () => void;
beforeEach(() => {
  localStorage.clear();
  gitlabWorkItemThread.mockReset();
  resetInboxLinksCache();
  rebuildLinkedSessions([]);
  stop = wireLinkedSessionActivity();
});
afterEach(() => stop());

it("summarizes a GitLab MR update once and allows a later update after dismissal", async () => {
  const row = { ...item, number: 5, updatedAt: "2026-11-30T11:01:00Z" };
  linkInboxSession({ ...row, itemKey: "gitlab:team/project:pr:5", sessionFile: session.path, purpose: "agent" });
  rebuildLinkedSessions([[session]]);
  applyLinkedWorkItems([row]);
  gitlabWorkItemThread.mockResolvedValueOnce(thread);
  revealLinkedSessionUpdate(session.path);
  await Promise.resolve();
  expect(gitlabWorkItemThread).toHaveBeenCalledWith(row.repo, "pr", 5, { force: true, includeCommits: true });
  expect(getLinkedSessionActivity().cards.get(session.path)?.entries[0]?.text).toBe("Apply feedback");
  acknowledgeLinkedSessionUpdate(session.path);
  rebuildLinkedSessions([[session]]);
  applyLinkedWorkItems([row]);
  expect(getLinkedSessionActivity().updates.has(session.path)).toBe(false);
  applyLinkedWorkItems([{ ...row, updatedAt: "2026-11-30T11:02:00Z" }]);
  expect(getLinkedSessionActivity().updates.has(session.path)).toBe(true);
});

it("drops a late thread response after the same update was acknowledged", async () => {
  linkInboxSession({ ...item, itemKey: "gitlab:team/project:pr:4", sessionFile: session.path, purpose: "agent" });
  rebuildLinkedSessions([[session]]);
  applyLinkedWorkItems([item]);
  let finish!: (value: WorkItemThread) => void;
  gitlabWorkItemThread.mockReturnValueOnce(new Promise<WorkItemThread>((resolve) => { finish = resolve; }));
  revealLinkedSessionUpdate(session.path);
  acknowledgeLinkedSessionUpdate(session.path);
  finish(thread);
  await Promise.resolve();
  expect(getLinkedSessionActivity().cards.has(session.path)).toBe(false);
  expect(getLinkedSessionActivity().updates.has(session.path)).toBe(false);
});
