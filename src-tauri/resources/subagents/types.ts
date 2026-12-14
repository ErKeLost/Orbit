/**
 * Shared wire types for the Pi sub-agent runtime and Orbit's activity panel.
 * Keep these types JSON-safe: the same snapshot crosses the extension/RPC
 * boundary and is consumed by the webview.
 */
export type AgentStatus = "queued" | "running" | "completed" | "failed" | "aborted"

export interface AgentNode {
  id: string
  parentId: string | null
  /** Canonical path, e.g. `/root/arch_pipeline`. Codex-style agent identity. */
  path: string
  name: string
  task: string
  status: AgentStatus
  summary: string
  startedAt: number
  /**
   * The top-level user turn this worker was spawned in. The published snapshot
   * keeps only this turn's settled workers, so a new message never shows the
   * previous turn's sub-agents. Internal to the runtime; not part of the wire
   * contract the GUI reads.
   */
  turn?: number
  endedAt?: number
  model?: string
  /** 角色名称（内置 research / verifier / self，或自定义角色名）。 */
  role?: string
  /** 隔离模式（inherit 共享工作区 / branch 独立 Git worktree）。 */
  workspaceMode?: "inherit" | "branch"
  /** 当 workspaceMode === "branch" 时的独立工作树路径与分支名。 */
  worktreePath?: string
  worktreeBranch?: string
  /** 头像图标（Iconify 名字），模型在 spawn 时给的；不存在就回落中性图标。 */
  logo?: string
  pid?: number
  sessionId?: string
  sessionPath?: string
  childrenIds: string[]
  children?: AgentNode[]
  error?: string
}

export interface AgentLiveEntry {
  kind: "thinking" | "text" | "tool_start" | "tool_end" | "user" | "status" | "error"
  timestamp: number
  text: string
  toolName?: string
  isError?: boolean
}

export interface AgentLiveStream {
  agentId: string
  path: string
  name: string
  status: AgentStatus
  role?: string
  model?: string
  worktreePath?: string
  worktreeBranch?: string
  entries: AgentLiveEntry[]
  streamingText?: string
  streamingThinking?: string
  updatedAt: number
}

export interface AgentSnapshot {
  version: 1
  rootId: string
  active: AgentNode[]
  recent: AgentNode[]
  updatedAt: number
}

export interface AgentResult {
  agent: AgentNode
  output: string
  snapshot: AgentSnapshot
  usage?: Record<string, unknown>
}
