import type { TeamMember, TeamRoomKind } from "./types";

/** Maximum agent-to-agent wakes one user message can trigger across all branches. */
export const WAKE_BUDGET = 5;

/** Maximum automatic group wakes one background task can trigger between user actions. */
export const GROUP_WAKE_BUDGET = 3;

type WakeBudgetVerdict = "wake" | "wake_last" | "capped";

export function judgeWakeBudget(spent: number): WakeBudgetVerdict {
  if (spent > WAKE_BUDGET) return "capped";
  return spent === WAKE_BUDGET ? "wake_last" : "wake";
}

/**
 * Extract `@MemberName` mentions from a message string against known room members.
 * Matches longest member names first so `@Neon-Pro` does not partially match `@Neon`.
 */
export function extractMentionedMembers(
  text: string,
  roomMembers: readonly Pick<TeamMember, "id" | "name">[],
): string[] {
  if (!text.includes("@") || roomMembers.length === 0) return [];
  const sorted = [...roomMembers].sort((a, b) => b.name.length - a.name.length);
  const found: string[] = [];
  const lower = text.toLowerCase();

  let index = 0;
  while (index < lower.length) {
    const at = lower.indexOf("@", index);
    if (at < 0) break;
    // `@` must be at start of text or preceded by whitespace / CJK punctuation.
    const prev = at > 0 ? lower[at - 1]! : " ";
    if (/[a-z0-9_]/i.test(prev)) {
      index = at + 1;
      continue;
    }
    const after = lower.slice(at + 1);
    let matched: Pick<TeamMember, "id" | "name"> | undefined;
    for (const candidate of sorted) {
      const target = candidate.name.toLowerCase();
      if (!target || !after.startsWith(target)) continue;
      const nextChar = after[target.length];
      // Must end at boundary (whitespace, punctuation, CJK char after ASCII name, or end).
      if (nextChar && /[a-z0-9_-]/i.test(nextChar) && /[a-z0-9_-]/i.test(target.at(-1) ?? "")) {
        continue;
      }
      matched = candidate;
      break;
    }
    if (matched) {
      if (!found.includes(matched.id)) found.push(matched.id);
      index = at + 1 + matched.name.length;
    } else {
      index = at + 1;
    }
  }
  return found;
}

type RouteUserMessageResult = {
  targets: string[];
  named: string[];
  reason: "captain" | "mention" | "steward" | "single" | "no_steward";
};

/**
 * Pure routing rule (aligned with Eta's `conversations/routing.ts`):
 * 1. Captain direct room -> Captain
 * 2. Explicit `@member` mentions -> mentioned room participants
 * 3. No `@` and room has an active Steward -> Steward
 * 4. No Steward and only 1 participant -> that participant
 * 5. Otherwise -> wakes nobody (never guesses)
 */
export function routeTeamUserMessage(input: {
  kind: TeamRoomKind;
  participantIds: readonly string[];
  stewardMemberId?: string | null;
  mentionedIds: readonly string[];
}): RouteUserMessageResult {
  const validMentions = [...new Set(input.mentionedIds)].filter((id) =>
    input.participantIds.includes(id),
  );
  if (input.kind === "captain") {
    return {
      targets: [...input.participantIds],
      named: validMentions,
      reason: "captain",
    };
  }
  if (validMentions.length > 0) {
    return { targets: validMentions, named: validMentions, reason: "mention" };
  }
  if (input.stewardMemberId && input.participantIds.includes(input.stewardMemberId)) {
    return { targets: [input.stewardMemberId], named: [], reason: "steward" };
  }
  if (input.participantIds.length === 1) {
    return { targets: [input.participantIds[0]!], named: [], reason: "single" };
  }
  return { targets: [], named: [], reason: "no_steward" };
}

/** Resolve member names or IDs passed to `team_mention` / `draft_task` / `finish_task`. */
export function resolveNamedMembers(
  wanted: readonly string[],
  roomMembers: readonly Pick<TeamMember, "id" | "name" | "systemRole">[],
  selfId?: string,
): { ids: string[]; unknown: string[] } {
  const ids: string[] = [];
  const unknown: string[] = [];
  for (const raw of wanted) {
    const clean = raw.trim().replace(/^@/, "");
    if (!clean) continue;
    const byId = roomMembers.find((m) => m.id === clean);
    const byName = roomMembers.filter((m) => m.name.toLowerCase() === clean.toLowerCase());
    const found =
      byId ??
      byName.find((m) => m.systemRole === "captain") ??
      byName[0];
    if (!found) {
      unknown.push(raw);
    } else if (found.id !== selfId && !ids.includes(found.id)) {
      ids.push(found.id);
    }
  }
  return { ids, unknown };
}
