import type { AgentToolResult } from "@earendil-works/pi-agent-core"
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent"
import { parseModelReference, type WorkerModel } from "./model-ref.ts"
import { MAX_ACTIVE_CHILDREN, MAX_AGENT_DEPTH, modelVisibleOutput, SubagentRuntime, type AgentContextMode, type TaskInput } from "./runtime.ts"
import { ROOT_PATH } from "./paths.ts"
import { discoverRoles, formatRoleCatalog, resolveRole } from "./roles.ts"
import { storedRoots } from "../workspace.ts"
import type { AgentNode, AgentSnapshot } from "./types.ts"

type RuntimeContext = Pick<ExtensionContext, "cwd" | "model" | "thinkingLevel" | "sessionManager" | "ui">
type ToolResult = AgentToolResult<AgentSnapshot & { agent?: AgentNode; output?: string }>

export const AGENT_STREAM_STATUS = "gui-agent-stream"
export const AGENT_ROLES_STATUS = "gui-agent-roles"

export const SUBAGENT_TOOL_NAMES = [
  "spawn_agent",
  "define_subagent",
  "send_message",
  "followup_task",
  "wait_agent",
  "interrupt_agent",
  "list_agents",
] as const

/** customType of the message a finished worker injects into the supervisor. */
export const SUBAGENT_RESULT_TYPE = "subagent_result"

const DEFAULT_WAIT_TIMEOUT_MS = 30_000
const MAX_WAIT_TIMEOUT_MS = 600_000

/**
 * Collaboration notes appended to every agent that can spawn workers, mirroring
 * Codex's shared multi-agent usage hint (`DEFAULT_MULTI_AGENT_V2_SHARED_USAGE_HINT_TEXT`
 * plus the wait and concurrency guidance).
 *
 * The Codex `functions.exec` note is intentionally omitted: there it warns that
 * collaboration tools are absent from the script namespace, while a Pi custom
 * tool defaults to `direct` exposure, so codemode can in fact reach them.
 */
export const SHARED_AGENT_NOTES = `
All agents share the same directory by default (unless spawned with workspace: "branch"). In detail:
- All agents with workspace: "inherit" have access to the same filesystem as you.
- All agents with workspace: "inherit" use the same current working directory.
- As a result, edits made by one agent are immediately visible to all other agents.
- Do not revert or rewrite another agent's changes without saying so.
- When multiple workers need to edit code in parallel without clobbering each other, spawn them with workspace: "branch" to give each one an isolated Git worktree and branch.

When calling wait_agent, prefer short waits with visible progress updates over one long silent wait: before blocking, tell the user what you are waiting for and why. wait_agent returns only a signal, never results; read the FINAL_ANSWER message that arrives afterward instead of expecting worker output in the tool result. Delegation is not the end of the task: the main agent owns user-facing communication and must not treat spawning workers as finishing the task. After a progress report, continue the current Agent Loop unless the task is complete or you need a user decision. Do not narrate every tool call; report only meaningful milestones, blockers or plan changes.

There are ${MAX_ACTIVE_CHILDREN} concurrency slots (max nesting depth ${MAX_AGENT_DEPTH}), so up to ${MAX_ACTIVE_CHILDREN} workers can be active at once.`

