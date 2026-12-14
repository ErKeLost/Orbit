import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent"
import { SubagentRuntime, type TaskInput } from "./subagents/runtime.ts"
import { AGENT_STREAM_STATUS } from "./subagents/tools.ts"
import { parseModelReference } from "./subagents/model-ref.ts"
import { storedRoots } from "./workspace.ts"

export const WORKFLOW_STATUS_KEY = "gui-workflow"

export interface WorkflowTaskSpec {
  name: string
  prompt: string
  role?: string
  model?: string
  workspace?: "inherit" | "branch"
  json_schema_hint?: string
}

export interface WorkflowPhaseSpec {
  name: string
  mode?: "parallel" | "sequential"
  tasks: WorkflowTaskSpec[]
}

export interface WorkflowTaskState {
  name: string
  role?: string
  model?: string
  status: "pending" | "running" | "completed" | "failed"
  agentId?: string
  sessionPath?: string
  cwd?: string
  startedAt?: number
  endedAt?: number
  summary?: string
  output?: string
  error?: string
  worktreeBranch?: string
}

export interface WorkflowPhaseState {
  name: string
  mode: "parallel" | "sequential"
  status: "pending" | "running" | "completed" | "failed"
  tasks: WorkflowTaskState[]
}

export interface WorkflowSnapshot {
  id: string
  title: string
  status: "running" | "completed" | "failed"
  startedAt: number
  endedAt?: number
  phases: WorkflowPhaseState[]
}

function sanitizeAgentName(raw: string, fallbackIndex: number): string {
  const cleaned = raw.toLowerCase().replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 32)
  if (!cleaned || cleaned === "root") return `step_${fallbackIndex + 1}`
  return cleaned
}

function interpolateOutputs(template: string, results: Record<string, string>): string {
  return template.replace(/\{\{([a-zA-Z0-9_.-]+)\}\}/g, (_match, key: string) => {
    return key in results ? results[key] : `{{${key}}}`
  })
}

export function extractJsonResult(text: string): unknown | null {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i)
  const candidate = fenced ? fenced[1].trim() : text.trim()
  const match = candidate.match(/(\{[\s\S]*\}|\[[\s\S]*\])/)
  if (!match) return null
  try {
    return JSON.parse(match[1])
  } catch {
    return null
  }
}

function compactWorkflowSnapshot(snapshot: WorkflowSnapshot): WorkflowSnapshot {
  return {
    id: snapshot.id,
    title: snapshot.title,
    status: snapshot.status,
    startedAt: snapshot.startedAt,
    ...(snapshot.endedAt !== undefined ? { endedAt: snapshot.endedAt } : {}),
    phases: snapshot.phases.map((phase) => ({
      name: phase.name,
      mode: phase.mode,
      status: phase.status,
      tasks: phase.tasks.map((task) => ({
        name: task.name,
        ...(task.role ? { role: task.role } : {}),
        ...(task.model ? { model: task.model } : {}),
        status: task.status,
        ...(task.agentId ? { agentId: task.agentId } : {}),
        ...(task.sessionPath ? { sessionPath: task.sessionPath } : {}),
        ...(task.cwd ? { cwd: task.cwd } : {}),
        ...(task.startedAt !== undefined ? { startedAt: task.startedAt } : {}),
        ...(task.endedAt !== undefined ? { endedAt: task.endedAt } : {}),
        ...(task.summary ? { summary: task.summary } : {}),
        ...(task.error ? { error: task.error } : {}),
        ...(task.worktreeBranch ? { worktreeBranch: task.worktreeBranch } : {}),
      })),
    })),
  }
}

type WorkflowRunnerDeps =
  | (() => SubagentRuntime | undefined)
  | {
      getRuntime: () => SubagentRuntime | undefined
      registerExternalRuntime?: (runtime: SubagentRuntime) => () => void
    }

