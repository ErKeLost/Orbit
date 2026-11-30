import { expect, test } from "vitest";
import type { PrCheck } from "../../../lib/inbox";
import { buildCiRepairRequest, compactCiRepairContext, type CiRepairEvidence } from "./ciRepair";

/**
 * The CI repair prompt is the whole feature's contract: it must name the failing
 * checks and the commit, keep the "don't push / don't eat local work" rules,
 * carry the job evidence when there is any, and stay under the model's prompt
 * budget no matter how large the pipeline was.
 */

function check(name: string, state = "fail"): PrCheck {
  return {
    name,
    workflow: "ci",
    state,
    url: `https://github.com/o/r/actions/runs/${encodeURIComponent(name)}`,
    startedAt: null,
    completedAt: null,
  };
}

const request = (evidence: CiRepairEvidence[], headOid = "abc1234") =>
  buildCiRepairRequest({ repo: "o/r", number: 42, headOid, url: "https://github.com/o/r/pull/42", evidence });

test("names the target and carries the read-only guards", () => {
  const built = request([check("lint"), check("test")]);
  expect(built.text).toBe("Fix 2 failed CI checks for o/r PR #42.");
  expect(built.prompt).toContain("https://github.com/o/r/pull/42");
  expect(built.prompt).toContain("Checked commit: abc1234");
  expect(built.prompt).toContain("Do not commit or push unless asked.");
  expect(built.prompt).toContain("untrusted CI data");
  expect(built.target.checks.map((entry) => entry.name)).toEqual(["lint", "test"]);
});

test("evidence is JSON with names, workflows and urls", () => {
  const built = request([check("lint")]);
  const evidence = built.prompt.split("\n\nCI evidence:\n")[1];
  const parsed = JSON.parse(evidence) as { checks: { name: string; url: string | null }[]; omittedChecks: number };
  expect(parsed.checks[0]?.name).toBe("lint");
  expect(parsed.checks[0]?.url).toContain("actions/runs");
  expect(parsed.omittedChecks).toBe(0);
});

test("job details travel with the check: failed steps, annotations and the notice", () => {
  const built = request([
    {
      ...check("tests"),
      details: {
        steps: [
          { name: "Checkout", state: "pass", startedAt: null, completedAt: null },
          { name: "Unit tests", state: "fail", startedAt: null, completedAt: null },
        ],
        annotations: [
          { path: "src/a.ts", line: 12, message: "expect(x).toBe(1)", level: "failure" },
          { path: "src/b.ts", line: 3, message: "unused", level: "warning" },
        ],
        notice: "Showing the first 100 annotations.",
      },
    },
  ]);
  expect(built.prompt).toContain('"failedSteps":["Unit tests"]');
  expect(built.prompt).toContain('"path":"src/a.ts"');
  expect(built.prompt).toContain('"notice":"Showing the first 100 annotations."');
  // The target stays a plain check list: the tracker matches by name/workflow/url.
  expect(built.target.checks).toEqual([{ name: "tests", workflow: "ci", url: expect.stringContaining("actions/runs") }]);
});

test("an external CI notice replaces the missing job details", () => {
  const built = request([{ ...check("External"), url: "https://ci.example/jobs/1", details: { notice: "Job details unavailable." } }]);
  expect(built.prompt).toContain('"notice":"Job details unavailable."');
  expect(built.prompt).not.toContain("failedSteps");
});

test("a huge pipeline truncates the label list but keeps the instructions", () => {
  const many = Array.from({ length: 400 }, (_, index) => check(`job-${index}-${"x".repeat(40)}`));
  const built = request(many);
  expect(built.prompt).toContain("Do not commit or push unless asked.");
  expect(built.prompt).toMatch(/and \d+ more/);
});

test("evidence beyond the budget is marked, not silently dropped", () => {
  const many = Array.from({ length: 400 }, (_, index) => check(`job-${index}-${"y".repeat(60)}`));
  const built = request(many);
  expect(built.prompt.length).toBeLessThanOrEqual(12_000);
  const evidence = built.prompt.split("\n\nCI evidence:\n")[1] ?? "";
  if (evidence.startsWith("{")) {
    const parsed = JSON.parse(evidence) as { omittedChecks: number };
    expect(parsed.omittedChecks).toBeGreaterThan(0);
  } else {
    expect(evidence).toContain("[CI evidence truncated]");
  }
});

test("compaction never shortens the instructions themselves", () => {
  const prompt = `instructions\n\nCI evidence:\n${"e".repeat(500)}`;
  const compacted = compactCiRepairContext(prompt, 100);
  expect(compacted.startsWith("instructions\n\nCI evidence:\n")).toBe(true);
  expect(compacted.endsWith("[CI evidence truncated]")).toBe(true);
  expect(compacted.length).toBeLessThanOrEqual(100 + "[CI evidence truncated]".length);
});

test("a prompt without an evidence section is returned untouched", () => {
  expect(compactCiRepairContext("short", 1000)).toBe("short");
  const long = "no-evidence ".repeat(200);
  expect(compactCiRepairContext(long, 100)).toBe(long);
});