export const ROOT_ORCHESTRATION_INSTRUCTIONS = `
You are the supervisor for this task, at agent path /root, and remain responsible for the final answer and for keeping the user informed. You are not blocked while workers run: spawn_agent returns as soon as a worker starts, and that worker's result arrives later as a separate message in this conversation, formatted:

Message Type: FINAL_ANSWER
Task name: /root
Sender: <the worker's path>
Payload:
<result>

So never expect worker output inside the spawn_agent tool result, and do not re-read files the workers already reported on. Each worker's canonical path is <your path>/<task_name>, and you can address it by that path, by a path relative to you, or by its agent id. Delegate when a specialist or independent parallel work will improve the result; do not delegate trivial requests by habit. Spawning workers is not finishing the task: briefly tell the user what you delegated, then continue useful non-overlapping work or wait with a visible status update — never end your turn silently. After any progress report, continue the current Agent Loop until the work is complete or you need a user decision. Request independent work by emitting several spawn_agent calls; they start concurrently. Use wait_agent with short waits and progress updates rather than one long silent wait; it returns only a signal ("Wait completed."), never content, so read the result messages from the conversation instead of from the tool result. Do not poll it by reflex: wait only when your next step is blocked on a worker, and avoid narrating every tool call. Use send_message to redirect a running worker without starting a turn, followup_task to give an existing worker more work and wake it if idle, interrupt_agent to stop one, and list_agents to inspect the tree (optionally filtered by path prefix). Workers inherit this conversation by default, so write the task itself rather than restating background you already covered.
${SHARED_AGENT_NOTES}`

export const CHILD_ORCHESTRATION_INSTRUCTIONS = `
You are a specialist delegated by a parent supervisor. Complete only the assigned task, use the available repository tools, and return a concise result with evidence and changed files: your final answer is delivered back to the supervisor automatically, so make it self-contained. You can spawn your own workers with spawn_agent the same way, and their results will arrive as separate FINAL_ANSWER messages. Delegate further only when the assigned task has a genuinely independent workstream that cannot be handled directly.
${SHARED_AGENT_NOTES}`

const ThinkingSchema = { type: "string", enum: ["off", "minimal", "low", "medium", "high", "xhigh", "max"] } as const
const ContextSchema = {
  type: "string",
  enum: ["inherit", "isolated"],
  description: "inherit (default) forks the supervisor conversation so the worker sees the discussion; isolated starts empty and sees only message",
} as const
const TaskSchema = {
  type: "object",
  properties: {
    task_name: {
      type: "string",
      description:
        "Stable task name for the new agent: lowercase letters, digits and underscores only. The agent's canonical path becomes <your path>/<task_name>.",
    },
    message: { type: "string", description: "Complete task delegated to the new agent" },
    role: {
      type: "string",
      description:
        'Optional specialist role: built-in ("research" read-only explorer, "verifier" test/diff checker, "self" full clone), workspace `.agents/agents/*.md`, or a role registered via define_subagent.',
    },
    workspace: {
      type: "string",
      enum: ["inherit", "branch"],
      description:
        'Workspace isolation mode: "inherit" (default) shares the parent directory; "branch" creates an isolated Git worktree and branch so concurrent workers can edit safely.',
    },
    fork_from: {
      type: "string",
      description:
        "Optional existing worker id or canonical path to fork conversation context from instead of the parent session.",
    },
    cwd: { type: "string", description: "子 agent 工作目录，默认当前项目" },
    model: { type: "string", description: "可选模型，格式 provider/model" },
    thinking: ThinkingSchema,
    context: ContextSchema,
    readonly: { type: "boolean", description: "Force read-only tool guard (read/grep/find/ls/git_archaeology only)" },
    tools: { type: "array", items: { type: "string" }, description: "Optional explicit tool allowlist for this worker" },
    system_prompt: { type: "string", description: "Optional extra instructions appended to the worker's system prompt" },
    logo: {
      type: "string",
      maxLength: 64,
      description:
        'Optional avatar icon for this worker, written as an Iconify name. The GUI bundles Microsoft\'s Fluent UI System Color set, so a bare name works: "shield-checkmark-24", "code-block-24", "image-24", "bug-24" (20px grid; the -16/-20/-24/-32 suffix picks the size). Another collection works with its prefix, e.g. "flat-color-icons:search". Describe what the worker is, not how it is going. An unknown name falls back to a neutral glyph, so a wrong guess costs nothing but a duller row.',
    },
  },
  required: ["task_name", "message"],
  additionalProperties: false,
} as const
const DefineRoleSchema = {
  type: "object",
  properties: {
    name: { type: "string", description: "Unique lowercase role identifier (letters, digits, hyphens, underscores)" },
    description: { type: "string", description: "When and why to delegate to this specialist role" },
    system_prompt: { type: "string", description: "System prompt instructions for this specialist" },
    tools: { type: "array", items: { type: "string" }, description: "Explicit tool allowlist (omit to inherit default tools, or set readonly: true)" },
    readonly: { type: "boolean", description: "Restrict this role to read-only tools (read/grep/find/ls/git_archaeology)" },
    model: { type: "string", description: "Default model override (provider/model or model id)" },
    thinking: ThinkingSchema,
    workspace: { type: "string", enum: ["inherit", "branch"], description: "Default workspace mode" },
    context: ContextSchema,
    skills: { type: "array", items: { type: "string" }, description: "Extra skill directories to expose" },
    logo: { type: "string", maxLength: 64, description: "Default Iconify avatar for this role" },
  },
  required: ["name", "description", "system_prompt"],
  additionalProperties: false,
} as const
const TargetSchema = {
  type: "object",
  properties: {
    target: { type: "string", description: "Agent id or canonical path returned by spawn_agent" },
    message: { type: "string", description: "Message text to deliver" },
  },
  required: ["target", "message"],
  additionalProperties: false,
} as const

