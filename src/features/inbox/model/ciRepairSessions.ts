import type { Session } from "../../../lib/protocol";
import type { LiveSession } from "../../../lib/store";
import { inboxAskFor } from "../../../lib/inbox-ask";
import { mergeProjectSessions } from "../../../hooks/use-project-sessions";

/**
 * Which of the project's chats may take a CI repair (monocode's
 * `model/ciRepairSessions.ts`): everything listed for the project, plus live
 * sessions pi has not filed yet, minus the chats that are busy, waiting for
 * input, or belong to an Inbox Ask pane — those are discussions about an item,
 * never a place to run the fix.
 */
export function ciRepairSessions(cwd: string, listed: readonly Session[], live: readonly LiveSession[]): Session[] {
  const askConnections = new Set(
    live.filter((session) => session.connectionId && inboxAskFor(session.connectionId)).map((session) => session.path),
  );
  const unavailable = new Set(
    live.filter((session) => session.running || session.needsInput).map((session) => session.path),
  );
  return mergeProjectSessions(cwd, [...listed], live.filter((session) => !askConnections.has(session.path))).sessions.filter(
    (session) => !unavailable.has(session.path) && !askConnections.has(session.path),
  );
}
