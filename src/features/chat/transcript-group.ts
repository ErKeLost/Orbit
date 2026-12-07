import type { DisplayMessage } from "../../lib/protocol";
import type { GroupRange } from "../../lib/protocol/grouping";
import { turnElapsedMs } from "../../lib/turn-duration";

type SavedDurations = Readonly<Record<string, number>>;
export type TranscriptGroup = {
  id: string;
  items: DisplayMessage[];
  startedAt?: number;
  elapsedMs?: number;
};

const views = new WeakMap<DisplayMessage, { durations: SavedDurations; fallback?: number; group: TranscriptGroup }>();

/** Keep the props of unchanged visible rows stable, including after an append or paging. */
export function transcriptGroup(messages: DisplayMessage[], range: GroupRange, durations: SavedDurations, fallback?: number): TranscriptGroup {
  const first = messages[range.start];
  const cached = views.get(first);
  if (cached && cached.durations === durations && cached.fallback === fallback &&
      cached.group.items.length === range.end - range.start &&
      cached.group.items.every((item, offset) => item === messages[range.start + offset])) {
    return cached.group;
  }
  const items = messages.slice(range.start, range.end);
  const startedAt = items.find(item => item.startedAt !== undefined)?.startedAt ?? fallback;
  const group = { id: first.id, items, startedAt, elapsedMs: turnElapsedMs(items, durations) };
  views.set(first, { durations, fallback, group });
  return group;
}
