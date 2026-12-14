import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import type { ExtensionAPI, ExtensionContext, ModelRouteRequest } from "@earendil-works/pi-coding-agent"

export interface OrchestratorModelRef {
  provider: string
  id: string
  thinkingLevel?: string
}

export interface OrchestratorConfig {
  planner?: OrchestratorModelRef
  executor?: OrchestratorModelRef
  escalateAfterToolErrors?: number
}

export interface OrchestratorState {
  phase: "plan" | "execute"
  consecutiveErrors: number
}

const AGENT_DIR = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi/agent")
const CONFIG_PATH = join(AGENT_DIR, "orchestrator.json")

export function readOrchestratorConfig(configPath = CONFIG_PATH): OrchestratorConfig {
  if (!existsSync(configPath)) return {}
  try {
    const parsed = JSON.parse(readFileSync(configPath, "utf8")) as unknown
    return parsed && typeof parsed === "object" ? (parsed as OrchestratorConfig) : {}
  } catch {
    return {}
  }
}

export function writeOrchestratorConfig(config: OrchestratorConfig, configPath = CONFIG_PATH): void {
  mkdirSync(join(configPath, ".."), { recursive: true })
  writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8")
}

const FAST_MODEL_HINTS = /(flash|haiku|mini|lite|nano|small|fast|hydrogen|turbo|4o-mini)/i
const STRONG_MODEL_HINTS = /(opus|pro|sonnet|gpt-5|gpt-6|o3|o4|reasoner|r1|neon|ultra|max)/i

export function pickDefaultPair<T extends { provider: string; id: string; api?: string }>(
  available: readonly T[],
): { planner: T; executor: T } | null {
  const physical = available.filter((m) => m.api !== "pi-virtual")
  if (physical.length === 0) return null
  const planner =
    physical.find((m) => STRONG_MODEL_HINTS.test(m.id) && !FAST_MODEL_HINTS.test(m.id)) ??
    physical[0]
  const executor =
    physical.find((m) => m.provider === planner.provider && FAST_MODEL_HINTS.test(m.id) && m.id !== planner.id) ??
    physical.find((m) => FAST_MODEL_HINTS.test(m.id) && m.id !== planner.id) ??
    planner
  return { planner, executor }
}

/** Count trailing toolResult errors in the conversation to detect stuck executor loops. */
export function countTrailingToolErrors(messages: readonly unknown[]): number {
  let errors = 0
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i] as { role?: unknown; isError?: unknown } | undefined
    if (!msg || typeof msg !== "object") continue
    if (msg.role === "user") break
    if (msg.role === "toolResult") {
      if (msg.isError === true) errors += 1
      else break
    }
  }
  return errors
}

function hasAssistantToolCall(messages: readonly unknown[]): boolean {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i] as { role?: unknown; content?: unknown } | undefined
    if (!msg) continue
    if (msg.role === "user") break
    if (msg.role === "assistant" && Array.isArray(msg.content)) {
      if (msg.content.some((block) => block && typeof block === "object" && (block as { type?: unknown }).type === "toolCall")) {
        return true
      }
    }
  }
  return false
}

export function decideOrchestratorPhase(
  reason: string,
  prevState: OrchestratorState | undefined,
  messages: readonly unknown[],
  escalateThreshold = 2,
): OrchestratorState {
  const trailingErrors = countTrailingToolErrors(messages)
  if (reason === "user") {
    return { phase: "plan", consecutiveErrors: 0 }
  }
  if (reason === "retry" || trailingErrors >= escalateThreshold) {
    return { phase: "plan", consecutiveErrors: trailingErrors }
  }
  if (reason === "continuation") {
    if (prevState?.phase === "execute") {
      return { phase: "execute", consecutiveErrors: trailingErrors }
    }
    // Hand off from planner to fast executor once the planner has emitted concrete tool steps.
    if (hasAssistantToolCall(messages)) {
      return { phase: "execute", consecutiveErrors: trailingErrors }
    }
  }
  return prevState ?? { phase: "plan", consecutiveErrors: trailingErrors }
}

