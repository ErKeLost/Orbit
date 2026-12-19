/**
 * Messages shared by the desktop host and the mobile client.
 *
 * Keep this protocol deliberately small: Pi's native RPC payload is carried
 * as an opaque JSON value so new Pi events do not require a mobile release.
 */
export const REMOTE_PROTOCOL = "orbit.remote.v1" as const

export type RemoteJson = string | number | boolean | null | RemoteJson[] | { [key: string]: RemoteJson }
export type RemoteTheme = "light" | "dark"

export type RemoteHostOperation =
  | { name: "session.list"; cwd: string }
  | { name: "project.files"; cwd: string }
  | { name: "session.turnDurations"; sessionPath: string }
  | { name: "session.delete"; sessionPath: string }
  | { name: "session.rename"; sessionPath: string; title: string }
  /**
   * A project change, which the desktop window applies to its own registry.
   *
   * The Host validates the path and asks the window; the phone then sees the
   * result in `projects` rather than in this reply, because the window owns the
   * list (names, extra roots, order).
   */
  | { name: "project.add"; path: string }
  | { name: "project.forget"; path: string }
  /**
   * Open a project that is already in the desktop's registry.
   *
   * The registry lists every project, but a phone can only attach to a project
   * that has a live Pi connection on the desktop. Tapping a listed-but-closed
   * project used to dead-end on "电脑端没有这个项目的活动连接"; this operation asks
   * the desktop window to make the connection, exactly as selecting it there
   * would. `project.add` implies an open, this one is the open without a write.
   */
  | { name: "project.open"; path: string }
  /**
   * Which live connection serves a project.
   *
   * The desktop owns path identity, and it is the only side that can resolve
   * one: a project may be registered as `/tmp/demo` while the Pi worker it
   * started reports the canonical `/private/tmp/demo`. The phone asking here
   * means it never has to reproduce the desktop's path rules, and a project the
   * desktop already has open is attachable instead of a dead end.
   */
  | { name: "connection.resolve"; path: string }

/** One project as the desktop publishes it to the phone. */
export type RemoteProject = { path: string; name: string; roots?: string[] }

/** Shape a phone asks the desktop preview for. The host clamps and may adapt. */
export type RemoteScreenSettings = {
  maxWidth?: number
  maxFps?: number
  quality?: number
  displayId?: number
  showCursor?: boolean
  /** `"app"` follows the frontmost application's window. */
  source?: "app" | "display"
  /**
   * `"h264"` or `"jpeg"`. The host answers with the codec it actually used in
   * `RemoteScreenStartResult.codec`, so a phone that cannot decode H.264 asks
   * for JPEG instead of discovering the problem frame by frame.
   */
  codec?: RemoteScreenCodec
}

export type RemoteScreenCodec = "h264" | "jpeg"

/** A capturable display, in both logical points and device pixels. */
export type RemoteDisplay = {
  id: number
  name: string
  logicalX: number
  logicalY: number
  logicalWidth: number
  logicalHeight: number
  pixelWidth: number
  pixelHeight: number
  scale: number
  primary: boolean
}

/** Input events. Coordinates are normalized to the captured display. */
export type RemoteScreenInput =
  | { kind: "pointer"; phase: "down" | "move" | "up"; x: number; y: number; button?: "left" | "right" | "middle"; clicks?: number }
  | { kind: "scroll"; x: number; y: number; dx: number; dy: number }
  | { kind: "key"; key: string }
  | { kind: "text"; value: string }

export type RemoteScreenStartResult = {
  display: RemoteDisplay
  displays: RemoteDisplay[]
  codec: RemoteScreenCodec
  width: number
  height: number
}

export type RemoteScreenStatus = {
  running: boolean
  permission: boolean
  subscribers: number
  codec: RemoteScreenCodec
  /** What the host actually followed; may differ from the request. */
  source: "app" | "display"
  width: number
  height: number
  fps: number
  effectiveFps: number
  quality: number
  displays: RemoteDisplay[]
  display?: RemoteDisplay
  captured: number
  published: number
  dropped: number
  unchanged: number
  encodeMsAvg: number
  encodeMsMax: number
  bitsPerSecond: number
  /** Excess viewer-reported queueing delay the host governor is acting on. */
  queueDelayMs: number
  failure?: string
}