export function registerWorkflowRunner(
  pi: ExtensionAPI,
  deps: WorkflowRunnerDeps,
): void {
  const getRuntime = typeof deps === "function" ? deps : deps.getRuntime
  const registerExternalRuntime = typeof deps === "function" ? undefined : deps.registerExternalRuntime
  let latestWorkflow: WorkflowSnapshot | null = null

  const publish = (
    ctx: Pick<ExtensionContext, "ui">,
    snapshot: WorkflowSnapshot,
    onUpdate?: (partial: { content: Array<{ type: "text"; text: string }>; details: { workflow: WorkflowSnapshot } }) => void,
  ) => {
    const compact = compactWorkflowSnapshot(snapshot)
    latestWorkflow = compact
    try {
      ctx.ui.setStatus(WORKFLOW_STATUS_KEY, JSON.stringify(compact))
    } catch {
      // Ignore stale ctx.
    }
    if (onUpdate) {
      const total = compact.phases.reduce((sum, p) => sum + p.tasks.length, 0)
      const done = compact.phases.reduce(
        (sum, p) => sum + p.tasks.filter((t) => t.status === "completed" || t.status === "failed").length,
        0,
      )
      try {
        onUpdate({
          content: [{ type: "text", text: `${compact.title} (${done}/${total})` }],
          details: { workflow: compact },
        })
      } catch {
        // Ignore stale update callback.
      }
    }
  }

  pi.registerTool({
    name: "run_workflow",
    label: "运行多阶段编排工作流",
    description:
      "Execute a structured multi-phase workflow of isolated subagents (`parallel` fan-out or `sequential` pipeline) and return aggregated results. Earlier phase outputs can be interpolated into later prompts via `{{task_name}}`. Ideal for auditing many files/modules in parallel, staged build-then-verify pipelines, or batch reviews without polluting the main context.",
    promptGuidelines: [
      "Use run_workflow when a task fans out across many independent files/modules or runs staged phases (e.g. Discover -> Parallel Review -> Aggregate, or Implement -> Verify).",
      "Workflow agents start with isolated context; pass everything each task needs in `prompt`, and reference prior task outputs using `{{task_name}}`.",
    ],
    defaultActive: true,
    parameters: {
      type: "object",
      properties: {
        title: { type: "string", description: "Short workflow title shown on the progress card" },
        phases: {
          type: "array",
          minItems: 1,
          description: "Ordered phases executed sequentially; tasks inside each phase run in parallel or sequentially",
          items: {
            type: "object",
            properties: {
              name: { type: "string", description: "Phase name (e.g. Discover, Review, Verify)" },
              mode: { type: "string", enum: ["parallel", "sequential"], description: "Task execution mode inside this phase (default: parallel)" },
              tasks: {
                type: "array",
                minItems: 1,
                items: {
                  type: "object",
                  properties: {
                    name: { type: "string", description: "Unique task key (usable as {{name}} in later phases)" },
                    prompt: { type: "string", description: "Complete self-contained prompt for this isolated agent" },
                    role: { type: "string", description: 'Optional subagent role (e.g. "research", "verifier", "self")' },
                    model: { type: "string", description: "Optional model override (provider/model)" },
                    workspace: { type: "string", enum: ["inherit", "branch"], description: 'Use "branch" for isolated parallel file edits' },
                    json_schema_hint: { type: "string", description: "Optional JSON output schema hint; the runner will parse and return structured JSON" },
                  },
                  required: ["name", "prompt"],
                  additionalProperties: false,
                },
              },
            },
            required: ["name", "tasks"],
            additionalProperties: false,
          },
        },
      },
      required: ["title", "phases"],
      additionalProperties: false,
    },
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      const input = params as { title: string; phases: WorkflowPhaseSpec[] }
      const id = `wf-${Date.now().toString(36)}`
      const snapshot: WorkflowSnapshot = {
        id,
        title: input.title.trim() || "Workflow",
        status: "running",
        startedAt: Date.now(),
        phases: input.phases.map((phase) => ({
          name: phase.name,
          mode: phase.mode ?? "parallel",
          status: "pending",
          tasks: phase.tasks.map((task) => ({
            name: task.name,
            ...(task.role ? { role: task.role } : {}),
            status: "pending",
          })),
        })),
      }
      publish(ctx, snapshot, onUpdate)

      // Use a dedicated isolated SubagentRuntime so workflow steps don't inject noisy FINAL_ANSWER envelopes into the main chat,
      // while forwarding every live progress tick and live stream update to the GUI.
      const parentRuntime = getRuntime()
      const outputs: Record<string, string> = {}
      const structured: Record<string, unknown> = {}
      const delivered = new Map<
        string,
        { status: string; output: string; error?: string; worktreeBranch?: string; worktreePath?: string; sessionPath?: string }
      >()
      const resolvers = new Map<string, () => void>()
      const taskByRuntimeName = new Map<string, WorkflowTaskState>()
      let lastLivePublishAt = 0
      let livePublishTimer: ReturnType<typeof setTimeout> | undefined

      const scheduleLivePublish = (immediate = false) => {
        if (immediate) {
          if (livePublishTimer) {
            clearTimeout(livePublishTimer)
            livePublishTimer = undefined
          }
          lastLivePublishAt = Date.now()
          publish(ctx, snapshot, onUpdate)
          return
        }
        const elapsed = Date.now() - lastLivePublishAt
        if (elapsed >= 150) {
          lastLivePublishAt = Date.now()
          publish(ctx, snapshot, onUpdate)
          return
        }
        if (!livePublishTimer) {
          livePublishTimer = setTimeout(() => {
            livePublishTimer = undefined
            lastLivePublishAt = Date.now()
            publish(ctx, snapshot, onUpdate)
          }, 150 - elapsed)
        }
      }

      const wfRuntime = new SubagentRuntime(
        `${ctx.sessionManager.getSessionId()}-${id}`,
        (subSnapshot) => {
          let changed = false
          let important = false
          for (const node of [...subSnapshot.active, ...subSnapshot.recent]) {
            const taskState = taskByRuntimeName.get(node.name)
            if (!taskState) continue
            if (node.id && taskState.agentId !== node.id) {
              taskState.agentId = node.id
              changed = true
              important = true
            }
            if (node.sessionPath && taskState.sessionPath !== node.sessionPath) {
              taskState.sessionPath = node.sessionPath
              changed = true
              important = true
            }
            if (node.model && taskState.model !== node.model) {
              taskState.model = node.model
              changed = true
              important = true
            }
            if (node.worktreeBranch && taskState.worktreeBranch !== node.worktreeBranch) {
              taskState.worktreeBranch = node.worktreeBranch
              changed = true
              important = true
            }
            if (node.worktreePath && taskState.cwd !== node.worktreePath) {
              taskState.cwd = node.worktreePath
              changed = true
              important = true
            }
            if (taskState.status === "running" && node.summary && node.summary !== taskState.summary) {
              taskState.summary = node.summary
              changed = true
            }
          }
          if (changed) scheduleLivePublish(important)
        },
        ctx.sessionManager.getSessionFile(),
        {
          onStreamUpdate: (stream) => {
            try {
              ctx.ui.setStatus(AGENT_STREAM_STATUS, JSON.stringify(stream))
            } catch {
              // Ignore stale ui ctx.
            }
          },
          deliver: (node, output) => {
            delivered.set(node.id, {
              status: node.status,
              output,
              error: node.error,
              worktreeBranch: node.worktreeBranch,
              worktreePath: node.worktreePath,
              sessionPath: node.sessionPath,
            })
            resolvers.get(node.id)?.()
            resolvers.delete(node.id)
          },
        },
      )
      const detachExternal = registerExternalRuntime?.(wfRuntime)

      // Copy runtime-defined roles from parent runtime if any.
      if (parentRuntime) {
        for (const role of parentRuntime.listRoles(ctx.cwd)) {
          if (role.source === "runtime") {
            try {
              wfRuntime.defineRole(role)
            } catch {
              // Ignore duplicate.
            }
          }
        }
      }

      const extraRoots = storedRoots(ctx.sessionManager.getEntries(), ctx.cwd)
      let failedAny = false

      try {
        for (let pIdx = 0; pIdx < input.phases.length; pIdx++) {
          const phaseSpec = input.phases[pIdx]
          const phaseState = snapshot.phases[pIdx]
          phaseState.status = "running"
          publish(ctx, snapshot, onUpdate)

          const runOne = async (tIdx: number) => {
            const taskSpec = phaseSpec.tasks[tIdx]
            const taskState = phaseState.tasks[tIdx]
            taskState.status = "running"
            taskState.startedAt = Date.now()
            publish(ctx, snapshot, onUpdate)

            const renderedPrompt = interpolateOutputs(taskSpec.prompt, outputs)
            const fullPrompt = taskSpec.json_schema_hint
              ? `${renderedPrompt}\n\nReturn your final answer as valid JSON matching: ${taskSpec.json_schema_hint}`
              : renderedPrompt
            const parsedModel = taskSpec.model?.trim()
              ? parseModelReference(taskSpec.model.trim()) ?? (ctx.model ? { provider: ctx.model.provider, id: taskSpec.model.trim() } : undefined)
              : ctx.model
                ? { provider: ctx.model.provider, id: ctx.model.id }
                : undefined

            const runtimeName = `${sanitizeAgentName(taskSpec.name, tIdx)}_${pIdx}_${tIdx}`
            taskByRuntimeName.set(runtimeName, taskState)
            taskState.cwd = ctx.cwd
            if (parsedModel) taskState.model = `${parsedModel.provider}/${parsedModel.id}`

            const taskInput: TaskInput = {
              name: runtimeName,
              task: fullPrompt,
              cwd: ctx.cwd,
              context: "isolated",
              ...(parsedModel ? { model: parsedModel } : {}),
              ...(taskSpec.role ? { role: taskSpec.role } : {}),
              ...(taskSpec.workspace ? { workspace: taskSpec.workspace } : {}),
              ...(extraRoots.length ? { extraRoots } : {}),
            }

            try {
              const spawned = await wfRuntime.spawn(taskInput, signal)
              const agentId = spawned.agent.id
              taskState.agentId = agentId
              if (spawned.agent.sessionPath) taskState.sessionPath = spawned.agent.sessionPath
              if (spawned.agent.model) taskState.model = spawned.agent.model
              taskState.cwd = spawned.agent.worktreePath ?? ctx.cwd
              if (spawned.agent.worktreeBranch) taskState.worktreeBranch = spawned.agent.worktreeBranch
              scheduleLivePublish(true)

              if (!delivered.has(agentId)) {
                await new Promise<void>((resolveDone) => {
                  resolvers.set(agentId, resolveDone)
                  signal?.addEventListener("abort", () => resolveDone(), { once: true })
                })
              }
              const res = delivered.get(agentId)
              taskState.endedAt = Date.now()
              if (res?.sessionPath) taskState.sessionPath = res.sessionPath
              if (res?.worktreePath) taskState.cwd = res.worktreePath
              if (res?.worktreeBranch) taskState.worktreeBranch = res.worktreeBranch
              if (!res || res.status === "failed" || res.status === "aborted") {
                taskState.status = "failed"
                taskState.error = res?.error || "任务失败或被中止"
                failedAny = true
              } else {
                taskState.status = "completed"
                taskState.output = res.output
                taskState.summary = res.output.split("\n").find((line) => line.trim())?.trim().slice(0, 140)
                outputs[taskSpec.name] = res.output
                if (taskSpec.json_schema_hint) {
                  const json = extractJsonResult(res.output)
                  if (json !== null) structured[taskSpec.name] = json
                }
              }
            } catch (err) {
              taskState.endedAt = Date.now()
              taskState.status = "failed"
              taskState.error = err instanceof Error ? err.message : String(err)
              failedAny = true
            }
            publish(ctx, snapshot, onUpdate)
          }

          if (phaseState.mode === "sequential") {
            for (let tIdx = 0; tIdx < phaseSpec.tasks.length; tIdx++) {
              await runOne(tIdx)
            }
          } else {
            await Promise.all(phaseSpec.tasks.map((_, tIdx) => runOne(tIdx)))
          }

          phaseState.status = phaseState.tasks.some((t) => t.status === "failed") ? "failed" : "completed"
          publish(ctx, snapshot, onUpdate)
        }
      } finally {
        if (livePublishTimer) {
          clearTimeout(livePublishTimer)
          livePublishTimer = undefined
        }
        detachExternal?.()
        await wfRuntime.dispose()
      }

      snapshot.status = failedAny ? "failed" : "completed"
      snapshot.endedAt = Date.now()
      const compact = compactWorkflowSnapshot(snapshot)
      publish(ctx, snapshot, onUpdate)

      const reportLines: string[] = [`Workflow "${snapshot.title}" ${snapshot.status}:`]
      for (const phase of snapshot.phases) {
        reportLines.push(`\n## Phase: ${phase.name} (${phase.status})`)
        for (const task of phase.tasks) {
          const wt = task.worktreeBranch ? ` [branch: ${task.worktreeBranch}]` : ""
          if (task.status === "completed") {
            reportLines.push(`### ${task.name}${wt} ✓\n${task.output ?? ""}`)
          } else {
            reportLines.push(`### ${task.name}${wt} ✗\nError: ${task.error ?? "failed"}`)
          }
        }
      }

      return {
        content: [{ type: "text", text: reportLines.join("\n") }],
        details: { workflow: compact, outputs, structured },
      }
    },
  })

  pi.registerCommand("run-workflow", {
    description: "运行多阶段并行/流水线编排工作流（用法：/run-workflow <任务描述>）",
    handler: async (args, ctx) => {
      const task = args.trim()
      if (!task) {
        ctx.ui.notify("用法：/run-workflow <描述需要并行或分阶段编排的任务>", "info")
        return
      }
      pi.sendMessage(
        {
          customType: "orbit-workflow-request",
          content: [
            {
              type: "text",
              text: [
                `用户发起了 /run-workflow 多阶段编排任务：${task}`,
                "请先快速确定需要拆分的阶段（phases）与并行任务（tasks），然后直接调用 `run_workflow` 工具执行编排（调研/审查类任务请使用 role: \"research\"，测试核验请使用 role: \"verifier\"，并行写文件请使用 workspace: \"branch\"），最后汇总清晰结论给用户。",
              ].join("\n"),
            },
          ],
          display: true,
        },
        { triggerTurn: true },
      )
    },
  })

  pi.registerCommand("gui-workflow-dismiss", {
    description: "GUI: clear finished workflow card status",
    handler: async (_args, ctx) => {
      latestWorkflow = null
      ctx.ui.setStatus(WORKFLOW_STATUS_KEY, "")
    },
  })

  void latestWorkflow
}
