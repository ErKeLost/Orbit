import { toolResultText, type PiMessage, type Tool } from "../../lib/protocol";

export type WorkspaceBusyInfo = {
  code: "WORKSPACE_BUSY";
  message: string;
  retryable: boolean;
};

const WORKSPACE_BUSY_DEFAULT_MESSAGE =
  "The workspace is currently being modified by another agent. Please try again shortly.";

export function parseWorkspaceBusyText(raw: unknown): WorkspaceBusyInfo | null {
  const text = typeof raw === "string" ? raw : toolResultText(raw);
  if (!text) return null;
  const trimmed = text.trim();
  const candidates = [trimmed];
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start > 0 && end > start) candidates.push(trimmed.slice(start, end + 1));
  for (const candidate of candidates) {
    try {
      const value = JSON.parse(candidate) as { code?: unknown; message?: unknown; retryable?: unknown } | null;
      if (value && value.code === "WORKSPACE_BUSY") {
        return {
          code: "WORKSPACE_BUSY",
          message: typeof value.message === "string" && value.message.trim() ? value.message : WORKSPACE_BUSY_DEFAULT_MESSAGE,
          retryable: value.retryable !== false,
        };
      }
    } catch {
      /* not JSON */
    }
  }
  return null;
}

export function isOperationAbortedResult(raw: unknown): boolean {
  const text = typeof raw === "string" ? raw : toolResultText(raw);
  return /\b(?:Operation aborted|Request was aborted)\b/i.test(text ?? "");
}

/** Find WORKSPACE_BUSY only among the tool calls belonging to this turn. */
export function workspaceBusyForItems(
  items: readonly { message: PiMessage }[],
  tools: Record<string, Tool | undefined>,
): WorkspaceBusyInfo | null {
  for (const item of items) {
    const content = item.message.content;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (!part || part.type !== "toolCall" || !part.id) continue;
      const info = parseWorkspaceBusyText(tools[part.id]?.result);
      if (info) return info;
    }
  }
  return null;
}