export type RemoteRequest =
  | { type: "host.ping"; requestId?: string }
  | { type: "host.snapshot"; requestId?: string }
  | { type: "host.operation"; requestId?: string; operation: RemoteHostOperation }
  /**
   * Call one of the desktop's own commands.
   *
   * The phone runs the same application, so it asks the same questions; the
   * Host answers them with the same functions the desktop webview calls
   * (`src-tauri/src/remote_ops.rs`). What may be asked is a closed list the
   * Host advertises in `host.snapshot.commands`, so the phone only routes a
   * command to the Host when the Host said it would answer it.
   */
  | { type: "host.invoke"; requestId?: string; command: string; args?: RemoteJson }
  | { type: "connection.attach"; requestId?: string; connectionId: string }
  | { type: "pi.command"; requestId?: string; project: string; command: Record<string, RemoteJson> }
  | { type: "screen.start"; requestId?: string; settings?: RemoteScreenSettings }
  | { type: "screen.stop"; requestId?: string }
  | { type: "screen.stats"; requestId?: string }
  | { type: "screen.displays"; requestId?: string }
  | { type: "screen.input"; requestId?: string; event: RemoteScreenInput }
  /**
   * The viewer's own measurement of how long a frame queued.
   *
   * Sent without a request id, like input: the host answers nothing. It exists
   * because only the viewer can see a link filling up — a byte budget on the
   * host notices after the fact.
   */
  | { type: "screen.ack"; requestId?: string; seq?: number; queueDelayMs: number }

export type RemoteConnection = { id: string; cwd: string }

/** Trailing slashes are the same directory; `/` itself is a real path. */
export function sameRemotePath(left: string, right: string): boolean {
  if (left === right) return true
  const stripped = (value: string) => value.replace(/\/+$/, "")
  const a = stripped(left)
  return a.length > 0 && a === stripped(right)
}

/**
 * The connection that serves `project`, as far as a snapshot can tell.
 *
 * Exact ids win (one project can have several live sessions), then the exact
 * directory, then the same path written with a trailing slash. This is the
 * offline fallback for `connection.resolve`; the Host's answer is authoritative
 * because only it can canonicalize.
 */
export function findRemoteConnection(connections: readonly RemoteConnection[], project: string): RemoteConnection | undefined {
  return connections.find((item) => item.id === project)
    ?? connections.find((item) => item.cwd === project)
    ?? connections.find((item) => sameRemotePath(item.id, project))
    ?? connections.find((item) => sameRemotePath(item.cwd, project))
}
export type RemoteHostSnapshot = {
  protocol: typeof REMOTE_PROTOCOL
  serverTime: number
  theme?: RemoteTheme
  machineName?: string
  /**
   * The desktop user's home directory.
   *
   * The phone renders the same 「主目录」 scope as the desktop, and the only
   * thing that separates home from a project is this path: a Pi worker started
   * in the home directory is the home scope, not a project named after the
   * account. Older Hosts omit it and the phone keeps treating a differently
   * spelled home as a project.
   */
  home?: string
  connections: RemoteConnection[]
  /** The desktop's project registry, as last published by its window. */
  projects?: RemoteProject[]
  /** Worktree checkout cwd -> owning project map from desktop `session_worktrees`. */
  worktreeProjects?: Array<{ cwd: string; project: string }>
  /** Commands this Host will answer over `host.invoke`. */
  commands?: string[]
}

/**
 * One encoded preview frame. `data` is base64 of the codec payload; the
 * envelope is built once on the host and shared by every subscriber.
 *
 * For H.264 the payload is AVCC (length-prefixed NAL units) and `description`
 * — an `AVCDecoderConfigurationRecord` — is present only on the frames where it
 * changed, which for a static desktop means the first frame and nothing after.
 */
export type RemoteScreenFrame = {
  type: "screen.frame"
  seq: number
  capturedAt: number
  encodedAt: number
  width: number
  height: number
  displayId: number
  displayWidth: number
  displayHeight: number
  scale: number
  codec: RemoteScreenCodec
  keyframe: boolean
  /** The encoder restarted its reference chain; the decoder must reset. */
  resync?: boolean
  /** Base64 `AVCDecoderConfigurationRecord`, present only when it changed. */
  description?: string | null
  bytes: number
  data: string
}

