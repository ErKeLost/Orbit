import type { DisplayMessage, Part, PiMessage, Tool } from "../../lib/protocol";
import { IMAGE_TOOL_NAME } from "../../lib/protocol";
import { CODEMODE_TOOL } from "../../lib/capabilities";
import { toolKind } from "../../lib/tool-activity";
import { withoutRuntimeImageNotes } from "../../lib/image-note";

/**
 * Projects Pi's message stream onto Orbit's turn grammar:
 *
 *   user bubble
 *   [fold line: "worked for 14s"]   ← the work, folded once answered
 *     phase · phase · phase                  ← reasoning/tools grouped by narration
 *   final answer (full-size prose)
 *   footer: copy · actions · time
 *
 * Pure functions only, so the grouping can be unit-tested without React.
 */

type StepKind = "think" | "tool" | "note" | "image";

export type TurnStep = {
  key: string;
  kind: StepKind;
  /** Thinking or note text. */
  text?: string;
  /** Tool call part (kind === "tool" | "image"). */
  part?: Part;
  /** Owning assistant message index within the turn. */
  messageIndex: number;
  /** Role of the message this step came from (assistant prose is a message, not fold narration). */
  role: string;
  /** True while this step is the live tail of a streaming message. */
  live: boolean;
};

type WorkCategory = "edit" | "research" | "run" | "agent" | "computer" | "other";

export type Phase = {
  key: string;
  kind: WorkCategory | "think" | "note";
  headline?: TurnStep;
  steps: TurnStep[];
};

/** One node of the ordered turn timeline: assistant prose or a work group. */
export type TimelineSegment =
  | { kind: "prose"; key: string; step: TurnStep; answer: boolean }
  | { kind: "work"; key: string; phase: Phase };

type ProjectedTurn = {
  /** The user message that opened the turn, if any. */
  user?: DisplayMessage;
  /** Assistant/tool messages that answered it, in order. */
  items: DisplayMessage[];
  /** Work that folds behind the fold line. */
  work: TurnStep[];
  /** Generated images, always visible outside the fold (Orbit's image blocks). */
  images: TurnStep[];
  /** The final answer's prose (and images), shown outside the fold. */
  answer: TurnStep[];
  /** Ordered prose + work-group sequence for the turn. */
  timeline: TimelineSegment[];
  /** Special rows (bash executions, compaction summaries) that stand alone. */
  specials: DisplayMessage[];
  /** The final assistant message, for copy/branch/time. */
  last?: DisplayMessage;
};

function contentParts(message: PiMessage): Part[] {
  if (Array.isArray(message.content)) return message.content;
  return message.content ? [{ type: "text", text: message.content }] : [];
}

export function userText(message: PiMessage) {
  const joined = contentParts(message)
    .flatMap((part) => (part.type === "text" && part.text ? [withoutRuntimeImageNotes(part.text)] : []))
    .join("\n")
    .trim();
  // 子 agent 初始任务自带 `Message Type: NEW_TASK ... Payload:` 协议头，在气泡里剥掉机器信封只留真实任务正文。
  return /^Message Type:\s*/.test(joined) ? stripAgentEnvelope(joined) : joined;
}

/** 用户消息里的附件：保留 part 本身，由渲染层决定走 base64 还是落盘路径。 */
export function userImages(message: PiMessage) {
  return contentParts(message).filter((part) => part.type === "image" && (part.data || part.file || part.url || (part.session && typeof part.at === "number")));
}

export function toolName(part: Part, tools: Record<string, Tool>) {
  return part.name ?? tools[part.id ?? ""]?.name ?? "tool";
}

function isImageTool(part: Part, tools: Record<string, Tool>) {
  const name = part.name ?? tools[part.id ?? ""]?.name;
  if (name) return name === IMAGE_TOOL_NAME;
  return (tools[part.id ?? ""]?.images?.length ?? 0) > 0;
}

/** A `codemode` call, however the runtime registers the tool. */
export function isCodemodeCall(part: Part | undefined, tools: Record<string, Tool>) {
  return Boolean(part && part.type === "toolCall" && toolName(part, tools) === CODEMODE_TOOL);
}

