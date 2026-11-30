import { beforeEach, expect, test } from "vitest";
import {
  inboxLinkCounts,
  resetInboxLinksCache,
  inboxLinksFor,
  latestInboxLink,
  linkInboxSession,
  unlinkInboxSession,
} from "./inboxLinks";

/**
 * Item ↔ session links are what turn "a conversation I once had" into the
 * related threads of an inbox item. Two invariants matter: a session is never
 * counted twice, and the newest Ask session is the one reopening resumes.
 */

const base = {
  itemKey: "gitlab:git.dcloud.io:/ide-extensions/hbuilderx-ai-chat/-/merge_requests/637",
  repo: "ide-extensions/hbuilderx-ai-chat",
  kind: "pr",
  number: 637,
  title: "Draft: feat(sandbox): 接入 SRT 沙盒",
};

beforeEach(() => {
  localStorage.clear();
  // The module caches its parsed store; the store is what the tests replace.
  resetInboxLinksCache();
});

test("linking the same session twice keeps one entry", () => {
  linkInboxSession({ ...base, sessionFile: "/sessions/a.jsonl", purpose: "ask", createdAt: 1 });
  linkInboxSession({ ...base, sessionFile: "/sessions/a.jsonl", purpose: "ask", createdAt: 2 });
  expect(inboxLinksFor(base.itemKey)).toHaveLength(1);
  expect(inboxLinkCounts()[base.itemKey]).toBe(1);
});

test("an item can have an Ask session, an agent session and a repair", () => {
  linkInboxSession({ ...base, sessionFile: "/s/a.jsonl", purpose: "ask", createdAt: 1 });
  linkInboxSession({ ...base, sessionFile: "/s/b.jsonl", purpose: "agent", createdAt: 2 });
  linkInboxSession({ ...base, sessionFile: "/s/c.jsonl", purpose: "repair", createdAt: 3 });
  expect(inboxLinksFor(base.itemKey).map((link) => link.purpose)).toEqual(["repair", "agent", "ask"]);
  expect(inboxLinkCounts()[base.itemKey]).toBe(3);
});

test("latest Ask link is the newest one, so restart switches what reopens", () => {
  linkInboxSession({ ...base, sessionFile: "/s/old.jsonl", purpose: "ask", createdAt: 1 });
  linkInboxSession({ ...base, sessionFile: "/s/new.jsonl", purpose: "ask", createdAt: 9 });
  expect(latestInboxLink(base.itemKey, "ask")?.sessionFile).toBe("/s/new.jsonl");
  unlinkInboxSession(base.itemKey, "/s/new.jsonl");
  expect(latestInboxLink(base.itemKey, "ask")?.sessionFile).toBe("/s/old.jsonl");
});

test("links are per item: another item's sessions never leak in", () => {
  linkInboxSession({ ...base, sessionFile: "/s/a.jsonl", purpose: "ask", createdAt: 1 });
  linkInboxSession({ ...base, number: 638, itemKey: "gitlab:x:638", sessionFile: "/s/b.jsonl", purpose: "ask", createdAt: 1 });
  expect(inboxLinksFor(base.itemKey).map((link) => link.sessionFile)).toEqual(["/s/a.jsonl"]);
  expect(inboxLinksFor("gitlab:x:638").map((link) => link.sessionFile)).toEqual(["/s/b.jsonl"]);
});

test("a damaged store degrades to no links instead of throwing", () => {
  localStorage.setItem("orbit.inboxLinks", "{not json");
  resetInboxLinksCache();
  expect(inboxLinksFor(base.itemKey)).toEqual([]);
  linkInboxSession({ ...base, sessionFile: "/s/a.jsonl", purpose: "ask" });
  expect(inboxLinksFor(base.itemKey)).toHaveLength(1);
});
