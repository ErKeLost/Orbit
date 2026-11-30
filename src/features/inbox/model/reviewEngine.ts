import { useCallback, useEffect, useState } from "react";

/**
 * Who produces the review findings.
 *
 *  * `agent` — our own model runs the protocol (free; just your tokens). The
 *    checklist below is adapted from CodeRabbit's MIT-licensed `code-review`
 *    skill, so the *methodology* is theirs while the reviewer is ours.
 *  * `coderabbit` — the optional local CodeRabbit CLI produces findings and pi
 *    verifies/presents them. Requires `coderabbit auth login`; the CLI itself is
 *    free but its reviews spend the CodeRabbit account's quota.
 *
 * Stored per machine: the choice depends on what is installed here, and it must
 * not travel to a paired phone whose desktop is the one holding the CLI.
 */

const KEY = "orbit.reviewEngine";

export type ReviewEngine = "agent" | "coderabbit";

export function loadReviewEngine(): ReviewEngine {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw === "coderabbit" || raw === "agent") return raw;
  } catch {
    // Storage unavailable (or full): the free path is the safe default.
  }
  return "agent";
}

export function saveReviewEngine(engine: ReviewEngine) {
  try {
    localStorage.setItem(KEY, engine);
  } catch {
    // The session still runs with the chosen engine; only the memory is lost.
  }
}

/**
 * A stored `coderabbit` choice is only honoured while the CLI is signed in;
 * otherwise the review falls back to our model instead of failing to start.
 */
export function resolveReviewEngine(stored: ReviewEngine, coderabbitReady: boolean): ReviewEngine {
  return stored === "coderabbit" && coderabbitReady ? "coderabbit" : "agent";
}

export function engineLabel(engine: ReviewEngine): string {
  return engine === "coderabbit" ? "CodeRabbit" : "pi";
}

export function useReviewEngine(): [ReviewEngine, (engine: ReviewEngine) => void] {
  const [engine, setEngine] = useState<ReviewEngine>(loadReviewEngine);
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key === KEY || event.key === null) setEngine(loadReviewEngine());
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);
  const update = useCallback((next: ReviewEngine) => {
    saveReviewEngine(next);
    setEngine(next);
  }, []);
  return [engine, update];
}
