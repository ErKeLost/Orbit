import type { DisplayMessage, Part, Tool, Transcript } from "../../lib/protocol";
import { toolLabel, toolName, type TurnStep } from "./turnModel";

/**
 * OpenCode's `todowrite` list, as the user sees it.
 *
 * The tool keeps no server state: the current plan is the input of the latest
 * call. Pi has no paired read tool — this module is that read.
 */

export type TodoStatus = "pending" | "in_progress" | "completed" | "cancelled";

export type Todo = {
  content: string;
  status: TodoStatus;
};

const STATUSES = new Set<TodoStatus>(["pending", "in_progress", "completed", "cancelled"]);

export function isTodoToolName(name: string) {
  return /^(?:todo[_-]?write|todo[_-]?read)$/i.test(name);
}

export function isTodoStep(step: TurnStep, tools: Record<string, Tool>) {
  return step.kind === "tool" && step.part != null && isTodoToolName(toolName(step.part, tools));
}

function asStatus(value: unknown): TodoStatus {
  return typeof value === "string" && STATUSES.has(value as TodoStatus) ? (value as TodoStatus) : "pending";
}

/** `null` when the value is not a list at all; `[]` is a deliberate clear. */
export function todosFromValue(value: unknown): Todo[] | null {
  if (!Array.isArray(value)) return null;
  const todos: Todo[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const content = typeof record.content === "string" ? record.content.trim() : "";
    if (!content) continue;
    todos.push({ content, status: asStatus(record.status) });
  }
  return todos;
}

export function todosFromCall(part: Part | undefined, tool: Tool | undefined): Todo[] | null {
  const details = tool?.details as { todos?: unknown } | undefined;
  const fromDetails = todosFromValue(details?.todos);
  if (fromDetails) return fromDetails;
  const args = (part?.arguments ?? tool?.args) as { todos?: unknown } | undefined;
  return todosFromValue(args?.todos);
}

/** The todo in hand: the one in progress, else the next pending, else the last finished. */
export function currentTodo(todos: readonly Todo[]) {
  return (
    todos.find((todo) => todo.status === "in_progress") ??
    todos.find((todo) => todo.status === "pending") ??
    [...todos].reverse().find((todo) => todo.status === "completed") ??
    todos[0]
  );
}

export type TaskChild = {
  key: string;
  label: string;
  durationMs?: number;
  running: boolean;
};

export type TaskPlan = {
  todos: Todo[];
  /**
   * The turn the write belongs to: the `startedAt` of the assistant message
   * carrying it. Every assistant message of one run — steer segments included —
   * shares that stamp (`message_start`), so it is the same identity the turn
   * clock uses. Absent on reloaded history.
   */
  turn?: number;
  durationMs?: number;
  running: boolean;
  note?: string;
  children: TaskChild[];
};

function activityLabel(action: string, target: string) {
  if (action === "Search" && target) return `Searching for “${target}”`;
  if (action === "Read" && target) return `Reading ${target}`;
  if (action === "Fetch" && target) return `Fetching ${target}`;
  if (action === "Edit" && target) return `Editing ${target}`;
  if (action === "Write" && target) return `Writing ${target}`;
  if (action === "Run" && target) return `Running ${target}`;
  return [action, target].filter(Boolean).join(" ");
}

/**
 * The plan this turn is working from. The composer dock shows the points
 * only — tool calls that followed the write stay in the transcript.
 */
export function planFromSteps(steps: readonly TurnStep[], tools: Record<string, Tool>): TaskPlan | null {
  let lastIndex = -1;
  for (let index = 0; index < steps.length; index += 1) {
    if (isTodoStep(steps[index], tools)) lastIndex = index;
  }
  if (lastIndex < 0) return null;
  const step = steps[lastIndex];
  const part = step.part;
  const tool = part?.id ? tools[part.id] : undefined;
  const todos = todosFromCall(part, tool);
  if (!todos) return null;
  if (!todos.length && !tool?.running && !step.live) return null;

  let note: string | undefined;
  for (let index = lastIndex - 1; index >= 0; index -= 1) {
    const previous = steps[index];
    if (previous.kind === "tool") break;
    if (previous.kind !== "note" || !previous.text) continue;
    const text = previous.text.trim().replace(/\s+/g, " ");
    if (text && text.length <= 160) note = text;
    break;
  }

  const children: TaskChild[] = [];
  for (const later of steps.slice(lastIndex + 1)) {
    if (later.kind !== "tool" || !later.part) continue;
    if (isTodoToolName(toolName(later.part, tools))) continue;
    const labeled = toolLabel(later.part, tools);
    const child = later.part.id ? tools[later.part.id] : undefined;
    const label = activityLabel(labeled.action, labeled.target);
    if (!label) continue;
    children.push({
      key: later.key,
      label,
      durationMs: child?.durationMs,
      running: Boolean(child?.running),
    });
  }

  return {
    todos,
    durationMs: tool?.durationMs,
    running: Boolean(tool?.running) || step.live,
    note,
    children,
  };
}