type SpawnInput = {
  task_name: string
  message: string
  role?: string
  workspace?: "inherit" | "branch"
  fork_from?: string
  cwd?: string
  model?: string
  thinking?: string
  context?: AgentContextMode
  readonly?: boolean
  tools?: string[]
  system_prompt?: string
  logo?: string
}

type DefineRoleInput = {
  name: string
  description: string
  system_prompt: string
  tools?: string[]
  readonly?: boolean
  model?: string
  thinking?: string
  workspace?: "inherit" | "branch"
  context?: AgentContextMode
  skills?: string[]
  logo?: string
}

function toolResult(text: string, snapshot: AgentSnapshot, agent?: AgentNode, output?: string): ToolResult {
  return {
    content: [{ type: "text", text: modelVisibleOutput(text) }],
    details: { ...snapshot, ...(agent ? { agent } : {}), ...(output !== undefined ? { output: modelVisibleOutput(output) } : {}) },
  }
}

function workerModel(requestedModel: string | undefined, ctx: RuntimeContext): WorkerModel | undefined {
  const requested = requestedModel?.trim()
  if (!requested) return ctx.model ? { provider: ctx.model.provider, id: ctx.model.id } : undefined
  return parseModelReference(requested) ?? (ctx.model ? { provider: ctx.model.provider, id: requested } : undefined)
}

function sessionExtraRoots(ctx: RuntimeContext): string[] {
  try {
    const entries = ctx.sessionManager?.getEntries?.()
    if (!Array.isArray(entries)) return []
    return storedRoots(entries as { type: string; customType?: string; data?: { roots?: string[] } }[], ctx.cwd)
  } catch {
    return []
  }
}

function taskOptions(input: SpawnInput, ctx: RuntimeContext, runtime: SubagentRuntime): TaskInput {
  const extras = sessionExtraRoots(ctx)
  const roleDef = input.role ? resolveRole(input.role, input.cwd || ctx.cwd, extras, new Map(runtime.listRoles(input.cwd || ctx.cwd, extras).filter((r) => r.source === "runtime").map((r) => [r.name, r]))) : undefined
  const modelSpec = input.model?.trim() || roleDef?.model
  return {
    name: input.task_name,
    task: input.message,
    cwd: input.cwd || ctx.cwd,
    model: workerModel(modelSpec, ctx),
    thinking: input.thinking || roleDef?.thinking || ctx.thinkingLevel,
    context: input.context ?? (input.fork_from ? "inherit" : roleDef?.context ?? "inherit"),
    ...(input.role ? { role: input.role } : {}),
    ...(input.workspace ? { workspace: input.workspace } : {}),
    ...(input.fork_from ? { forkFrom: input.fork_from } : {}),
    ...(input.readonly !== undefined ? { readonly: input.readonly } : {}),
    ...(input.tools?.length ? { tools: input.tools } : {}),
    ...(input.system_prompt ? { systemPrompt: input.system_prompt } : {}),
    ...(extras.length ? { extraRoots: extras } : {}),
    logo: input.logo,
  }
}

