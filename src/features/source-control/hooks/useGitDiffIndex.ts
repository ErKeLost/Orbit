import { useCallback, useEffect, useRef, useState } from "react";
import {
  gitDiffIndex,
  notifyGitChanged,
  subscribeGitChanged,
  type GitDiffIndex,
} from "../../../platform/tauri/fs";
import { invalidateWatchedFiles } from "../../files/model/fileWatch";
import { changedFilePaths, sameDiffIndex } from "../model/gitChanges";

const GIT_POLL_MS = 2000;
const GIT_IDLE_POLL_MS = 10_000;
const IDLE_STREAK_THRESHOLD = 2;

/** Last index per checkout, so reopening the panel paints before git answers. */
const indexByCwd = new Map<string, GitDiffIndex>();

function cachedIndex(cwd: string | undefined): GitDiffIndex | null {
  if (!cwd || cwd === "~") return null;
  return indexByCwd.get(cwd) ?? null;
}

/**
 * Polls the diff index for one checkout and keeps the cached snapshot in sync.
 * Returns `reload` for callers that just mutated the index.
 */
export function useDiffIndex(
  cwd: string,
  enabled: boolean,
): {
  index: GitDiffIndex | null;
  reload: () => void;
} {
  const [index, setIndex] = useState<GitDiffIndex | null>(() =>
    cachedIndex(cwd),
  );
  const [nonce, setNonce] = useState(0);
  const reload = useCallback(() => setNonce((value) => value + 1), []);
  const indexRef = useRef(index);
  indexRef.current = index;

  useEffect(() => {
    if (!enabled || !cwd || cwd === "~") {
      return;
    }
    const cached = cachedIndex(cwd);
    if (cached && !sameDiffIndex(indexRef.current, cached)) {
      indexRef.current = cached;
      setIndex(cached);
    }
    let cancelled = false;
    let inFlight = false;
    let pending = false;
    let idleStreak = 0;
    let timer: number | null = null;

    const schedule = () => {
      if (cancelled) return;
      if (timer !== null) window.clearTimeout(timer);
      const delay = idleStreak >= IDLE_STREAK_THRESHOLD ? GIT_IDLE_POLL_MS : GIT_POLL_MS;
      timer = window.setTimeout(() => {
        timer = null;
        if (!document.hidden) void load();
        else schedule();
      }, delay);
    };

    const load = async () => {
      if (inFlight) {
        pending = true;
        return;
      }
      if (document.hidden && nonce === 0) return;
      inFlight = true;
      try {
        const next = await gitDiffIndex(cwd);
        if (cancelled) return;
        const prev = indexRef.current;
        if (sameDiffIndex(prev, next)) {
          idleStreak += 1;
          return;
        }
        idleStreak = 0;
        indexByCwd.set(cwd, next);
        indexRef.current = next;
        setIndex(next);
        if (prev) {
          const paths = changedFilePaths(prev, next);
          invalidateWatchedFiles(paths);
          notifyGitChanged();
        }
      } catch {
        if (!cancelled) {
          indexByCwd.delete(cwd);
          setIndex(null);
        }
      } finally {
        inFlight = false;
        if (pending && !cancelled) {
          pending = false;
          void load();
        } else {
          schedule();
        }
      }
    };

    void load();
    const onResume = () => {
      idleStreak = 0;
      if (!document.hidden) void load();
    };
    window.addEventListener("focus", onResume);
    document.addEventListener("visibilitychange", onResume);
    const unsubGit = subscribeGitChanged(onResume);
    return () => {
      cancelled = true;
      if (timer !== null) window.clearTimeout(timer);
      window.removeEventListener("focus", onResume);
      document.removeEventListener("visibilitychange", onResume);
      unsubGit();
    };
  }, [cwd, enabled, nonce]);

  return { index, reload };
}
