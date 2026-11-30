import { describe, expect, it } from "vitest";
import type { WorkItem } from "../../../lib/inbox";
import type { LinkedSession, LinkedWorkItem } from "./linkedSessionUpdates";
import { linkedSessionUpdateIds, linkedWorkItemTargets, linkedWorkItemUpdateKey } from "./linkedSessionUpdates";

const linked: LinkedWorkItem = {
  provider: "github",
  kind: "pr",
  repo: "Acme/App",
  number: 42,
  url: "https://github.com/Acme/App/pull/42",
};

function remote(updatedAt: number): WorkItem {
  return {
    ...linked,
    title: "Update sidebar activity",
    state: "open",
    updatedAt: new Date(updatedAt).toISOString(),
    labels: [],
    assignees: [],
    draft: false,
  };
}

function session(id: string, updatedAt: number, overrides: Partial<LinkedSession> = {}): LinkedSession {
  return { id, cwd: "/tmp/app", updatedAt, linkedWorkItem: linked, ...overrides };
}

describe("linked session updates", () => {
  it("marks a session when its linked item changed after the local session", () => {
    const snapshots = new Map([[linkedWorkItemUpdateKey(linked), remote(200)]]);
    expect([...linkedSessionUpdateIds([session("old", 100)], snapshots)]).toEqual(["old"]);
  });

  it("clears naturally once the session advances past the remote update", () => {
    const snapshots = new Map([[linkedWorkItemUpdateKey(linked), remote(200)]]);
    expect(linkedSessionUpdateIds([session("continued", 201)], snapshots).size).toBe(0);
  });

  it("tracks related sessions independently and ignores archived sessions", () => {
    const snapshots = new Map([[linkedWorkItemUpdateKey(linked), remote(200)]]);
    const ids = linkedSessionUpdateIds(
      [
        session("stale", 100),
        session("current", 250),
        session("archived", 100, { archived: true }),
        session("unlinked", 100, { linkedWorkItem: { ...linked, number: 7 } }),
      ],
      snapshots,
    );
    expect([...ids]).toEqual(["stale"]);
  });

  it("normalizes repository case and deduplicates lookup targets", () => {
    const lower = { ...linked, repo: "acme/app" };
    const snapshots = new Map([[linkedWorkItemUpdateKey(lower), remote(200)]]);
    expect(linkedSessionUpdateIds([session("same", 100)], snapshots).has("same")).toBe(true);
    expect(
      linkedWorkItemTargets([
        session("first", 100, { cwd: "/a" }),
        session("second", 150, { linkedWorkItem: lower, cwd: "/b" }),
      ]),
    ).toEqual([{ key: linkedWorkItemUpdateKey(lower), cwd: "/a", item: linked }]);
  });

  it("keeps providers apart even when the repository path is the same", () => {
    const gitlab: LinkedWorkItem = { ...linked, provider: "gitlab", repo: "group/app" };
    const github: LinkedWorkItem = { ...linked, provider: "github", repo: "group/app" };
    expect(linkedWorkItemUpdateKey(gitlab)).not.toBe(linkedWorkItemUpdateKey(github));
  });

  it("uses the acknowledged snapshot as the next activity baseline", () => {
    const snapshots = new Map([[linkedWorkItemUpdateKey(linked), remote(200)]]);
    expect(linkedSessionUpdateIds([session("read", 100)], snapshots, () => 200).size).toBe(0);
    expect(linkedSessionUpdateIds([session("newer", 100)], snapshots, () => 150).has("newer")).toBe(true);
  });
});
