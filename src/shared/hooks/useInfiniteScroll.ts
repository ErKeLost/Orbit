import { useEffect, useRef } from "react";

/**
 * Load the next page when the reader reaches the end of a scroll container.
 *
 * The inbox list grows in pages of 30, so the sentinel has to keep working after
 * each fetch: `busy` re-arms it, and a `hasMore` flip stops it for good.
 */
export function useInfiniteScroll<T extends HTMLElement = HTMLDivElement>({
  hasMore,
  busy,
  onLoadMore,
}: {
  hasMore: boolean;
  busy: boolean;
  onLoadMore: () => void;
}) {
  const sentinel = useRef<T | null>(null);
  const load = useRef(onLoadMore);
  load.current = onLoadMore;

  useEffect(() => {
    const element = sentinel.current;
    if (!element || !hasMore) return;
    if (typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        if (busy) return;
        load.current();
      },
      { rootMargin: "240px 0px" },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [hasMore, busy]);

  return sentinel;
}
