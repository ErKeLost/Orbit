import { beforeEach, expect, test } from "vitest";
import { descriptionExcerpt } from "./inboxExcerpt";
import {
  inboxHasUnseenItems,
  isInboxEntryUnseen,
  markInboxItemSeen,
  markInboxItemsSeen,
  seedInboxSeenIfNeeded,
} from "./inboxSeen";

/**
 * Two pure inbox behaviours that are easy to get subtly wrong:
 * what an excerpt hides, and when an item counts as "new".
 */

beforeEach(() => {
  localStorage.clear();
});

/* ------------------------------------------------------------- excerpt */

test("a short description is shown whole and not marked truncated", () => {
  const excerpt = descriptionExcerpt("修复 Windows 计划文件的编辑权限");
  expect(excerpt.text).toBe("修复 Windows 计划文件的编辑权限");
  expect(excerpt.truncated).toBe(false);
});

test("code fences, tables and images are dropped and flagged", () => {
  const body = "## 背景\n\n接入 SRT 沙盒\n\n```ts\nconst a = 1\n```\n\n![截图](https://example.com/a.png)";
  const excerpt = descriptionExcerpt(body);
  expect(excerpt.text).toBe("背景\n接入 SRT 沙盒");
  expect(excerpt.truncated).toBe(true);
  expect(excerpt.images).toBe(1);
});

test("a long lead is clipped with an ellipsis", () => {
  const excerpt = descriptionExcerpt("あ".repeat(500));
  expect(excerpt.truncated).toBe(true);
  expect(excerpt.text.endsWith("…")).toBe(true);
  expect(excerpt.text.length).toBeLessThanOrEqual(361);
});

test("more than four lines is truncated even when short", () => {
  const excerpt = descriptionExcerpt("a\nb\nc\nd\ne");
  expect(excerpt.text).toBe("a\nb\nc\nd");
  expect(excerpt.truncated).toBe(true);
});

/* ----------------------------------------------------------- read state */

const item = { key: "gitlab:a/b:pr:1", updatedAt: "2026-11-30T06:00:00Z" };

test("nothing badges before the first snapshot is seeded", () => {
  expect(isInboxEntryUnseen(item)).toBe(false);
});

test("seeding marks the existing list as seen", () => {
  seedInboxSeenIfNeeded([item]);
  expect(isInboxEntryUnseen(item)).toBe(false);
  expect(inboxHasUnseenItems([item])).toBe(false);
});

test("an item that moved forward is unseen again", () => {
  seedInboxSeenIfNeeded([item]);
  const updated = { ...item, updatedAt: "2026-11-30T07:00:00Z" };
  expect(isInboxEntryUnseen(updated)).toBe(true);
  expect(inboxHasUnseenItems([updated])).toBe(true);
  markInboxItemSeen(updated);
  expect(isInboxEntryUnseen(updated)).toBe(false);
});

test("marking everything read clears the whole list", () => {
  seedInboxSeenIfNeeded([item]);
  const second = { key: "gitlab:a/b:issue:2", updatedAt: "2026-11-30T08:00:00Z" };
  expect(isInboxEntryUnseen(second)).toBe(true);
  expect(markInboxItemsSeen([item, second])).toBe(true);
  expect(inboxHasUnseenItems([item, second])).toBe(false);
});

test("seeding is a one-time event, not a reset", () => {
  seedInboxSeenIfNeeded([item]);
  seedInboxSeenIfNeeded([{ ...item, updatedAt: "2026-11-30T09:00:00Z" }]);
  expect(isInboxEntryUnseen({ ...item, updatedAt: "2026-11-30T09:00:00Z" })).toBe(true);
});