/** The codemode source grammar: `// @options:` may only be the first line. */
const CODEMODE_OPTIONS_LINE = /^[ \t]*\/\/ @options:/;
const CODEMODE_COMMENT = /^(?:\/\/+|\/\*+|\*)\s*(.*?)\s*(?:\*\/.*)?$/;
const CODEMODE_TITLE_MAX = 60;

/**
 * The title a codemode row carries after "Run code": the first comment the
 * model wrote. The `// @options:` line is a header and not a title, and neither
 * is the bare `/**` of a block comment. A script that opens on code is named
 * by the tools it calls instead, so the row still says more than "Run code".
 */
export function codemodeTitle(args: unknown) {
  const code = args && typeof args === "object" && typeof (args as { code?: unknown }).code === "string" ? (args as { code: string }).code : "";
  const lines = code.replace(/\r/g, "").split("\n");
  for (const line of lines) {
    const text = line.trim();
    if (!text || CODEMODE_OPTIONS_LINE.test(text)) continue;
    const comment = CODEMODE_COMMENT.exec(text);
    if (!comment) break;
    const title = comment[1].replace(/^(?:标题|title)\s*[:：]\s*/i, "").replace(/\s+/g, " ").trim();
    if (title) return title.length > CODEMODE_TITLE_MAX ? `${title.slice(0, CODEMODE_TITLE_MAX - 1)}…` : title;
  }
  const called: string[] = [];
  for (const match of code.matchAll(/\btools\.([A-Za-z_$][\w$]*)/g)) {
    // `mcp__github__get_me` reads better as `github.get_me` in a row.
    const name = match[1].replace(/^mcp__(.+?)__/, "$1.");
    if (!called.includes(name)) called.push(name);
    if (called.length === 3) break;
  }
  return called.join(" · ");
}

export function workCategory(name: string): WorkCategory {
  const kind = toolKind(name);
  // browser_*、gui_task 和历史 browser_task 都按浏览器/电脑工具展示。
  if (kind === "computer") return "computer";
  // 委派工具才叫子 agent：`spawn_agent` / `wait_agent` / `delegate` / `run_workflow`，
  // 或某家 harness 里光秃秃的 `task`——但 `xxx_task` 永远不是。
  if (/(^|[_-])(agent|subagent|delegate|workflow)([_-]|$)|^task$/i.test(name)) return "agent";
  if (kind === "edit") return "edit";
  if (kind === "read" || kind === "search") return "research";
  if (kind === "command") return "run";
  return "other";
}

/**
 * An inter-agent envelope (`Message Type:` / `Task name:` / `Sender:` / …) is
 * machine framing, not prose. The fold shows the payload it wraps, because the
 * activity row directly above it already names the worker and its status.
 */
const ENVELOPE_KEYS = /^(Message Type|Task name|Sender|Role|Worktree|Status|Payload|Error):/

function stripAgentEnvelope(text: string) {
  const lines = text.split("\n");
  let seenKey = false;
  let index = 0;
  while (index < lines.length) {
    const line = lines[index].trim();
    if (line && !ENVELOPE_KEYS.test(line)) break;
    if (line) seenKey = true;
    index += 1;
  }
  if (!seenKey) return text.trim();
  return lines.slice(index).join("\n").trim() || text.trim();
}

/** Steps for one assistant message: thinking, notes (non-final prose), tools. */
function messageSteps(item: DisplayMessage, messageIndex: number, live: boolean, tools: Record<string, Tool>): TurnStep[] {
  const parts = contentParts(item.message);
  const role = item.message.role ?? "";
  return parts.flatMap((part, partIndex): TurnStep[] => {
    const key = `${item.id}-${partIndex}`;
    const tail = live && partIndex === parts.length - 1;
    if (part.type === "thinking") {
      if (!part.thinking?.trim() && !(tail && !part.thinkingComplete)) return [];
      return [{ key, kind: "think", text: part.thinking ?? "", messageIndex, role, live: tail && !part.thinkingComplete }];
    }
    if (part.type === "toolCall") {
      return [{ key, kind: isImageTool(part, tools) ? "image" : "tool", part, messageIndex, role, live: Boolean(tools[part.id ?? ""]?.running) }];
    }
    if (part.type === "text") {
      const raw = part.text ?? "";
      const text = withoutRuntimeImageNotes(item.message.role === "custom" ? stripAgentEnvelope(raw) : raw);
      if (!text.trim()) return [];
      return [{ key, kind: "note", text, messageIndex, role, live: tail }];
    }
    if (part.type === "image") {
      return [{ key, kind: "image", part, messageIndex, role, live: false }];
    }
    return [];
  });
}

