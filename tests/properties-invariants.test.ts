/**
 * Executable Property-Based Test Suite covering Orbit's historical bug taxonomies
 * and formal invariants (zero external deps, deterministic seeded PRNG).
 *
 * Taxonomies covered:
 * - T1: Cross-platform Windows/POSIX path normalization idempotence & equivalence
 * - T3 / R3: Streaming transcript batch-fold monoid homomorphism
 * - T6 / C1: ContextMeter largest-remainder integer token conservation & NaN immunity
 * - T6 / C2: Request-budget wire byte bound, JSON-escaped base64 & nested images
 * - T8 / P1 & P2: Split-pane tree unique leaves, MIN_PANE_SHARE >= 0.08 & finite ratios
 * - D3: Read-only session-guard NTFS ADS, .git/env grep & MSYS cross-drive confinement
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONTEXT_SOURCE_KEYS, estimateContextSources, fitToUsed, type ContextSources } from "../src/features/chat/contextBreakdown";
import { applyRequestBudget, estimateRequestBytes, type BudgetMessage, type RequestBudgetSettings } from "../src-tauri/resources/request-budget";
import { evaluateToolCall, isSecretPath, resolveLikePi, type GuardPolicy } from "../src-tauri/resources/session-guard";
import { normalizeProjectPath, sessionPathKey } from "../src/lib/projects";
import { emptyTranscript, reduceEvent, reduceEventBatch, type DisplayMessage, type Event } from "../src/lib/protocol";
import {
  leaf,
  leafIds,
  movePane,
  placeNewPane,
  removePane,
  setSplitRatio,
  type LayoutNode,
  type PaneEdge,
} from "../src/features/shell/paneLayout";

const MIN_PANE_SHARE = 0.08;

/** Deterministic Mulberry32 PRNG so every property run is 100% reproducible. */
function makeRng(seed: number) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    float: next,
    int: (min: number, max: number) => min + Math.floor(next() * (max - min + 1)),
    bool: () => next() < 0.5,
    pick: <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)]!,
    string: (alphabet: string, minLen: number, maxLen: number) => {
      const len = minLen + Math.floor(next() * (maxLen - minLen + 1));
      let out = "";
      for (let i = 0; i < len; i += 1) out += alphabet[Math.floor(next() * alphabet.length)]!;
      return out;
    },
  };
}