/**
 * Format a finished worker's result the way Codex does: an envelope naming the
 * recipient and the sender, so a result is never confused with user input.
 */
function resultMessage(recipient: string, node: AgentNode, output: string): string {
  return [
    "Message Type: FINAL_ANSWER",
    `Task name: ${recipient}`,
    `Sender: ${node.path}`,
    `Status: ${node.status}`,
    ...(node.error ? [`Error: ${node.error}`] : []),
    "Payload:",
    modelVisibleOutput(output || node.summary || "(no output)"),
  ].join("\n")
}

function runtimeFor(ctx: RuntimeContext, current: { runtime?: SubagentRuntime }, pi: ExtensionAPI): SubagentRuntime {
  if (current.runtime) return current.runtime
  const rootId = process.env.PI_GUI_AGENT_ID || ctx.sessionManager.getSessionId()
  // A worker is told its own path by the supervisor that spawned it, so a
  // nested tree keeps branching from the right place.
  const selfPath = process.env.PI_GUI_AGENT_PATH || ROOT_PATH
  current.runtime = new SubagentRuntime(
    rootId,
    (snapshot) => ctx.ui.setStatus("gui-agents", JSON.stringify(snapshot)),
    ctx.sessionManager.getSessionFile(),
    {
      selfPath,
      onStreamUpdate: (stream) => {
        try {
          ctx.ui.setStatus(AGENT_STREAM_STATUS, JSON.stringify(stream))
        } catch {
          // Ignore stale ui ctx.
        }
      },
      // The asynchronous half of the collaboration model. While the supervisor
      // is running this steers into its next request; when it is idle it starts
      // a turn, so a result is never stranded.
      deliver: (node, output) => {
        pi.sendMessage(
          {
            customType: SUBAGENT_RESULT_TYPE,
            content: [{ type: "text", text: resultMessage(selfPath, node, output) }],
            // The payload is context for the supervisor, not a turn of its own.
            // It is injected visibly so the worker's report stays readable inside
            // the supervisor's work fold, next to the activity rows that name it,
            // while the supervisor's own prose remains the answer the user reads.
            display: true,
            details: { agent: node, output: modelVisibleOutput(output) },
          },
          { triggerTurn: true },
        )
      },
    },
  )
  return current.runtime
}

function resolveTarget(runtime: SubagentRuntime, target: string): string {
  return runtime.resolveAgentId(target)
}

export interface SubagentController {
  hasRunning: () => boolean
  getRuntime: () => SubagentRuntime | undefined
  /** Attach an isolated runtime (e.g. `run_workflow`) so GUI live inspection, steer, and interrupt reach its workers too. */
  registerExternalRuntime: (runtime: SubagentRuntime) => () => void
}

