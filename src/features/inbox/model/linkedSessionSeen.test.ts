// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from "vitest";
import { linkedSessionSeenAt, markLinkedSessionUpdateSeen } from "./linkedSessionSeen";

describe("linked session seen snapshots", () => {
  beforeEach(() => localStorage.clear());

  it("remembers the newest acknowledged remote update per session", () => {
    markLinkedSessionUpdateSeen("session-1", 200);
    markLinkedSessionUpdateSeen("session-1", 150);
    markLinkedSessionUpdateSeen("session-2", 300);

    expect(linkedSessionSeenAt("session-1")).toBe(200);
    expect(linkedSessionSeenAt("session-2")).toBe(300);
    expect(linkedSessionSeenAt("unknown")).toBe(0);
  });

  it("ignores empty ids and non-finite timestamps", () => {
    markLinkedSessionUpdateSeen("", 200);
    markLinkedSessionUpdateSeen("session-1", Number.NaN);
    expect(linkedSessionSeenAt("session-1")).toBe(0);
  });

  it("survives a damaged store", () => {
    localStorage.setItem("orbit.linkedSessionSeen", "{not json");
    expect(linkedSessionSeenAt("session-1")).toBe(0);
    markLinkedSessionUpdateSeen("session-1", 5);
    expect(linkedSessionSeenAt("session-1")).toBe(5);
  });
});