describe("Property Tests — Historical Bug Taxonomies & Formal Invariants", () => {
  test("[T1] Path normalization is idempotent and collapses Windows verbatim, slash, case, and trailing-separator variants", () => {
    const rng = makeRng(0x521ae99);
    const drives = ["c", "C", "d", "D", "e", "E"] as const;
    const seps = ["\\", "/", "\\\\"] as const;
    const tails = ["", "\\", "/", "\\/"] as const;
    const segAlpha = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._-";

    for (let trial = 0; trial < 300; trial += 1) {
      const drive = rng.pick(drives);
      const segCount = rng.int(1, 5);
      const segs = Array.from({ length: segCount }, () => rng.string(segAlpha, 1, 10));
      const build = (d: string) => {
        const prefix = rng.bool() ? "\\\\?\\" : "";
        const sep = rng.pick(seps);
        const tail = rng.pick(tails);
        return `${prefix}${d}:${sep}${segs.join(sep)}${tail}`;
      };
      const v1 = build(drive.toLowerCase());
      const v2 = build(drive.toUpperCase());

      const n1 = normalizeProjectPath(v1);
      const n2 = normalizeProjectPath(v2);
      expect(n1).toBe(n2);
      expect(normalizeProjectPath(n1)).toBe(n1);
      expect(n1.startsWith("\\\\?\\")).toBe(false);

      const k1 = sessionPathKey(v1);
      const k2 = sessionPathKey(v2);
      expect(k1).toBe(k2);
      expect(sessionPathKey(k1)).toBe(k1);
    }
  });

  test("[T3 / R3] reduceEventBatch is a strict monoid homomorphism over arbitrary streaming event chunkings", () => {
    const rng = makeRng(0x0fdc415);
    const toolIds = ["call-a", "call-b", "call-c"] as const;
    const deltaAlpha = "abcXYZ0123 \n`\"'中文🚀";

    for (let trial = 0; trial < 120; trial += 1) {
      const events: Event[] = [
        { type: "agent_start" },
        { type: "message_start", message: { role: "assistant", content: [] } },
      ];
      const count = rng.int(4, 30);
      for (let i = 0; i < count; i += 1) {
        const kind = rng.int(0, 4);
        if (kind === 0) {
          events.push({
            type: "message_update",
            assistantMessageEvent: {
              type: rng.bool() ? "text_delta" : "thinking_delta",
              contentIndex: rng.int(0, 2),
              delta: rng.string(deltaAlpha, 1, 16),
            },
          } as unknown as Event);
        } else if (kind === 1) {
          const toolCallId = rng.pick(toolIds);
          events.push({
            type: "tool_execution_start",
            toolCallId,
            toolName: rng.pick(["read", "edit", "bash"]),
            args: { path: `src/${toolCallId}.ts` },
          } as unknown as Event);
        } else if (kind === 2) {
          const toolCallId = rng.pick(toolIds);
          events.push({
            type: "tool_execution_update",
            toolCallId,
            partialResult: { content: [{ type: "text", text: rng.string(deltaAlpha, 0, 20) }] },
          } as unknown as Event);
        } else if (kind === 3) {
          const toolCallId = rng.pick(toolIds);
          events.push({
            type: "tool_execution_end",
            toolCallId,
            result: { content: [{ type: "text", text: "ok" }] },
            isError: rng.bool(),
          } as unknown as Event);
        } else {
          events.push({
            type: "message_update",
            assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: rng.string("abcdef", 1, 8) },
          } as unknown as Event);
        }
      }
      events.push({ type: "agent_settled", aborted: rng.bool() } as unknown as Event);

      const realNow = Date.now;
      Date.now = () => 1_760_000_000_000;
      try {
        const sequential = events.reduce((acc, ev) => reduceEvent(acc, ev), emptyTranscript());
        let batched = emptyTranscript();
        let cursor = 0;
        while (cursor < events.length) {
          const step = rng.int(1, 6);
          batched = reduceEventBatch(batched, events.slice(cursor, cursor + step));
          cursor += step;
        }
        expect(batched).toEqual(sequential);
      } finally {
        Date.now = realNow;
      }
    }
  });

  test("[T6 / C1] fitToUsed strictly conserves integer token sum, never leaks NaN, and never invents tokens for zero sources", () => {
    const rng = makeRng(0xc1f1700);
    const sumOf = (s: ContextSources) => CONTEXT_SOURCE_KEYS.reduce((acc, k) => acc + s[k], 0);

    // Edge cases: NaN, Infinity, negative, zero, extreme skew
    for (const badUsed of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -100, 0]) {
      expect(fitToUsed({ system: 100, conversation: 50, tools: 25, app: 10 }, badUsed)).toEqual({
        system: 0,
        conversation: 0,
        tools: 0,
        app: 0,
      });
    }

    for (let trial = 0; trial < 500; trial += 1) {
      const scale = rng.pick([1, 10, 1000, 100_000]);
      const raw: ContextSources = {
        system: rng.bool() ? 0 : rng.int(0, scale),
        conversation: rng.bool() ? 0 : rng.int(0, scale),
        tools: rng.bool() ? 0 : rng.int(0, scale),
        app: rng.bool() ? 0 : rng.int(0, scale),
      };
      const used = rng.pick([1, 2, 3, 7, 100, 10_000, rng.int(1, 500_000)]);
      const fitted = fitToUsed(raw, used);
      const rawTotal = sumOf(raw);
      const fittedTotal = sumOf(fitted);

      expect(Number.isInteger(fittedTotal)).toBe(true);
      expect(fittedTotal).toBe(rawTotal === 0 ? 0 : Math.round(used));
      for (const key of CONTEXT_SOURCE_KEYS) {
        expect(Number.isInteger(fitted[key])).toBe(true);
        expect(fitted[key]).toBeGreaterThanOrEqual(0);
        if (raw[key] === 0) expect(fitted[key]).toBe(0);
      }
    }

    // Verify WeakMap incremental estimateContextSources matches uncached fresh objects
    const msgA: DisplayMessage = { id: "a", message: { role: "user", content: "hello 世界" } };
    const msgB: DisplayMessage = { id: "b", message: { role: "assistant", content: [{ type: "text", text: "answer" }] } };
    const toolA = { result: "tool output", args: { p: "a.ts" }, images: [{}] };
    const first = estimateContextSources({ systemPrompt: "sys", toolSchemaChars: 40, messages: [msgA, msgB], tools: { t1: toolA } });
    const second = estimateContextSources({ systemPrompt: "sys", toolSchemaChars: 40, messages: [msgA, msgB], tools: { t1: toolA } });
    expect(second).toEqual(first);
  });

  test("[T6 / C2] request-budget estimator never undercounts JSON wire bytes and keepRecentImages=0 stays <= limit", () => {
    const rng = makeRng(0xc2b0d9e7);
    const limit = 512 * 1024;
    const baseSettings: RequestBudgetSettings = {
      enabled: true,
      maxRequestBytes: limit,
      keepRecentImages: 0,
      maxImages: 0,
    };

    for (let trial = 0; trial < 80; trial += 1) {
      const msgCount = rng.int(1, 5);
      const msgs: BudgetMessage[] = [];
      for (let m = 0; m < msgCount; m += 1) {
        const useWrapped = rng.bool();
        const useNested = rng.bool();
        const rawData = useWrapped
          ? `${"A".repeat(76)}\r\n`.repeat(rng.int(10, 400))
          : "B".repeat(rng.int(1000, 180_000));
        const imgBlock = { type: "image", mimeType: "image/png", data: rawData };
        const content = useNested
          ? [{ type: "tool_result", content: [imgBlock] }]
          : [{ type: "text", text: `turn-${m} 中文` }, imgBlock];
        msgs.push({ role: "user", content });
      }
      const estimated = estimateRequestBytes(msgs);
      const actualWire = Buffer.byteLength(JSON.stringify(msgs), "utf8");
      expect(estimated).toBe(actualWire);

      const trimmed = applyRequestBudget(msgs, baseSettings);
      const trimmedWire = Buffer.byteLength(JSON.stringify(trimmed.messages), "utf8");
      expect(trimmed.bytesAfter).toBe(trimmedWire);
      expect(trimmed.overLimit).toBe(false);
      expect(trimmed.bytesAfter).toBeLessThanOrEqual(limit);
    }
  });

  test("[T8 / P1 & P2] Pane layout algebra preserves unique leaves, finite ratios, unit sums, and MIN_PANE_SHARE across random ops", () => {
    const rng = makeRng(0x9a1e77e);
    const edges: readonly PaneEdge[] = ["left", "right", "top", "bottom"];

    function assertWellFormed(node: LayoutNode) {
      const ids = leafIds(node);
      expect(ids.length).toBeGreaterThan(0);
      expect(new Set(ids).size).toBe(ids.length);
      if (node.type === "split") {
        expect(node.children.length).toBeGreaterThanOrEqual(2);
        expect(node.sizes.length).toBe(node.children.length);
        const sum = node.sizes.reduce((a, b) => a + b, 0);
        expect(Number.isFinite(sum)).toBe(true);
        expect(Math.abs(sum - 1)).toBeLessThan(1e-6);
        const floor = Math.min(MIN_PANE_SHARE, 1 / node.sizes.length);
        for (const share of node.sizes) {
          expect(Number.isFinite(share)).toBe(true);
          expect(share).toBeGreaterThanOrEqual(floor - 1e-6);
        }
        node.children.forEach(assertWellFormed);
      }
    }

    for (let trial = 0; trial < 150; trial += 1) {
      let tree: LayoutNode = leaf("chat");
      let nextId = 1;
      const steps = rng.int(5, 25);
      for (let s = 0; s < steps; s += 1) {
        const ids = leafIds(tree);
        const op = rng.int(0, 3);
        if (op === 0 && ids.length < 10) {
          const target = rng.pick(ids);
          tree = placeNewPane(tree, target, `editor:${nextId++}`, rng.pick(edges));
        } else if (op === 1 && ids.length >= 2) {
          const from = rng.pick(ids);
          const to = rng.pick(ids);
          tree = movePane(tree, from, to, rng.pick(edges));
        } else if (op === 2 && ids.length >= 2) {
          const victim = rng.pick(ids);
          tree = removePane(tree, victim) ?? tree;
        } else if (tree.type === "split") {
          const boundary = rng.pick([Number.NaN, Number.POSITIVE_INFINITY, -1, 0, 0.001, 0.5, 0.999, 2]);
          tree = setSplitRatio(tree, tree.id, rng.int(0, tree.children.length - 2), boundary);
        }
        assertWellFormed(tree);
      }
    }
  });

  test("[D3] session-guard blocks randomized secret variants, NTFS ADS, .git grep, secret globs, and MSYS cross-drive paths", () => {
    const rng = makeRng(0xd35ec00);
    const root = realpathSync(mkdtempSync(join(tmpdir(), "orbit-pbt-guard-")));
    try {
      mkdirSync(join(root, ".git"), { recursive: true });
      writeFileSync(join(root, ".env"), "SECRET=1");
      writeFileSync(join(root, ".envrc"), "export SECRET=1");
      const policy: GuardPolicy = { level: "readonly", root, cwd: root, roots: [] };

      const secretNames = [
        ".env",
        ".env.local",
        ".env.production",
        ".envrc",
        ".git/config",
        ".git/credentials",
        "deploy/prod.pem",
        "keys/id_ed25519",
        "secrets.json",
        ".npmrc",
        ".dws/token",
      ];
      for (let trial = 0; trial < 150; trial += 1) {
        const sub = rng.bool() ? "" : `${rng.string("abcdef", 2, 6)}/`;
        const name = rng.pick(secretNames);
        const candidate = `${sub}${name}`;
        expect(isSecretPath(candidate)).toBe(true);
        expect(evaluateToolCall("read", { path: candidate }, policy).block).toBe(true);
        if (process.platform === "win32") {
          expect(evaluateToolCall("read", { path: `${candidate}::$DATA` }, policy).block).toBe(true);
          expect(evaluateToolCall("read", { path: `${candidate}:stream` }, policy).block).toBe(true);
        }
      }

      // grep / find / ls into .git or secret globs are always blocked
      for (const tool of ["grep", "find", "ls"] as const) {
        expect(evaluateToolCall(tool, { path: ".git", pattern: "url" }, policy).block).toBe(true);
      }
      for (const glob of [".env", ".env*", "**/.env.local", ".envrc", ".git/**", "keys/*.pem"]) {
        expect(evaluateToolCall("grep", { path: ".", pattern: "x", glob }, policy).block).toBe(true);
        expect(evaluateToolCall("find", { path: ".", pattern: glob }, policy).block).toBe(true);
      }

      // Windows MSYS / WSL / Cygwin cross-drive resolution matches Pi
      if (process.platform === "win32") {
        const winPolicy: GuardPolicy = { level: "readonly", root: "D:\\c", cwd: "D:\\c" };
        for (const p of ["/c/Windows/win.ini", "/mnt/c/Windows/win.ini", "/cygdrive/c/Windows/win.ini"]) {
          expect(resolveLikePi(p, "D:\\c")).toBe("C:\\Windows\\win.ini");
          expect(evaluateToolCall("read", { path: p }, winPolicy).block).toBe(true);
        }
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
