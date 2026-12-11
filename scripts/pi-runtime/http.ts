/**
 * Hardened HTTP/proxy transport for Orbit's bundled Pi runtime (`cli.js` and `provider-auth.js`).
 *
 * Why this exists:
 * 1. Pi forces `allowH2: false` on Undici (#4681), so long silent reasoning turns (such as
 *    Gemini 4 Carbon/Neon on `google-ai-ultra` `interactions:createPerUserQuota`) have no HTTP/2
 *    PING frames. Without aggressive TCP keep-alive probes, local proxy tunnels (Clash / NAT)
 *    drop silent connections after 60-120s.
 * 2. Undici's `ProxyAgent` defaults `connectTimeout` to 10s (killing high-latency TLS handshakes
 *    over overseas proxies) and reads TLS/socket options from `proxyTls` / `requestTls` rather
 *    than `connect`, while keeping idle HTTP/1.1 sockets pooled for up to 10 minutes (reusing
 *    half-closed tunnels after user reading or tool pauses).
 * 3. Desktop GUI launches often miss shell `HTTPS_PROXY` exports and only have OS system proxy
 *    configured (`Internet Settings` on Windows, `scutil --proxy` on macOS), and `provider-auth`
 *    previously bypassed `setupCli()` altogether.
 *
 * Pure transport configuration only: request URLs, headers, User-Agent, OAuth client identity,
 * DPoP proofs and payloads remain 100% untouched upstream Pi behavior.
 */
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import * as undici from "undici";
import {
  parseHttpIdleTimeoutMs,
} from "../../node_modules/@earendil-works/pi-coding-agent/dist/core/http-dispatcher.js";
import { SettingsManager } from "../../node_modules/@earendil-works/pi-coding-agent/dist/core/settings-manager.js";

/** Google recommends >= 15 minutes for Gemini 4 Carbon/Neon heavy reasoning turns. */
export const ORBIT_DEFAULT_HTTP_IDLE_TIMEOUT_MS = 15 * 60_000;
/** Allow 30s for proxy dial + end-to-end TLS handshake (Undici defaults to 10s). */
export const ORBIT_CONNECT_TIMEOUT_MS = 30_000;
/** Send OS TCP keep-alive probes every 15s during silent reasoning (matching Go/agy). */
export const ORBIT_TCP_KEEP_ALIVE_DELAY_MS = 15_000;
/** Discard idle HTTP/1.1 tunnels after 15s so stale half-closed proxy sockets are never reused. */
export const ORBIT_POOL_KEEP_ALIVE_TIMEOUT_MS = 10_000;
export const ORBIT_POOL_KEEP_ALIVE_MAX_TIMEOUT_MS = 15_000;
const DEFAULT_AUTO_SELECT_FAMILY_ATTEMPT_TIMEOUT_MS = 2_000;
const SYSTEM_PROXY_CACHE_TTL_MS = 5_000;
const LOOPBACK_NO_PROXY = "localhost,127.0.0.1,::1";

export interface SystemProxyConfig {
  httpProxy?: string;
  httpsProxy?: string;
  noProxy?: string;
}

function normalizeHttpProxyUrl(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  const candidate = trimmed.includes("://") ? trimmed : `http://${trimmed}`;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      // Pi's proxy resolver rejects SOCKS/PAC URLs; skip unsupported schemes safely.
      return undefined;
    }
    return candidate;
  } catch {
    return undefined;
  }
}

function normalizeNoProxyList(entries: string[]): string {
  const seen = new Set<string>(["localhost", "127.0.0.1", "::1"]);
  for (const raw of entries) {
    const item = raw.trim().toLowerCase();
    if (!item || item === "<local>") continue;
    // Skip prefix IP wildcards like `127.*` or `192.168.*` from Windows ProxyOverride:
    // Undici's NO_PROXY matches domain suffixes, not IP prefix globs.
    if (item.endsWith(".*")) continue;
    if (item.startsWith("*.")) {
      const suffix = item.slice(1);
      if (suffix.length > 1) seen.add(suffix);
      continue;
    }
    seen.add(item);
  }
  return [...seen].join(",");
}

