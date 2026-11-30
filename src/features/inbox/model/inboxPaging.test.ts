import { expect, test } from "vitest";
import { INBOX_PAGE_SIZE, githubNextPage, githubPageLimit, gitlabNextPage } from "./inboxPaging";

/**
 * "Load more" has two very different backends: GitLab pages by cursor, GitHub
 * re-requests a larger window. Getting either wrong shows up as a list that
 * repeats itself or never ends, so both rules are pinned here.
 */

test("gitlab continues only while the page came back full", () => {
  expect(gitlabNextPage(INBOX_PAGE_SIZE, 1)).toBe(2);
  expect(gitlabNextPage(INBOX_PAGE_SIZE, 4)).toBe(5);
  expect(gitlabNextPage(INBOX_PAGE_SIZE - 1, 1)).toBeUndefined();
  expect(gitlabNextPage(0, 1)).toBeUndefined();
});

test("github grows the limit and continues while the window is full", () => {
  expect(githubPageLimit(1)).toBe(INBOX_PAGE_SIZE);
  expect(githubPageLimit(3)).toBe(INBOX_PAGE_SIZE * 3);
  expect(githubPageLimit(0)).toBe(INBOX_PAGE_SIZE);
  // page 1 returned a full 30, page 2 returned 60: still more to ask for.
  expect(githubNextPage(INBOX_PAGE_SIZE, 1)).toBe(2);
  expect(githubNextPage(INBOX_PAGE_SIZE * 2, 2)).toBe(3);
  // A short window means the end of the list.
  expect(githubNextPage(INBOX_PAGE_SIZE - 3, 1)).toBeUndefined();
  expect(githubNextPage(INBOX_PAGE_SIZE + 5, 2)).toBeUndefined();
});