/** Latest plan in the session, ignoring a failed write. */
export function latestTodos(messages: readonly DisplayMessage[], tools: Record<string, Tool>): Todo[] {
  let found: Todo[] = [];
  for (const item of messages) {
    const content = item.message.content;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (part.type !== "toolCall") continue;
      const name = part.name ?? (part.id ? tools[part.id]?.name : "") ?? "";
      if (!isTodoToolName(name)) continue;
      const tool = part.id ? tools[part.id] : undefined;
      if (tool?.isError) continue;
      const todos = todosFromCall(part, tool);
      if (todos) found = todos;
    }
  }
  return found;
}

/**
 * The plan sitting on the composer: the latest successful write, and the tool
 * calls that followed it until the next user message. A settled plan is still
 * returned; the dock decides whether to keep showing it.
 */
export function latestPlan(messages: readonly DisplayMessage[], tools: Record<string, Tool>): TaskPlan | null {
  let todos: Todo[] | null = null;
  let writeMessage = -1;
  let writePart = -1;
  let turn: number | undefined;
  let durationMs: number | undefined;
  let running = false;

  for (let messageIndex = 0; messageIndex < messages.length; messageIndex += 1) {
    const content = messages[messageIndex].message.content;
    if (!Array.isArray(content)) continue;
    for (let partIndex = 0; partIndex < content.length; partIndex += 1) {
      const part = content[partIndex];
      if (part.type !== "toolCall") continue;
      const name = part.name ?? (part.id ? tools[part.id]?.name : "") ?? "";
      if (!isTodoToolName(name)) continue;
      const tool = part.id ? tools[part.id] : undefined;
      if (tool?.isError) continue;
      const next = todosFromCall(part, tool);
      if (!next) continue;
      todos = next;
      writeMessage = messageIndex;
      writePart = partIndex;
      turn = messages[messageIndex].startedAt;
      durationMs = tool?.durationMs;
      running = Boolean(tool?.running);
    }
  }
  if (!todos || (!todos.length && !running)) return null;

  const children: TaskChild[] = [];
  for (let messageIndex = Math.max(0, writeMessage); messageIndex < messages.length; messageIndex += 1) {
    const item = messages[messageIndex];
    if (messageIndex > writeMessage && item.message.role === "user") break;
    const content = item.message.content;
    if (!Array.isArray(content)) continue;
    const start = messageIndex === writeMessage ? writePart + 1 : 0;
    for (let partIndex = start; partIndex < content.length; partIndex += 1) {
      const part = content[partIndex];
      if (part.type !== "toolCall") continue;
      const name = part.name ?? (part.id ? tools[part.id]?.name : "") ?? "";
      if (isTodoToolName(name)) continue;
      const labeled = toolLabel(part, tools);
      const label = activityLabel(labeled.action, labeled.target);
      if (!label) continue;
      const child = part.id ? tools[part.id] : undefined;
      children.push({
        key: `${item.id}-${partIndex}`,
        label,
        durationMs: child?.durationMs,
        running: Boolean(child?.running),
      });
    }
  }

  return { todos, turn, durationMs, running, children };
}

/**
 * Stable composer selector: the plan on the composer, as a string that only
 * changes when that plan's visible state does.
 *
 * The line on the composer is the running turn's progress bar and nothing
 * else. It appears with the turn's own write and leaves when the turn settles —
 * whether or not the model closed the list first. A list it left open when it
 * stopped answering is not still in progress (the common case: the last write
 * marks one item in progress and the final prose arrives without a final
 * update), and a plan from an earlier turn — the previous question's, or a
 * reloaded session's — is history even when the new turn happens to be running.
 *
 * Only what the line renders goes into the key. Tool calls after the write hang
 * off the plan as children but are not drawn here, and each call start would
 * otherwise re-render the whole composer for nothing.
 */
export function sessionPlanKey(transcript: Pick<Transcript, "messages" | "tools" | "running" | "turnStartedAt">): string {
  if (!transcript.running) return "";
  const plan = latestPlan(transcript.messages, transcript.tools);
  if (!plan || plan.turn === undefined || plan.turn !== transcript.turnStartedAt) return "";
  return JSON.stringify([plan.running ? 1 : 0, plan.todos.map((todo) => [todo.status, todo.content])]);
}

export function parsePlanKey(key: string): TaskPlan | null {
  if (!key) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(key);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  const todos = todosFromValue(
    Array.isArray(parsed[1]) ? parsed[1].map((row) => (Array.isArray(row) ? { status: row[0], content: row[1] } : null)) : null,
  );
  if (!todos) return null;
  return { todos, running: parsed[0] === 1, children: [] };
}

export function formatTaskDuration(elapsedMs: number | null | undefined) {
  if (elapsedMs == null || !Number.isFinite(elapsedMs) || elapsedMs < 500) return null;
  const totalSec = Math.max(1, Math.round(elapsedMs / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const minutes = Math.floor(totalSec / 60);
  const seconds = totalSec % 60;
  return seconds ? `${minutes}m ${seconds}s` : `${minutes}m`;
}