/** Parse `reg.exe query "HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings"` output. */
export function parseWindowsSystemProxy(output: string): SystemProxyConfig | undefined {
  const enableMatch = /^\s*ProxyEnable\s+REG_DWORD\s+(0x[0-9a-f]+|\d+)\s*$/im.exec(output);
  if (!enableMatch || Number(enableMatch[1]) === 0) return undefined;

  const serverMatch = /^\s*ProxyServer\s+REG_SZ\s+(.+?)\s*$/im.exec(output);
  const rawServer = serverMatch?.[1]?.trim();
  if (!rawServer) return undefined;

  let httpProxy: string | undefined;
  let httpsProxy: string | undefined;

  if (rawServer.includes("=")) {
    for (const part of rawServer.split(/[;,]+/)) {
      const eq = part.indexOf("=");
      if (eq <= 0) continue;
      const scheme = part.slice(0, eq).trim().toLowerCase();
      const value = part.slice(eq + 1).trim();
      if (scheme === "http") httpProxy = normalizeHttpProxyUrl(value);
      else if (scheme === "https") httpsProxy = normalizeHttpProxyUrl(value);
    }
    httpProxy ??= httpsProxy;
    httpsProxy ??= httpProxy;
  } else {
    const normalized = normalizeHttpProxyUrl(rawServer);
    httpProxy = normalized;
    httpsProxy = normalized;
  }

  if (!httpProxy && !httpsProxy) return undefined;

  const overrideMatch = /^\s*ProxyOverride\s+REG_SZ\s+(.+?)\s*$/im.exec(output);
  const overrides = overrideMatch?.[1]?.split(";") ?? [];
  return {
    httpProxy,
    httpsProxy,
    noProxy: normalizeNoProxyList(overrides),
  };
}

/** Parse macOS `/usr/sbin/scutil --proxy` output. */
export function parseMacSystemProxy(output: string): SystemProxyConfig | undefined {
  const field = (name: string): string | undefined => {
    const match = new RegExp(`^\\s*${name}\\s*:\\s*(.+?)\\s*$`, "m").exec(output);
    return match?.[1]?.trim();
  };
  const buildHostPort = (host: string | undefined, port: string | undefined): string | undefined => {
    if (!host) return undefined;
    if (host.includes("://")) return normalizeHttpProxyUrl(host);
    const bracketed = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
    return normalizeHttpProxyUrl(port ? `http://${bracketed}:${port}` : `http://${bracketed}`);
  };

  let httpProxy = field("HTTPEnable") === "1" ? buildHostPort(field("HTTPProxy"), field("HTTPPort")) : undefined;
  let httpsProxy = field("HTTPSEnable") === "1" ? buildHostPort(field("HTTPSProxy"), field("HTTPSPort")) : undefined;
  httpProxy ??= httpsProxy;
  httpsProxy ??= httpProxy;
  if (!httpProxy && !httpsProxy) return undefined;

  const exceptions: string[] = [];
  const blockMatch = /ExceptionsList\s*:\s*<array>\s*\{([\s\S]*?)\}/m.exec(output);
  if (blockMatch?.[1]) {
    for (const line of blockMatch[1].split("\n")) {
      const entry = /^\s*\d+\s*:\s*(.+?)\s*$/.exec(line)?.[1];
      if (entry) exceptions.push(entry);
    }
  }
  return {
    httpProxy,
    httpsProxy,
    noProxy: normalizeNoProxyList(exceptions),
  };
}

let cachedSystemProxy: { expiresAt: number; value: SystemProxyConfig | undefined } | undefined;