const SPECIAL_ROLES = new Set(["bashExecution", "compactionSummary"]);

/**
 * Splits one transcript group (a user message or an assistant run) into the
 * work that folds and the answer that stays. The answer is the trailing prose
 * of the final message once it stopped normally; everything before it is work.
 */
export function projectTurn(
  items: DisplayMessage[],
  tools: Record<string, Tool>,
  streaming: boolean,
): ProjectedTurn {
  const first = items[0];
  if (first?.message.role === "user") {
    return { user: first, items: [], work: [], images: [], answer: [], timeline: [], specials: [] };
  }
  const specials = items.filter((item) => SPECIAL_ROLES.has(item.message.role));
  const assistant = items.filter((item) => !SPECIAL_ROLES.has(item.message.role));
  const steps = assistant.flatMap((item, index) => messageSteps(item, index, streaming && index === assistant.length - 1, tools));
  const last = assistant.at(-1);
  // The answer is the trailing run of prose in the final assistant message. The
  // walk itself is the whole test: a non-note step (a tool call) after the prose
  // means that prose was narration leading into the call, so it stays work.
  //
  // Two gates used to sit in front of it and both hid real answers:
  // - `stopReason` had to be "stop", so a turn that ended in an error or ran out
  //   of room buried the agent's own explanation of what went wrong — the one
  //   thing a reader needs most in that case.
  // - the message had to contain no tool call at all, which also suppressed
  //   prose that came *after* a call in the same message.
  // Streaming prose is promoted as it arrives and drops back onto the work
  // timeline when a tool call follows it; that is the one accepted transition,
  // and it is the same rule at the end of the turn as in the middle of it.
  // Successful image generations are content, not process (Orbit appends them
  // as first-class image blocks): lift them out of the work steps so they render
  // outside the fold. Failed calls stay behind as ordinary tool rows.
  const imageSteps = steps.filter(
    (step) => step.kind === "image" && step.part?.type === "toolCall" && !tools[step.part.id ?? ""]?.isError,
  );
  const imageKeys = new Set(imageSteps.map((step) => step.key));
  // A leading assistant thinking-only message before the first tool call is
  // part of the first work group, not its own prose paragraph. It stays in
  // `work` so the renderer can fold it with the tool it introduces.
  const workRest = steps.filter((step) => !imageKeys.has(step.key));
  // The answer is the trailing prose of the turn: what the model wrote after
  // its last tool call. Prose that leads into a call is narration for the work
  // that follows, so it stays on the timeline as the headline of its own phase
  // (rendered in full, never truncated) instead of being hoisted below the
  // fold away from the steps it introduces. Streaming prose is the tail of the
  // turn the moment it arrives, so it is promoted at once (the rule above).
  // Inline images are content wherever they sit; sub-agent envelopes / custom
  // messages keep their fold behavior.
  const isContent = (step: TurnStep) =>
    isNarration(step) || (step.kind === "image" && step.part?.type === "image");
  let cut = workRest.length;
  while (cut > 0 && isContent(workRest[cut - 1]!)) cut -= 1;
  const answer = workRest.filter((step, index) => index >= cut || (step.kind === "image" && step.part?.type === "image"));
  const answerKeys = new Set(answer.map((step) => step.key));
  const work = workRest.filter((step) => !answerKeys.has(step.key));
  return {
    items,
    work,
    images: imageSteps,
    answer,
    timeline: buildTurnTimeline(steps.filter((step) => !imageKeys.has(step.key)), tools, answerKeys, imageKeys),
    specials,
    last,
  };
}

