import { readLocalState, writeLocalState } from "./local-state";
import type { Model, RpcSessionState } from "./protocol";

export type ThinkingLevel = NonNullable<RpcSessionState["thinkingLevel"]>;

const EXTENDED_THINKING_LEVELS: readonly ThinkingLevel[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

const VALID_LEVELS = new Set<string>(EXTENDED_THINKING_LEVELS);
const THINKING_LEVELS_KEY = "pi-gui.thinkingLevels.v1";
const MAX_CACHED_MODELS = 64;

type ModelWithThinking = Pick<Model, "provider" | "id" | "reasoning"> & {
  api?: string;
  baseUrl?: string;
  thinkingLevelMap?: Record<string, unknown>;
  thinkingLevels?: unknown;
};

let cache: Map<string, ThinkingLevel[]> | null | undefined;
let serialized = "";

function thinkingModelKey(model?: Pick<Model, "provider" | "id"> & { api?: string; baseUrl?: string } | null): string {
  if (!model?.provider || !model.id) return "";
  return [model.provider, model.id, model.api ?? "", model.baseUrl ?? ""].join("\u0000");
}

function normalizeLevels(raw: unknown): ThinkingLevel[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const out: ThinkingLevel[] = [];
  for (const item of raw) {
    if (typeof item === "string" && VALID_LEVELS.has(item) && !out.includes(item as ThinkingLevel)) {
      out.push(item as ThinkingLevel);
    }
  }
  return out.length > 0 ? out : null;
}

/**
 * 本地同步推导模型的 Effort 档位表，与 Pi 内部 `getSupportedThinkingLevels` 完全一致。
 *
 * Pi 自己的实现（`@earendil-works/pi-ai/dist/models.js`）本身就是对 `model.reasoning` 和
 * `model.thinkingLevelMap` 的纯计算。在冷启动 / 离线新标签 / 刚切换模型还没等到 Pi RPC
 * 往返时先给出完全一致的档位，等 Pi 的 `get_available_thinking_levels` 回来后再以权威结果对齐。
 */
export function supportedThinkingLevels(model?: ModelWithThinking | null): ThinkingLevel[] {
  if (!model) return [];
  const virtualLevels = normalizeLevels(model.thinkingLevels);
  if (virtualLevels) return virtualLevels;
  if (!model.reasoning) return ["off"];
  const map = model.thinkingLevelMap && typeof model.thinkingLevelMap === "object"
    ? (model.thinkingLevelMap as Record<string, unknown>)
    : undefined;
  return EXTENDED_THINKING_LEVELS.filter((level) => {
    const mapped = map?.[level];
    if (mapped === null) return false;
    if (level === "xhigh" || level === "max") return mapped !== undefined;
    return true;
  });
}

/** 与 Pi `clampThinkingLevel` 一致：切到不支持当前档位的新模型时，就近贴合到可用档位。 */
export function clampThinkingLevel(levels: readonly ThinkingLevel[], level?: ThinkingLevel): ThinkingLevel | undefined {
  if (!levels.length) return level;
  if (!level) return levels[0];
  if (levels.includes(level)) return level;
  const requested = EXTENDED_THINKING_LEVELS.indexOf(level);
  if (requested === -1) return levels[0];
  for (let i = requested; i < EXTENDED_THINKING_LEVELS.length; i += 1) {
    const candidate = EXTENDED_THINKING_LEVELS[i];
    if (levels.includes(candidate)) return candidate;
  }
  for (let i = requested - 1; i >= 0; i -= 1) {
    const candidate = EXTENDED_THINKING_LEVELS[i];
    if (levels.includes(candidate)) return candidate;
  }
  return levels[0];
}

function loadCache(): Map<string, ThinkingLevel[]> {
  const raw = readLocalState(THINKING_LEVELS_KEY);
  if (cache !== undefined && (raw ?? "") === serialized) return cache ?? new Map();
  const map = new Map<string, ThinkingLevel[]>();
  if (raw) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
          const levels = normalizeLevels(value);
          if (key && levels) map.set(key, levels);
        }
      }
    } catch {
      // Corrupt cache entry: ignore and rebuild from Pi responses.
    }
  }
  cache = map;
  serialized = raw ?? "";
  return map;
}

function sameLevels(left: readonly ThinkingLevel[] | undefined, right: readonly ThinkingLevel[]): boolean {
  return Boolean(left && left.length === right.length && left.every((item, index) => item === right[index]));
}

export function rememberThinkingLevels(
  model: (Pick<Model, "provider" | "id"> & { api?: string; baseUrl?: string }) | null | undefined,
  levels: readonly ThinkingLevel[],
): void {
  const key = thinkingModelKey(model);
  const clean = normalizeLevels(levels);
  if (!key || !clean) return;
  const map = loadCache();
  if (sameLevels(map.get(key), clean)) return;
  map.delete(key);
  map.set(key, clean);
  while (map.size > MAX_CACHED_MODELS) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
  const nextJson = JSON.stringify(Object.fromEntries(map));
  if (nextJson === serialized) return;
  serialized = nextJson;
  writeLocalState(THINKING_LEVELS_KEY, nextJson);
}

export function recallThinkingLevels(
  model: (Pick<Model, "provider" | "id"> & { api?: string; baseUrl?: string }) | null | undefined,
): ThinkingLevel[] | null {
  const key = thinkingModelKey(model);
  if (!key) return null;
  return loadCache().get(key) ?? null;
}

/** 仅供测试：清掉内存缓存，下一次重新读 localStorage。 */
export function forgetThinkingLevels(): void {
  cache = undefined;
  serialized = "";
}