function detectSystemProxy(): SystemProxyConfig | undefined {
  if (process.env.ORBIT_DISABLE_SYSTEM_PROXY === "1") return undefined;
  const now = Date.now();
  if (cachedSystemProxy && now < cachedSystemProxy.expiresAt) {
    return cachedSystemProxy.value;
  }
  let value: SystemProxyConfig | undefined;
  try {
    if (process.platform === "win32") {
      const result = spawnSync(
        "reg.exe",
        ["query", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings"],
        { encoding: "utf8", timeout: 800, windowsHide: true },
      );
      if (result.status === 0 && result.stdout) {
        value = parseWindowsSystemProxy(result.stdout);
      }
    } else if (process.platform === "darwin") {
      const result = spawnSync("/usr/sbin/scutil", ["--proxy"], {
        encoding: "utf8",
        timeout: 800,
      });
      if (result.status === 0 && result.stdout) {
        value = parseMacSystemProxy(result.stdout);
      }
    }
  } catch {
    value = undefined;
  }
  cachedSystemProxy = { expiresAt: now + SYSTEM_PROXY_CACHE_TTL_MS, value };
  return value;
}

const ignoreUndiciDispatcherError = (_error: unknown) => {};

function withUndiciErrorListener<T>(dispatcher: T): T {
  if (dispatcher instanceof EventEmitter) {
    EventEmitter.prototype.on.call(dispatcher, "error", ignoreUndiciDispatcherError);
  }
  return dispatcher;
}

const socketKeepAliveOptions = {
  keepAlive: true,
  keepAliveInitialDelay: ORBIT_TCP_KEEP_ALIVE_DELAY_MS,
  autoSelectFamilyAttemptTimeout: DEFAULT_AUTO_SELECT_FAMILY_ATTEMPT_TIMEOUT_MS,
};

function createOrbitClient(origin: string | URL, options: undici.Client.Options) {
  return withUndiciErrorListener(
    new undici.Client(origin, {
      ...options,
      keepAliveTimeout: ORBIT_POOL_KEEP_ALIVE_TIMEOUT_MS,
      keepAliveMaxTimeout: ORBIT_POOL_KEEP_ALIVE_MAX_TIMEOUT_MS,
    }),
  );
}

function createOrbitOriginDispatcher(origin: string | URL, options: undici.Agent.Options) {
  if (options.connections === 1) {
    return createOrbitClient(origin, options);
  }
  return withUndiciErrorListener(
    new undici.Pool(origin, {
      ...options,
      keepAliveTimeout: ORBIT_POOL_KEEP_ALIVE_TIMEOUT_MS,
      keepAliveMaxTimeout: ORBIT_POOL_KEEP_ALIVE_MAX_TIMEOUT_MS,
      factory: createOrbitClient,
    }),
  );
}

export function createOrbitHttpDispatcher(
  idleTimeoutMs: number,
  proxyOverride?: SystemProxyConfig,
): undici.EnvHttpProxyAgent {
  const normalizedTimeoutMs = parseHttpIdleTimeoutMs(idleTimeoutMs) ?? ORBIT_DEFAULT_HTTP_IDLE_TIMEOUT_MS;
  return withUndiciErrorListener(
    new undici.EnvHttpProxyAgent({
      allowH2: false,
      proxyTunnel: true,
      connectTimeout: ORBIT_CONNECT_TIMEOUT_MS,
      headersTimeout: normalizedTimeoutMs,
      bodyTimeout: normalizedTimeoutMs,
      keepAliveTimeout: ORBIT_POOL_KEEP_ALIVE_TIMEOUT_MS,
      keepAliveMaxTimeout: ORBIT_POOL_KEEP_ALIVE_MAX_TIMEOUT_MS,
      connect: socketKeepAliveOptions,
      proxyTls: socketKeepAliveOptions,
      requestTls: socketKeepAliveOptions,
      ...(proxyOverride?.httpProxy ? { httpProxy: proxyOverride.httpProxy } : {}),
      ...(proxyOverride?.httpsProxy ? { httpsProxy: proxyOverride.httpsProxy } : {}),
      ...(proxyOverride?.noProxy ? { noProxy: proxyOverride.noProxy } : {}),
      clientFactory: (origin, opts) => createOrbitClient(origin, opts as undici.Client.Options),
      factory: (origin, opts) => createOrbitOriginDispatcher(origin, opts as undici.Agent.Options),
    }),
  );
}

function resolveAgentDirFromArgs(explicitAgentDir?: string): string {
  if (explicitAgentDir?.trim()) return resolve(explicitAgentDir.trim());
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--agent-dir" && argv[i + 1]) return resolve(argv[i + 1]);
    if (arg.startsWith("--agent-dir=")) return resolve(arg.slice("--agent-dir=".length));
  }
  const envDir = process.env.PI_CODING_AGENT_DIR?.trim();
  if (envDir) return resolve(envDir.startsWith("~/") || envDir.startsWith("~\\") ? join(homedir(), envDir.slice(2)) : envDir);
  return join(homedir(), ".pi", "agent");
}

