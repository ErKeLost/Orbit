import { expect, test } from "vitest";
import { stableHandlerFor } from "./drag";

test("stableHandlerFor: the same pane always gets the same drag handler, so memo'd panels survive", () => {
  const made: string[] = [];
  const factory = stableHandlerFor((paneId: string) => {
    made.push(paneId);
    return () => paneId;
  });

  const first = factory("terminal");
  expect(factory("terminal")).toBe(first);
  expect(factory("inspector")).not.toBe(first);
  expect(factory("terminal")).toBe(first);
  // One closure per pane: the second ask is served from the cache.
  expect(made).toEqual(["terminal", "inspector"]);
  expect(first()).toBe("terminal");
});
