import { useSyncExternalStore } from "react";
import { readLocalState, writeLocalState } from "./local-state";
import type { Model, RpcSessionState } from "./protocol";

/**
 * 上一次 Pi 报告的模型，同步可读。
 *
 * Pi 进程冷启动（node 起来、加载 bundle 和扩展、读 models.json）到 `get_state` 回来
 * 要一两秒；这之前 composer 的模型位只能写「选择模型」。但下一次启动时 Pi 用的就是
 * settings.json 里的默认模型——也就是用户上一次在这里选定的那个。所以把它记在
 * localStorage，连接还在 `connecting` 时先画出来，真实状态一到再换上。
 *
 * 只是加速缓存（ARCHITECTURE.md「缓存只是加速，不是数据」）：读不到、坏了、和 Pi
 * 最后说的不一样，都以 `get_state` 为准。存的东西只够画那个 chip：名称、是否推理模型
 * 和档位都是为了让 Effort 标签也一起先出来。
 */
type LastModel = Pick<Model, "provider" | "id"> & {
  name?: string;
  reasoning?: boolean;
  thinkingLevel?: RpcSessionState["thinkingLevel"];
};

const LAST_MODEL_KEY = "pi-gui.lastModel.v1";
let cache: LastModel | null | undefined;
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function sameRecord(left: LastModel | null, right: LastModel): boolean {
  return left !== null && left.provider === right.provider && left.id === right.id
    && left.name === right.name && left.reasoning === right.reasoning && left.thinkingLevel === right.thinkingLevel;
}

function parse(raw: string | null): LastModel | null {
  if (!raw) return null;
  try {
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const { provider, id, name, reasoning, thinkingLevel } = value as Record<string, unknown>;
    if (typeof provider !== "string" || !provider || typeof id !== "string" || !id) return null;
    return {
      provider, id,
      ...(typeof name === "string" && name ? { name } : {}),
      ...(typeof reasoning === "boolean" ? { reasoning } : {}),
      ...(typeof thinkingLevel === "string" && thinkingLevel ? { thinkingLevel: thinkingLevel as LastModel["thinkingLevel"] } : {}),
    };
  } catch {
    return null;
  }
}

/** 一份 Pi 确认过的状态落到前台时调用；没有模型的状态不动缓存。 */
export function rememberModel(state: RpcSessionState | null | undefined): void {
  const model = state?.model;
  if (!state || !model?.provider || !model.id) return;
  const next: LastModel = {
    provider: model.provider, id: model.id,
    ...(model.name ? { name: model.name } : {}),
    ...(typeof model.reasoning === "boolean" ? { reasoning: model.reasoning } : {}),
    ...(state.thinkingLevel ? { thinkingLevel: state.thinkingLevel } : {}),
  };
  if (sameRecord(cache ?? null, next)) return;
  cache = next;
  writeLocalState(LAST_MODEL_KEY, JSON.stringify(next));
  for (const listener of listeners) listener();
}

export function rememberThinkingLevel(level: RpcSessionState["thinkingLevel"]): void {
  if (!level) return;
  const current = recallModel();
  if (!current || current.thinkingLevel === level) return;
  const next: LastModel = { ...current, thinkingLevel: level };
  cache = next;
  writeLocalState(LAST_MODEL_KEY, JSON.stringify(next));
  for (const listener of listeners) listener();
}

export function recallModel(): LastModel | null {
  if (cache !== undefined) return cache;
  cache = parse(readLocalState(LAST_MODEL_KEY));
  return cache;
}

/** `recallModel()` 作为 React 快照：别的面板确认了新模型时，还在预览的这个 chip 跟着换。 */
export function useRecalledModel(): LastModel | null {
  return useSyncExternalStore(subscribe, recallModel, recallModel);
}

/** 仅供测试：丢掉内存里的那一份，下一次重新读盘。 */
export function forgetRecalledModel(): void {
  cache = undefined;
}