function readAgentHttpSettings(agentDir: string): { httpProxy?: string; httpIdleTimeoutMs?: number } {
  const settingsPath = join(agentDir, "settings.json");
  if (!existsSync(settingsPath)) return {};
  try {
    const parsed = JSON.parse(readFileSync(settingsPath, "utf8")) as {
      httpProxy?: unknown;
      httpIdleTimeoutMs?: unknown;
    };
    const httpProxy = typeof parsed?.httpProxy === "string" ? parsed.httpProxy.trim() || undefined : undefined;
    const httpIdleTimeoutMs = parseHttpIdleTimeoutMs(parsed?.httpIdleTimeoutMs);
    return { httpProxy, httpIdleTimeoutMs };
  } catch {
    return {};
  }
}

let installed = false;
let activeHttpIdleTimeoutMs = ORBIT_DEFAULT_HTTP_IDLE_TIMEOUT_MS;
let activeDispatcherKey = "";
let activeDispatcher: undici.EnvHttpProxyAgent | undefined;
let managedSystemProxyApplied = false;
let managedNoProxyValue: string | undefined;

function applyStoredHttpProxy(httpProxy: string | undefined): void {
  const proxy = normalizeHttpProxyUrl(httpProxy);
  if (!proxy) return;
  // Clear empty-string env entries (`HTTP_PROXY=""`) that would short-circuit `??` in Undici.
  if (process.env.http_proxy !== undefined && !process.env.http_proxy.trim()) delete process.env.http_proxy;
  if (process.env.https_proxy !== undefined && !process.env.https_proxy.trim()) delete process.env.https_proxy;
  if (!(process.env.http_proxy ?? process.env.HTTP_PROXY ?? "").trim()) {
    process.env.HTTP_PROXY = proxy;
  }
  if (!(process.env.https_proxy ?? process.env.HTTPS_PROXY ?? "").trim()) {
    process.env.HTTPS_PROXY = proxy;
  }
}

function currentExplicitEnvProxy(): { http: string; https: string; all: string; noProxy: string } {
  const pick = (lower: string | undefined, upper: string | undefined) => {
    const l = lower?.trim();
    if (l) return l;
    const u = upper?.trim();
    return u || "";
  };
  return {
    http: pick(process.env.http_proxy, process.env.HTTP_PROXY),
    https: pick(process.env.https_proxy, process.env.HTTPS_PROXY),
    all: pick(process.env.all_proxy, process.env.ALL_PROXY),
    noProxy: pick(process.env.no_proxy, process.env.NO_PROXY),
  };
}