export type RemoteEvent =
  | RemoteScreenFrame
  | { type: "host.hello"; protocol: typeof REMOTE_PROTOCOL; hostId: string; serverTime: number; theme?: RemoteTheme; machineName?: string }
  | { type: "host.theme"; theme: RemoteTheme; serverTime: number }
  | { type: "host.projects"; projects: RemoteProject[]; serverTime: number }
  | { type: "host.pong"; requestId?: string; serverTime: number }
  | { type: "pi.event"; project: string; payload: RemoteJson }
  | { type: "pi.events"; project: string; payloads: RemoteJson[] }
  /**
   * One slice of a Pi event too large for a single frame.
   *
   * The host cuts those in half rather than dropping them: a `response` can be
   * several megabytes (`get_messages` on a few hundred messages), and dropping it
   * is a timeout on the phone with nothing wrong on the desktop. Slices carry the
   * JSON text itself, so the client concatenates and parses the original payload.
   */
  | { type: "pi.event.chunk"; project: string; id: number; index: number; total: number; data: string }
  | { type: "connection.closed"; project: string }
  | { type: "connection.invalidated"; project: string; command: string }
  /**
   * Terminal output, as the machine that owns the PTY produces it.
   *
   * `pty-data` is a Tauri event on that machine, so a phone never receives it:
   * the phone has its own window and its own event bus. The Host republishes the
   * same coalesced chunk here and the phone re-emits it locally, which is what
   * lets the terminal dock be one component on both surfaces. `id` is the PTY id
   * the phone itself chose when it called `pty_spawn`.
   *
   * Not project-scoped, unlike `pi.events`: a terminal belongs to whoever opened
   * it, and `pty_spawn` is already how the desktop decides the same thing.
   */
  | { type: "pty.event"; id: string; data: string }
  /** The child behind a PTY finished. `code` is absent when it was signalled. */
  | { type: "pty.exit"; id: string; code: number | null }
  /** One Prism event, republished because the phone cannot hold the socket. */
  | { type: "voice.event"; event: RemoteJson }
  | { type: "remote.result"; requestId?: string; ok: boolean; result?: RemoteJson; error?: string }
  | { type: "remote.error"; requestId?: string; error: string }

type RemoteMessage = RemoteRequest | RemoteEvent

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function stringValue(value: unknown): value is string {
  return typeof value === "string" && value.length > 0
}

function isRemoteTheme(value: unknown): value is RemoteTheme {
  return value === "light" || value === "dark"
}

function isRemoteProject(value: unknown): value is RemoteProject {
  return record(value) && stringValue(value.path) && stringValue(value.name)
    && (value.roots === undefined || (Array.isArray(value.roots) && value.roots.every(stringValue)))
}

export function isRemoteHostSnapshot(value: unknown): value is RemoteHostSnapshot {
  if (!record(value) || value.protocol !== REMOTE_PROTOCOL || typeof value.serverTime !== "number" || (value.theme !== undefined && !isRemoteTheme(value.theme)) || (value.machineName !== undefined && !stringValue(value.machineName)) || (value.home !== undefined && !stringValue(value.home)) || !Array.isArray(value.connections)) return false
  if (value.projects !== undefined && (!Array.isArray(value.projects) || !value.projects.every(isRemoteProject))) return false
  if (value.commands !== undefined && (!Array.isArray(value.commands) || !value.commands.every(stringValue))) return false
  return value.connections.every(connection => record(connection) && stringValue(connection.id) && stringValue(connection.cwd))
}

function isRemoteHostOperation(value: unknown): value is RemoteHostOperation {
  if (!record(value) || typeof value.name !== "string") return false
  if (value.name === "session.list" || value.name === "project.files") return stringValue(value.cwd)
  if (value.name === "session.turnDurations" || value.name === "session.delete") return stringValue(value.sessionPath)
  if (value.name === "session.rename") return stringValue(value.sessionPath) && stringValue(value.title)
  if (value.name === "project.add" || value.name === "project.forget" || value.name === "project.open" || value.name === "connection.resolve") return stringValue(value.path)
  return false
}