export function registerSubagentTools(pi: ExtensionAPI): SubagentController {
  const state: { runtime?: SubagentRuntime } = {}
  const extraRuntimes = new Set<SubagentRuntime>()
  const allRuntimes = (): SubagentRuntime[] => [
    ...(state.runtime ? [state.runtime] : []),
    ...extraRuntimes,
  ]
  const findTargetRuntime = (target: string): { runtime: SubagentRuntime; id: string } | null => {
    for (const runtime of allRuntimes()) {
      if (runtime.getLiveStream(target)) return { runtime, id: target }
    }
    for (const runtime of allRuntimes()) {
      try {
        return { runtime, id: resolveTarget(runtime, target) }
      } catch {
        // Not owned by this runtime.
      }
    }
    return null
  }

  pi.registerTool({
    name: "spawn_agent",
    label: "Spawn agent",
    description:
      "Spawn a new agent to work on the specified task. Returns as soon as the agent has started; its final answer is delivered to you later as a separate message, not as this tool's result. Supports specialist roles (`research`, `verifier`, `self`, custom `.agents/agents/*.md`, or roles defined via `define_subagent`) and isolated Git worktrees (`workspace: \"branch\"`).",
    promptGuidelines: [
      "Use spawn_agent for one specialized task. It returns immediately; emit several calls when independent work should run in parallel.",
      "Prefer role: \"research\" for read-only codebase exploration, role: \"verifier\" for independent test/diff checks, and workspace: \"branch\" when parallel workers edit files.",
      "The worker inherits filtered conversation narrative (without tool outputs) unless you pass context: \"isolated\" or fork_from.",
      "Give each worker a `logo` that says what it is doing, and vary it: a column of identical glyphs cannot be read at a glance. The GUI bundles the `fluent-color` set, so a bare name like \"shield-checkmark-24\" is enough.",
      "Never assume a worker's answer is in the spawn_agent result; it arrives as a later FINAL_ANSWER message.",
    ],
    executionMode: "sequential",
    parameters: TaskSchema,
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      const input = params as SpawnInput
      const runtime = runtimeFor(ctx, state, pi)
      const result = await runtime.spawn(taskOptions(input, ctx, runtime), signal, onUpdate)
      const wtNote = result.agent.worktreeBranch
        ? ` [worktree: ${result.agent.worktreePath}, branch: ${result.agent.worktreeBranch}]`
        : ""
      return toolResult(
        `${result.agent.path} (agent_id: ${result.agent.id}${result.agent.role ? `, role: ${result.agent.role}` : ""})${wtNote} started. Its result will arrive as a separate FINAL_ANSWER message sent by ${result.agent.path}.`,
        result.snapshot,
        result.agent,
      )
    },
  })

  pi.registerTool({
    name: "define_subagent",
    label: "Define subagent role",
    description:
      "Define a reusable specialist subagent role for this session (custom instructions, tool allowlist, readonly guard, model, or worktree mode) that can then be invoked repeatedly via spawn_agent(role=...).",
    parameters: DefineRoleSchema,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const input = params as DefineRoleInput
      const runtime = runtimeFor(ctx, state, pi)
      const role = runtime.defineRole({
        name: input.name,
        description: input.description,
        systemPrompt: input.system_prompt,
        ...(input.tools?.length ? { tools: input.tools } : {}),
        ...(input.readonly !== undefined ? { readonly: input.readonly } : {}),
        ...(input.model ? { model: input.model } : {}),
        ...(input.thinking ? { thinking: input.thinking } : {}),
        ...(input.workspace ? { workspace: input.workspace } : {}),
        ...(input.context ? { context: input.context } : {}),
        ...(input.skills?.length ? { skills: input.skills } : {}),
        ...(input.logo ? { logo: input.logo } : {}),
      })
      return toolResult(`已注册子 agent 角色 "${role.name}"。之后可通过 spawn_agent(role: "${role.name}", ...) 调用。`, runtime.snapshot())
    },
  })

  pi.registerTool({
    name: "send_message",
    label: "Message agent",
    description: "Send a message to an existing agent. The message is delivered promptly. Does not trigger a new turn.",
    parameters: TargetSchema,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const input = params as { target: string; message: string }
      const runtime = runtimeFor(ctx, state, pi)
      const agent = await runtime.send(resolveTarget(runtime, input.target), input.message, "steer")
      // A settled worker has no turn to steer, so the message waits for the next
      // followup_task. Say that instead of reporting a delivery that will not
      // happen on its own.
      const delivered = agent.status === "running"
      return toolResult(
        delivered ? `${agent.path}: 消息已投递` : `${agent.path}: 该 agent 当前空闲，消息已排队，将在下一次 followup_task 时一并投递`,
        runtime.snapshot(),
        agent,
      )
    },
  })

  pi.registerTool({
    name: "followup_task",
    label: "Follow up agent",
    description:
      "Send a follow-up task to an existing non-root agent and trigger a turn if it is idle. The answer arrives later as a separate message.",
    parameters: TargetSchema,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const input = params as { target: string; message: string }
      const runtime = runtimeFor(ctx, state, pi)
      const agent = await runtime.send(resolveTarget(runtime, input.target), input.message, "followUp")
      return toolResult(`${agent.path}: 已追加任务`, runtime.snapshot(), agent)
    },
  })

  pi.registerTool({
    name: "wait_agent",
    label: "Wait agent",
    description:
      "Wait for a worker update, including completions and failures. Returns only a signal — never worker content, which is delivered as separate messages — so check the conversation for the result after this returns. Use short waits with visible progress updates rather than one long silent wait.",
    parameters: {
      type: "object",
      properties: {
        timeout_ms: {
          type: "number",
          description: `Timeout in milliseconds. Defaults to ${DEFAULT_WAIT_TIMEOUT_MS}, max ${MAX_WAIT_TIMEOUT_MS}.`,
        },
      },
      additionalProperties: false,
    } as const,
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const input = params as { timeout_ms?: number }
      const runtime = runtimeFor(ctx, state, pi)
      const requested = typeof input.timeout_ms === "number" && Number.isFinite(input.timeout_ms) ? input.timeout_ms : DEFAULT_WAIT_TIMEOUT_MS
      const timeout = Math.min(Math.max(requested, 0), MAX_WAIT_TIMEOUT_MS)
      const outcome = await runtime.waitForUpdate(timeout, signal)
      // The model-visible text is Codex's signal; who finished stays structured.
      return toolResult(outcome.message, runtime.snapshot(), outcome.updated.at(-1))
    },
  })

  pi.registerTool({
    name: "interrupt_agent",
    label: "Interrupt agent",
    description: "Interrupt an agent's current turn, if any. The agent's process is reclaimed; spawn a new one to continue the work.",
    parameters: {
      type: "object",
      properties: { target: { type: "string", description: "Agent id or canonical path returned by spawn_agent" } },
      required: ["target"],
      additionalProperties: false,
    } as const,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const input = params as { target: string }
      const runtime = runtimeFor(ctx, state, pi)
      const agent = await runtime.interrupt(resolveTarget(runtime, input.target))
      return toolResult(`${agent.path}: ${agent.status}`, runtime.snapshot(), agent)
    },
  })

  pi.registerTool({
    name: "list_agents",
    label: "List agents",
    description: "List live agents in the current supervisor tree. Optionally filter by canonical path prefix.",
    parameters: {
      type: "object",
      properties: {
        path_prefix: { type: "string", description: "Canonical path prefix filter without a trailing slash. Omit to list all live agents." },
      },
      additionalProperties: false,
    } as const,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const input = params as { path_prefix?: string }
      const runtime = runtimeFor(ctx, state, pi)
      const snapshot = runtime.snapshot()
      const prefix = input.path_prefix?.trim().replace(/\/+$/, "")
      const live = runtime.liveAgentNames()
      const filtered = prefix ? live.filter((entry) => entry.split(" ")[0].startsWith(prefix)) : live
      const body = filtered.length > 0 ? filtered.join("\n") : "(no live agents)"
      return toolResult(body, snapshot)
    },
  })

  // A new top-level user turn clears the pending result mailbox. Workers are
  // deliberately left running: the GUI sends its mode-sync prompts concurrently
  // with the user's own message, so reclaiming here could kill live work.
  pi.on("input", async (event) => {
    if (event.streamingBehavior) return
    if (event.source !== "interactive" && event.source !== "rpc") return
    state.runtime?.beginUserTurn()
  })

  // GUI live inspection & direct user takeover commands (main session only).
  if (typeof pi.registerCommand === "function" && process.env.PI_GUI_SUBAGENT !== "1") {
    pi.registerCommand("gui-agent-inspect", {
      description: "GUI: watch or fetch live stream of a child agent",
      handler: async (args, ctx) => {
        const input = JSON.parse(args || "{}") as { target?: string | null }
        for (const rt of allRuntimes()) rt.watchStream(null)
        if (!input.target) {
          ctx.ui.setStatus(AGENT_STREAM_STATUS, "")
          return
        }
        const match = findTargetRuntime(input.target)
        if (!match) {
          ctx.ui.setStatus(AGENT_STREAM_STATUS, "")
          return
        }
        const stream = match.runtime.watchStream(match.id)
        ctx.ui.setStatus(AGENT_STREAM_STATUS, stream ? JSON.stringify(stream) : "")
      },
    })
    pi.registerCommand("gui-agent-message", {
      description: "GUI: send a direct user message to a running or idle child agent",
      handler: async (args, ctx) => {
        const input = JSON.parse(args || "{}") as { target?: string; message?: string; mode?: "steer" | "followUp" }
        if (!input.target || !input.message?.trim()) throw new Error("需要 target 和 message")
        const match = findTargetRuntime(input.target)
        const runtime = match?.runtime ?? runtimeFor(ctx, state, pi)
        const id = match?.id ?? resolveTarget(runtime, input.target)
        const node = runtime.snapshot().active.find((a) => a.id === id)
        const mode = input.mode ?? (node ? "steer" : "followUp")
        await runtime.send(id, input.message.trim(), mode)
        const stream = runtime.getLiveStream(id)
        if (stream) ctx.ui.setStatus(AGENT_STREAM_STATUS, JSON.stringify(stream))
      },
    })
    pi.registerCommand("gui-agent-interrupt", {
      description: "GUI: interrupt a running child agent",
      handler: async (args, ctx) => {
        const input = JSON.parse(args || "{}") as { target?: string }
        if (!input.target) return
        const match = findTargetRuntime(input.target)
        if (!match) return
        await match.runtime.interrupt(match.id)
        const stream = match.runtime.getLiveStream(match.id)
        if (stream) ctx.ui.setStatus(AGENT_STREAM_STATUS, JSON.stringify(stream))
      },
    })
    pi.registerCommand("gui-agent-roles", {
      description: "GUI: list available subagent roles",
      handler: async (_args, ctx) => {
        const runtime = runtimeFor(ctx, state, pi)
        const roles = runtime.listRoles(ctx.cwd, sessionExtraRoots(ctx))
        ctx.ui.setStatus(AGENT_ROLES_STATUS, JSON.stringify({ roles }))
      },
    })
  }

  pi.on("before_agent_start", async (event, ctx) => {
    if (!SUBAGENT_TOOL_NAMES.some((name) => pi.getActiveTools().includes(name))) {
      delete event.systemPromptOptions.sections.multi_agent_mode
      return
    }
    const instructions = process.env.PI_GUI_SUBAGENT === "1" ? CHILD_ORCHESTRATION_INSTRUCTIONS : ROOT_ORCHESTRATION_INSTRUCTIONS
    const extras = ctx ? sessionExtraRoots(ctx) : []
    const roles = state.runtime ? state.runtime.listRoles(ctx?.cwd, extras) : discoverRoles(ctx?.cwd, extras)
    const catalog = roles.length > 0 ? `\n\n${formatRoleCatalog(roles)}` : ""
    event.systemPromptOptions.sections.multi_agent_mode = `${instructions.trim()}${catalog}`
  })

  pi.on("session_shutdown", async () => {
    if (state.runtime) await state.runtime.dispose()
    state.runtime = undefined
  })

  return {
    hasRunning: () => allRuntimes().some((rt) => rt.snapshot().active.length > 0),
    getRuntime: () => state.runtime,
    registerExternalRuntime: (runtime: SubagentRuntime) => {
      extraRuntimes.add(runtime)
      return () => {
        extraRuntimes.delete(runtime)
      }
    },
  }
}