function syncEffectiveProxyEnvironment(): SystemProxyConfig | undefined {
  if (managedSystemProxyApplied) {
    delete process.env.HTTP_PROXY;
    delete process.env.HTTPS_PROXY;
    if (managedNoProxyValue && process.env.NO_PROXY === managedNoProxyValue) {
      delete process.env.NO_PROXY;
    }
    managedSystemProxyApplied = false;
    managedNoProxyValue = undefined;
  }
  const explicit = currentExplicitEnvProxy();
  if (explicit.http || explicit.https || explicit.all) {
    return {
      httpProxy: normalizeHttpProxyUrl(explicit.http || explicit.all),
      httpsProxy: normalizeHttpProxyUrl(explicit.https || explicit.http || explicit.all),
      noProxy: explicit.noProxy || undefined,
    };
  }
  const detected = detectSystemProxy();
  if (!detected) return undefined;
  // Also populate env while system proxy is active so WebSocket/Bedrock helpers see it;
  // cleared above on the next check if the user turns system proxy off.
  if (detected.httpProxy) process.env.HTTP_PROXY = detected.httpProxy;
  if (detected.httpsProxy) process.env.HTTPS_PROXY = detected.httpsProxy;
  if (!explicit.noProxy) {
    managedNoProxyValue = detected.noProxy ?? LOOPBACK_NO_PROXY;
    process.env.NO_PROXY = managedNoProxyValue;
  }
  managedSystemProxyApplied = true;
  return detected;
}

function ensureActiveDispatcher(): undici.EnvHttpProxyAgent {
  const detected = syncEffectiveProxyEnvironment();
  const envSnapshot = currentExplicitEnvProxy();
  const key = `${activeHttpIdleTimeoutMs}|${envSnapshot.http}|${envSnapshot.https}|${envSnapshot.all}|${envSnapshot.noProxy}`;
  if (!activeDispatcher || activeDispatcherKey !== key) {
    activeDispatcher = createOrbitHttpDispatcher(activeHttpIdleTimeoutMs, detected);
    activeDispatcherKey = key;
  }
  undici.setGlobalDispatcher(activeDispatcher);
  return activeDispatcher;
}

let settingsPatched = false;

function patchSettingsManagerDefaultTimeout() {
  if (settingsPatched) return;
  settingsPatched = true;
  const original = SettingsManager.prototype.getHttpIdleTimeoutMs;
  SettingsManager.prototype.getHttpIdleTimeoutMs = function getOrbitHttpIdleTimeoutMs(this: SettingsManager): number {
    const raw = (this as unknown as { settings?: { httpIdleTimeoutMs?: unknown } }).settings?.httpIdleTimeoutMs;
    const resolved = raw === undefined ? ORBIT_DEFAULT_HTTP_IDLE_TIMEOUT_MS : original.call(this);
    activeHttpIdleTimeoutMs = resolved;
    return resolved;
  };
}

/**
 * Install Orbit's hardened HTTP dispatcher and default 15-minute reasoning idle timeout.
 * Safe and idempotent across `cli.ts` and `provider-auth.ts`.
 */
export function installOrbitHttpDispatcher(options?: { agentDir?: string }): void {
  patchSettingsManagerDefaultTimeout();

  const agentDir = resolveAgentDirFromArgs(options?.agentDir);
  const stored = readAgentHttpSettings(agentDir);
  if (stored.httpProxy) {
    applyStoredHttpProxy(stored.httpProxy);
  }
  activeHttpIdleTimeoutMs = stored.httpIdleTimeoutMs ?? ORBIT_DEFAULT_HTTP_IDLE_TIMEOUT_MS;

  if (installed) {
    return;
  }
  installed = true;

  // Align global Request/Response/Headers/FormData with npm undici (required on Node 26+).
  undici.install?.();

  const undiciFetch = undici.fetch;
  const orbitFetch: typeof globalThis.fetch = ((input: unknown, init?: Record<string, unknown>) => {
    const dispatcher = ensureActiveDispatcher();
    const nextInit = init && "dispatcher" in init && init.dispatcher
      ? init
      : { ...init, dispatcher };
    return (undiciFetch as unknown as (url: unknown, opts: unknown) => Promise<Response>)(input, nextInit);
  }) as typeof globalThis.fetch;

  globalThis.fetch = orbitFetch;
}