function isRemoteScreenInput(value: unknown): value is RemoteScreenInput {
  if (!record(value) || typeof value.kind !== "string") return false
  if (value.kind === "text") return typeof value.value === "string"
  if (value.kind === "key") return stringValue(value.key)
  if (value.kind === "scroll") return finite(value.x) && finite(value.y) && finite(value.dx) && finite(value.dy)
  if (value.kind === "pointer") {
    return (value.phase === "down" || value.phase === "move" || value.phase === "up") && finite(value.x) && finite(value.y)
  }
  return false
}

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value)
}

function isRemoteScreenFrame(value: Record<string, unknown>): value is RemoteScreenFrame & Record<string, unknown> {
  return typeof value.seq === "number"
    && typeof value.width === "number"
    && typeof value.height === "number"
    && typeof value.keyframe === "boolean"
    && stringValue(value.data)
    && (value.codec === "jpeg" || value.codec === "h264")
    && (value.description === undefined || value.description === null || typeof value.description === "string")
}

/** Runtime guard used at the WebSocket boundary. */
export function isRemoteRequest(value: unknown): value is RemoteRequest {
  if (!record(value) || typeof value.type !== "string") return false
  if (value.type === "host.ping" || value.type === "host.snapshot") return value.requestId === undefined || typeof value.requestId === "string"
  if (value.type === "host.operation") return (value.requestId === undefined || typeof value.requestId === "string") && isRemoteHostOperation(value.operation)
  if (value.type === "host.invoke") {
    return (value.requestId === undefined || typeof value.requestId === "string")
      && stringValue(value.command)
      && (value.args === undefined || record(value.args))
  }
  if (value.type === "connection.attach") return (value.requestId === undefined || typeof value.requestId === "string") && stringValue(value.connectionId)
  if (value.type === "screen.start") return value.requestId === undefined || typeof value.requestId === "string"
  if (value.type === "screen.stop" || value.type === "screen.stats" || value.type === "screen.displays") return value.requestId === undefined || typeof value.requestId === "string"
  if (value.type === "screen.input") return (value.requestId === undefined || typeof value.requestId === "string") && isRemoteScreenInput(value.event)
  if (value.type === "screen.ack") {
    return (value.requestId === undefined || typeof value.requestId === "string")
      && typeof value.queueDelayMs === "number"
      && Number.isFinite(value.queueDelayMs)
  }
  return value.type === "pi.command"
    && (value.requestId === undefined || typeof value.requestId === "string")
    && stringValue(value.project)
    && record(value.command)
}

export function isRemoteEvent(value: unknown): value is RemoteEvent {
  if (!record(value) || typeof value.type !== "string") return false
  const requestId = value.requestId === undefined || typeof value.requestId === "string"
  switch (value.type) {
    case "screen.frame":
      return isRemoteScreenFrame(value)
    case "host.hello":
      return value.protocol === REMOTE_PROTOCOL && stringValue(value.hostId) && typeof value.serverTime === "number" && (value.theme === undefined || isRemoteTheme(value.theme)) && (value.machineName === undefined || stringValue(value.machineName))
    case "host.theme":
      return isRemoteTheme(value.theme) && typeof value.serverTime === "number"
    case "host.projects":
      return Array.isArray(value.projects) && value.projects.every(isRemoteProject) && typeof value.serverTime === "number"
    case "host.pong":
      return requestId && typeof value.serverTime === "number"
    case "pi.event":
      return stringValue(value.project) && value.payload !== undefined
    case "pi.events":
      return stringValue(value.project) && Array.isArray(value.payloads)
    case "pi.event.chunk":
      return stringValue(value.project)
        && typeof value.id === "number"
        && Number.isFinite(value.id)
        && typeof value.index === "number"
        && typeof value.total === "number"
        && value.index >= 0
        && value.total > 0
        && value.index < value.total
        && typeof value.data === "string"
    case "connection.closed":
      return stringValue(value.project)
    case "connection.invalidated":
      return stringValue(value.project) && stringValue(value.command)
    case "pty.event":
      return stringValue(value.id) && typeof value.data === "string"
    case "pty.exit":
      return stringValue(value.id) && (value.code === null || typeof value.code === "number")
    case "voice.event":
      return record(value.event)
    case "remote.result":
      return requestId && typeof value.ok === "boolean" && (value.error === undefined || typeof value.error === "string")
    case "remote.error":
      return requestId && stringValue(value.error)
    default:
      return false
  }
}