/**
 * Ordered timeline projection: assistant prose segments and grouped work
 * segments in the order they actually occurred. Prose is a first-class
 * sibling of each work group (never a phase headline); the final answer is
 * the trailing prose segment and keeps its answer styling.
 */
export function buildTurnTimeline(
  steps: TurnStep[],
  tools: Record<string, Tool>,
  answerKeys: ReadonlySet<string> = new Set(),
  imageKeys: ReadonlySet<string> = new Set(),
): TimelineSegment[] {
  const segments: TimelineSegment[] = [];
  let workBatch: TurnStep[] = [];
  const flushWork = () => {
    if (workBatch.length === 0) return;
    for (const phase of buildPhases(workBatch, tools)) {
      segments.push({ kind: "work", key: `work:${phase.key || phase.steps[0]?.key || segments.length}`, phase });
    }
    workBatch = [];
  };
  // A leading assistant thinking-only message before the first tool call is
  // part of the first work group (not its own paragraph): the reader sees
  // "Working…" then the tool summary, with the thinking folded inside it.
  let leadingThink = true;
  for (const step of steps) {
    if (imageKeys.has(step.key)) continue;
    if (step.kind === "note") {
      flushWork();
      segments.push({ kind: "prose", key: `prose:${step.key}`, step, answer: answerKeys.has(step.key) });
      continue;
    }
    if (step.kind === "think" && leadingThink && workBatch.length === 0) {
      workBatch.push(step);
      continue;
    }
    leadingThink = false;
    if (step.kind === "image" && step.part?.type === "image") {
      flushWork();
      segments.push({ kind: "prose", key: `prose:${step.key}`, step, answer: true });
      continue;
    }
    workBatch.push(step);
  }
  flushWork();
  return segments;
}

/**
 * The agent's own prose on the work timeline: narration that titles its phase
 * and stays on the rail in full. Sub-agent envelopes (role `custom`) are not.
 */
function isNarration(step: Pick<TurnStep, "kind" | "role">) {
  return step.kind === "note" && step.role === "assistant";
}

/**
 * Groups consecutive work steps into phases. Assistant prose is not a phase
 * headline anymore: it is projected as its own timeline segment. A `custom`
 * note (sub-agent envelope etc.) that sits inside a work run still starts a
 * new phase and titles it.
 */
export function buildPhases(steps: TurnStep[], tools: Record<string, Tool>): Phase[] {
  const phases: Phase[] = [];
  let current: Phase | undefined;
  const open = (kind: Phase["kind"], headline?: TurnStep) => {
    current = { key: headline?.key ?? "", kind, headline, steps: [] };
    phases.push(current);
    return current;
  };
  for (const step of steps) {
    if (step.kind === "note") {
      if (!isNarration(step)) {
        open("note", step);
      }
      continue;
    }
    if (step.kind === "think") {
      // Thinking never opens a new phase on its own: consecutive tool batches
      // between two narration paragraphs are one work group with one summary
      // row, instead of a stack of identical "运行了 2 条命令" rows.
      if (!current) current = open("think");
      current.steps.push(step);
      if (!current.key) current.key = step.key;
      continue;
    }
    if (!current) current = open("other");
    if (!current.key) current.key = step.key;
    current.steps.push(step);
    if (step.part) {
      const category = workCategory(toolName(step.part, tools));
      if (current.kind === "think" || current.kind === "note" || current.kind === "other") current.kind = category;
    }
  }
  for (const phase of phases) {
    // A custom-note headline is rendered as the phase title; keep its text out
    // of the step list so it is not printed twice.
    if (phase.headline) phase.steps = phase.steps.filter((step) => step.key !== phase.headline?.key);
  }
  return phases;
}

type Tally = { edits: Set<string>; reads: Set<string>; searches: number; runs: number; agents: number; computer: number; others: number; failed: number; order: WorkCategory[] };

function stepTarget(part: Part) {
  const args = part.arguments ?? {};
  for (const field of ["path", "file_path", "filePath", "file"]) {
    const value = args[field];
    if (typeof value === "string" && value) return value;
  }
  return part.id ?? "";
}