function parseRef(raw: string): OrchestratorModelRef | null {
  const slash = raw.indexOf("/")
  if (slash <= 0 || slash === raw.length - 1) return null
  return { provider: raw.slice(0, slash).trim(), id: raw.slice(slash + 1).trim() }
}

export function registerOrchestratorRouter(pi: ExtensionAPI): void {
  pi.registerVirtualModel<OrchestratorState>({
    provider: "orbit",
    id: "orchestrator",
    name: "Orchestrator (规划 + 快执行)",
    thinkingLevels: ["low", "medium", "high"],
    route(request: ModelRouteRequest, ctx: ExtensionContext) {
      const cfg = readOrchestratorConfig()
      const available = ctx.modelRegistry.getAvailable()
      const defaults = pickDefaultPair(available)

      const planner =
        (cfg.planner ? ctx.modelRegistry.find(cfg.planner.provider, cfg.planner.id) : undefined) ??
        defaults?.planner
      const executor =
        (cfg.executor ? ctx.modelRegistry.find(cfg.executor.provider, cfg.executor.id) : undefined) ??
        defaults?.executor ??
        planner

      if (!planner || !executor) {
        throw new Error("Orchestrator 未找到可用物理模型，请先配置至少一个带凭据的模型提供商。")
      }

      const prevState = request.state as OrchestratorState | undefined
      const threshold = cfg.escalateAfterToolErrors ?? 2
      const nextState = decideOrchestratorPhase(
        String(request.reason),
        prevState,
        request.messages ?? [],
        threshold,
      )

      const chosen = nextState.phase === "execute" ? executor : planner
      const thinkingLevel =
        nextState.phase === "execute"
          ? (cfg.executor?.thinkingLevel ?? "low")
          : (cfg.planner?.thinkingLevel ?? (String(request.thinkingLevel) || "high"))

      const stateChanged =
        !prevState ||
        prevState.phase !== nextState.phase ||
        prevState.consecutiveErrors !== nextState.consecutiveErrors

      return {
        model: chosen,
        thinkingLevel: thinkingLevel as never,
        ...(stateChanged ? { state: nextState } : {}),
      }
    },
  })

  pi.registerCommand("orchestrator", {
    description: "配置或查看 Orchestrator 双模型路由（用法：/orchestrator 或 /orchestrator planner=p/m executor=p/m）",
    handler: async (args, ctx) => {
      const text = args.trim()
      const current = readOrchestratorConfig()
      if (!text) {
        const available = ctx.modelRegistry.getAvailable()
        const def = pickDefaultPair(available)
        const p = current.planner ? `${current.planner.provider}/${current.planner.id}` : def ? `${def.planner.provider}/${def.planner.id} (自动)` : "无"
        const e = current.executor ? `${current.executor.provider}/${current.executor.id}` : def ? `${def.executor.provider}/${def.executor.id} (自动)` : "无"
        ctx.ui.notify(`Orchestrator 路由：Planner = ${p}，Executor = ${e}。可在模型选择器切换为 orbit/orchestrator。`, "info")
        return
      }
      if (/^reset$/i.test(text)) {
        writeOrchestratorConfig({})
        ctx.ui.notify("已重置 Orchestrator 为自动模型配对", "info")
        return
      }
      const next: OrchestratorConfig = { ...current }
      for (const token of text.split(/\s+/)) {
        const [k, v] = token.split("=", 2)
        if (!v) continue
        const ref = parseRef(v)
        if (!ref) {
          ctx.ui.notify(`无效模型引用 "${v}"，请使用 provider/model 格式`, "warning")
          return
        }
        if (k === "planner") next.planner = ref
        else if (k === "executor") next.executor = ref
      }
      writeOrchestratorConfig(next)
      ctx.ui.notify(
        `已保存 Orchestrator 配置：Planner=${next.planner ? `${next.planner.provider}/${next.planner.id}` : "自动"}，Executor=${next.executor ? `${next.executor.provider}/${next.executor.id}` : "自动"}`,
        "info",
      )
    },
  })
}