export function encodeRemoteMessage(message: RemoteMessage): string {
  return JSON.stringify(message)
}

export function decodeRemoteMessage(raw: string): RemoteMessage | null {
  try {
    const value: unknown = JSON.parse(raw)
    if (isRemoteRequest(value) || isRemoteEvent(value)) return value
  } catch {
    // A malformed frame is handled by the caller as a protocol error.
  }
  return null
}

export type DirectRemoteEndpoint = {
  mode: "direct"
  host: string
  port: number
  token: string
  secure?: boolean
  hostId?: string
  /** Application-layer key. Present on new pairings; absent for legacy LAN pairings. */
  encryptionKey?: string
}

type RelayRemoteEndpoint = {
  mode: "relay"
  relayUrl: string
  hostId: string
  token: string
  encryptionKey: string
}

export type RemoteEndpoint = DirectRemoteEndpoint | RelayRemoteEndpoint

export function remoteWebSocketUrl(endpoint: RemoteEndpoint): string {
  if (endpoint.mode === "relay") {
    const url = new URL(endpoint.relayUrl)
    url.pathname = `${url.pathname.replace(/\/$/, "")}/relay/client/${encodeURIComponent(endpoint.hostId)}`
    url.search = ""
    return url.toString()
  }
  const scheme = endpoint.secure ? "wss" : "ws"
  const host = endpoint.host.includes(":") && !endpoint.host.startsWith("[") ? `[${endpoint.host}]` : endpoint.host
  return `${scheme}://${host}:${endpoint.port}/ws`
}

export function parsePairingUri(value: string): RemoteEndpoint {
  return parsePairingEndpoints(value)[0]!
}

export function parsePairingEndpoints(value: string): RemoteEndpoint[] {
  // Some Android WebViews put the authority of a custom scheme in pathname.
  // Validate Orbit's fixed prefix directly, then use the platform query parser.
  const address = value.trim()
  const prefix = /^orbit:\/\/pair\/?\?/i.exec(address)
  if (!prefix) throw new Error("无效的 Orbit 配对地址")
  const search = new URLSearchParams(address.slice(prefix[0].length).split("#", 1)[0])
  const host = search.get("host")?.trim().replace(/^\[|\]$/g, "") ?? ""
  const relay = search.get("relay")?.trim() ?? ""
  const hostId = search.get("hostId")?.trim() ?? ""
  const encryptionKey = search.get("key")?.trim() ?? ""
  const port = Number(search.get("port"))
  const token = search.get("token") ?? ""
  const protocol = search.get("protocol")
  if (protocol !== REMOTE_PROTOCOL) throw new Error("Orbit Host 协议版本不兼容")
  if (!/^[A-Za-z0-9_-]{16,256}$/.test(token)) throw new Error("Orbit 配对令牌无效")
  const endpoints: RemoteEndpoint[] = []
  if (host && Number.isInteger(port) && port >= 1 && port <= 65_535) {
    try {
      new URL(`ws://${host.includes(":") ? `[${host}]` : host}:${port}`)
      if (!/^[A-Za-z0-9_-]{43}$/.test(encryptionKey)) throw new Error("Orbit LAN 加密密钥无效")
      endpoints.push({ mode: "direct", host, port, token, ...(hostId ? { hostId } : {}), encryptionKey })
    } catch (error) {
      if (error instanceof Error && error.message.includes("加密密钥")) throw error
    }
  }
  if (relay) {
    let relayUrl: URL
    try {
      relayUrl = new URL(relay)
    } catch {
      throw new Error("Orbit Relay 地址无效")
    }
    if (relayUrl.protocol !== "wss:" && !(relayUrl.protocol === "ws:" && ["localhost", "127.0.0.1", "::1"].includes(relayUrl.hostname))) throw new Error("Orbit Relay 必须使用 wss://")
    if (!/^[A-Za-z0-9-]{8,80}$/.test(hostId)) throw new Error("Orbit Relay Host ID 无效")
    if (!/^[A-Za-z0-9_-]{43}$/.test(encryptionKey)) throw new Error("Orbit Relay 加密密钥无效")
    endpoints.push({ mode: "relay", relayUrl: relayUrl.toString(), hostId, token, encryptionKey })
  }
  if (endpoints.length === 0) throw new Error("Orbit Host 没有可用连接地址")
  return endpoints
}