function tally(steps: TurnStep[], tools: Record<string, Tool>): Tally {
  const result: Tally = { edits: new Set(), reads: new Set(), searches: 0, runs: 0, agents: 0, computer: 0, others: 0, failed: 0, order: [] };
  for (const step of steps) {
    if (step.kind !== "tool" && step.kind !== "image") continue;
    if (!step.part || step.part.type !== "toolCall") continue;
    if (tools[step.part.id ?? ""]?.isError) result.failed += 1;
    const name = toolName(step.part, tools);
    const category = workCategory(name);
    if (!result.order.includes(category)) result.order.push(category);
    if (category === "edit") result.edits.add(stepTarget(step.part));
    else if (category === "research") {
      if (toolKind(name) === "read") result.reads.add(stepTarget(step.part));
      else result.searches += 1;
    } else if (category === "run") result.runs += 1;
    else if (category === "agent") result.agents += 1;
    else if (category === "computer") result.computer += 1;
    else result.others += 1;
  }
  return result;
}

const fileCount = (files: Set<string>) => `${files.size} 个文件`;

function categorySummary(kind: WorkCategory, t: Tally, live: boolean) {
  switch (kind) {
    case "edit":
      return `${live ? "正在编辑" : "编辑了"} ${fileCount(t.edits)}`;
    case "research":
      if (t.reads.size > 0 && t.searches === 0) return `${live ? "正在读取" : "读取了"} ${fileCount(t.reads)}`;
      if (t.reads.size === 0) return live ? "正在搜索项目" : "搜索了项目";
      return live ? "正在浏览项目" : "浏览了项目";
    case "run":
      return t.runs === 1 ? (live ? "正在运行命令" : "运行了命令") : `${live ? "正在运行" : "运行了"} ${t.runs} 条命令`;
    case "agent":
      return t.agents === 1 ? (live ? "正在运行子 agent" : "运行了子 agent") : `${live ? "正在运行" : "运行了"} ${t.agents} 个子 agent`;
    case "computer":
      return live ? "正在操作电脑" : `操作了电脑 ${t.computer} 次`;
    default:
      return t.others === 1 ? (live ? "正在调用工具" : "调用了工具") : `${live ? "正在调用" : "调用了"} ${t.others} 个工具`;
  }
}

/** Orbit's `workSummaryLine`, in Chinese. */
export function workSummaryLine(steps: TurnStep[], tools: Record<string, Tool>, live = false) {
  const t = tally(steps, tools);
  if (t.order.length === 0) return live ? "正在思考" : "已思考";
  const running = live ? t.order.at(-1) : undefined;
  const summary = t.order.map((kind) => categorySummary(kind, t, kind === running)).join(" · ");
  // 失败数跟在后面：一排 17 行里哪些没成，是读摘要的人最先要知道的。
  return t.failed ? `${summary} · ${t.failed} 个失败` : summary;
}

