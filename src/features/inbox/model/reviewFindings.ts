import { SEVERITY_ORDER, type ReviewSeverity } from "./inboxReview";
import type { DisplayMessage, Part } from "../../../lib/protocol";

/**
 * The machine-readable half of a review.
 *
 * The protocol makes the agent append one ```json block with its findings; this
 * parses it back so the pane can group, filter and hand a selection to the fix
 * loop. It is deliberately forgiving about what it reads (severity synonyms from
 * other reviewers, string line numbers) and strict about what it accepts (a
 * finding without a file is dropped, never invented).
 */

export type ReviewFinding = {
  severity: ReviewSeverity;
  file: string;
  line: number | null;
  issue: string;
  why: string;
  impact: string;
  fix: string;
};

export type ReviewReport = { summary: string; findings: ReviewFinding[] };

const SEVERITY_ALIASES: Record<string, ReviewSeverity> = {
  important: "important",
  critical: "important",
  blocker: "important",
  major: "important",
  error: "important",
  nit: "nit",
  minor: "nit",
  trivial: "nit",
  style: "nit",
  info: "nit",
  "pre-existing": "pre-existing",
  pre_existing: "pre-existing",
  preexisting: "pre-existing",
  existing: "pre-existing",
};

export function normalizeSeverity(value: unknown): ReviewSeverity {
  if (typeof value !== "string") return "nit";
  return SEVERITY_ALIASES[value.trim().toLowerCase()] ?? "nit";
}

/** Plain text of one assistant message, whatever shape pi stored it in. */
export function assistantText(message: DisplayMessage["message"] | undefined): string {
  if (!message) return "";
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return "";
  return message.content
    .map((part: Part) => (part.type === "text" ? (part.text ?? "") : ""))
    .filter(Boolean)
    .join("\n");
}

/** The last assistant message in a transcript — what the pane renders. */
export function lastAssistantText(messages: readonly DisplayMessage[]): string {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.message.role !== "assistant") continue;
    const text = assistantText(message.message);
    if (text.trim()) return text;
  }
  return "";
}

function toFinding(value: unknown): ReviewFinding | null {
  if (!value || typeof value !== "object") return null;
  const row = value as Record<string, unknown>;
  const file = typeof row.file === "string" ? row.file.trim() : "";
  if (!file) return null;
  const rawLine = row.line;
  const line =
    typeof rawLine === "number" && Number.isFinite(rawLine)
      ? Math.trunc(rawLine)
      : typeof rawLine === "string" && /^\d+$/.test(rawLine.trim())
        ? Number(rawLine)
        : null;
  const issue = typeof row.issue === "string" ? row.issue.trim() : "";
  if (!issue) return null;
  return {
    severity: normalizeSeverity(row.severity),
    file,
    line,
    issue,
    why: typeof row.why === "string" ? row.why.trim() : "",
    impact: typeof row.impact === "string" ? row.impact.trim() : "",
    fix: typeof row.fix === "string" ? row.fix.trim() : "",
  };
}

function parseCandidate(raw: string): ReviewReport | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!value || typeof value !== "object") return null;
  const record = value as { findings?: unknown; summary?: unknown };
  if (!Array.isArray(record.findings)) return null;
  const findings = record.findings.map(toFinding).filter((finding): finding is ReviewFinding => finding !== null);
  return {
    summary: typeof record.summary === "string" ? record.summary.trim() : "",
    findings,
  };
}

/**
 * Read the report out of an assistant message. Later blocks win: a review that
 * restates its findings while fixing them should show the newest ones.
 */
export function parseReviewReport(text: string): ReviewReport | null {
  const blocks = [...text.matchAll(/```(?:json)?\s*\n([\s\S]*?)```/g)].map((match) => match[1] ?? "");
  for (let index = blocks.length - 1; index >= 0; index -= 1) {
    const parsed = parseCandidate(blocks[index]!);
    if (parsed) return parsed;
  }
  // Some agents emit the object bare at the very end.
  const bare = text.lastIndexOf('{"findings"');
  const alternate = text.lastIndexOf('{"summary"');
  const start = Math.max(bare, alternate);
  if (start >= 0) {
    for (let end = text.length; end > start; end -= 1) {
      const parsed = parseCandidate(text.slice(start, end));
      if (parsed) return parsed;
    }
  }
  return null;
}

export function countBySeverity(findings: readonly ReviewFinding[]): Record<ReviewSeverity, number> {
  const counts: Record<ReviewSeverity, number> = { important: 0, "pre-existing": 0, nit: 0 };
  for (const finding of findings) counts[finding.severity] += 1;
  return counts;
}

export function sortFindings(findings: readonly ReviewFinding[]): ReviewFinding[] {
  const rank = (severity: ReviewSeverity) => SEVERITY_ORDER.indexOf(severity);
  return [...findings].sort((left, right) => rank(left.severity) - rank(right.severity));
}
