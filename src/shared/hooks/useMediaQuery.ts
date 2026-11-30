import { useEffect, useState } from "react";

/**
 * A CSS media query as React state.
 *
 * Layout decisions that change *structure* (one column vs two) cannot be left to
 * `max-[900px]:hidden`: the hidden pane still mounts, still fetches, still keeps
 * its scroll position, and the visible one cannot know it is alone. Components
 * that switch between "list" and "detail" need the answer in JS.
 */
export function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
    return window.matchMedia(query).matches;
  });

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const list = window.matchMedia(query);
    const onChange = () => setMatches(list.matches);
    onChange();
    list.addEventListener("change", onChange);
    return () => list.removeEventListener("change", onChange);
  }, [query]);

  return matches;
}

/** The single-column breakpoint shared by the inbox and the mobile shell. */
export const NARROW_LAYOUT_QUERY = "(max-width: 900px)";

export function useNarrowLayout(): boolean {
  return useMediaQuery(NARROW_LAYOUT_QUERY);
}
