/**
 * Page bookkeeping for the inbox list.
 *
 * GitLab pages by `page` and answers `per_page` items per page, so a short page
 * is the last one. GitHub's `gh` has no page cursor — it takes a total `limit` —
 * so the same "load more" grows the limit and duplicates are dropped when pages
 * are merged (the item keys are stable).
 *
 * Kept pure and separate: pagination bugs look like "the list jumps / repeats /
 * never ends", and they are invisible in a component test that only renders once.
 */

export const INBOX_PAGE_SIZE = 30;

/** GitLab: continue while the last page came back full. */
export function gitlabNextPage(lastPageSize: number, pageCount: number, pageSize = INBOX_PAGE_SIZE): number | undefined {
  return lastPageSize >= pageSize ? pageCount + 1 : undefined;
}

/** GitHub: the next request asks for the whole range again, with a larger limit. */
export function githubNextPage(lastPageSize: number, pageCount: number, pageSize = INBOX_PAGE_SIZE): number | undefined {
  return lastPageSize >= pageSize * pageCount ? pageCount + 1 : undefined;
}

/** How many items the nth page asked for (GitHub's cumulative limit). */
export function githubPageLimit(page: number, pageSize = INBOX_PAGE_SIZE): number {
  return pageSize * Math.max(1, page);
}