/** First readable paragraph of prose, stripped of markdown (Orbit `proseSummary`). */
export function proseSummary(text: string) {
  const body = text.replace(/```[\s\S]*?(?:```|$)/g, " ");
  const paragraph = body.split(/\n\s*\n/).map((part) => part.trim()).find(Boolean) ?? "";
  return paragraph
    .replace(/^\s{0,3}(?:#{1,6}|>|[-*+]|\d+\.)\s+/gm, "")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/(\*\*|__)(.+?)\1/g, "$2")
    .replace(/(\*|_)(.+?)\1/g, "$2")
    .replace(/\s+/g, " ")
    .trim();
}

export function phaseTitle(phase: Phase, tools: Record<string, Tool>, live: boolean) {
  // Assistant prose is no longer a phase headline; a remaining headline is a
  // custom (non-assistant) note that still introduces this work group.
  return workSummaryLine(phase.steps, tools, live);
}

function formatElapsed(elapsedMs: number | null | undefined) {
  if (elapsedMs == null || !Number.isFinite(elapsedMs)) return null;
  const totalSec = Math.max(1, Math.round(elapsedMs / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const minutes = Math.floor(totalSec / 60);
  const seconds = totalSec % 60;
  return seconds ? `${minutes}m ${seconds}s` : `${minutes}m`;
}

/** Orbit `formatWorkingDuration`, without the model prefix: "worked for 14s". */
export function formatWorkingDuration(elapsedMs: number | null | undefined, modelName?: string, done = false) {
  const who = modelName?.trim();
  const elapsed = formatElapsed(elapsedMs);
  const verb = done ? (who ? "worked" : "Worked") : who ? "working" : "Working";
  if (elapsed == null) return done ? (who ? `${who} ${verb}` : verb) : who ? `${who} ${verb}…` : `${verb}…`;
  return who ? `${who} ${verb} for ${elapsed}` : `${verb} for ${elapsed}`;
}

/**
 * A tool row: `<action> <target>`. `file` gives the target the file chip;
 * `href` marks a fetch, which gets a site-logo chip. A search with no URL is
 * the results strip, not this row.
 */
type ToolLabel = { action: string; target: string; file: boolean; /** Set on web rows, which carry a site-logo chip. */ web?: boolean; href?: string };

/** The web-search tool, however the extension registers it. */
const WEB_TOOL = /^(web[_-]?search|search[_-]?web|websearch)$/i;
const WEB_MODES = new Set(["search", "fetch", "highlights"]);

/** Tool row label: Orbit's "<Verb> <target>" grammar. */
export function toolLabel(part: Part, tools: Record<string, Tool>): ToolLabel {
  const name = toolName(part, tools);
  const args = part.arguments ?? {};
  const first = (fields: string[]) => {
    for (const field of fields) {
      const value = args[field];
      if (typeof value === "string" && value.trim()) return value.trim().replace(/\s+/g, " ");
    }
    return "";
  };
  const kind = toolKind(name);
  const web = WEB_TOOL.test(name) || (kind === "search" && typeof args.mode === "string" && WEB_MODES.has(args.mode));
  if (web) {
    // A query is not a file, and not a local pattern either: the row names the
    // site it searched (the provider) or the page it fetched (the URL's host).
    const url = first(["url"]);
    const query = first(["query"]);
    const reading = typeof args.mode === "string" && args.mode !== "search";
    return {
      action: reading ? "Fetch" : "Search",
      target: reading ? url || query : query || url,
      file: false,
      web: true,
      href: url || undefined,
    };
  }
  if (kind === "read") return { action: "Read", target: first(["path", "file_path", "filePath", "file", "url"]), file: true };
  if (kind === "edit") return { action: /write|create/i.test(name) ? "Write" : "Edit", target: first(["path", "file_path", "filePath", "file"]), file: true };
  if (kind === "search") return { action: /list|ls/i.test(name) ? "List" : "Search", target: first(["pattern", "query", "glob", "path"]), file: false };
  if (kind === "command") return { action: "Run", target: first(["command", "cmd", "script"]), file: false };
  if (kind === "computer") return { action: "Computer", target: first(["goal", "app", "url", "target"]), file: false };
  // A script is titled by its first comment (see `codemodeTitle`), not by its code.
  if (name === CODEMODE_TOOL) return { action: "Run code", target: codemodeTitle(args), file: false };
  if (name === "run_workflow") {
    return { action: "编排", target: first(["title"]), file: false };
  }
  if (name === "question") {
    const questions = args.questions;
    const firstQuestion = Array.isArray(questions) && questions[0] && typeof questions[0] === "object" ? (questions[0] as { question?: unknown }).question : "";
    return { action: "Ask", target: typeof firstQuestion === "string" ? firstQuestion.replace(/\s+/g, " ").trim() : "", file: false };
  }
  return { action: name, target: first(["path", "query", "command", "input", "url", "name"]), file: false };
}

/** A search that lists pages. A fetch names one URL; a failed call stays a tool row. */
export function isSearchWidget(part: Part | undefined, tools: Record<string, Tool>) {
  if (!part || part.type !== "toolCall") return false;
  if (tools[part.id ?? ""]?.isError) return false;
  const label = toolLabel(part, tools);
  return Boolean(label.web && !label.href);
}
