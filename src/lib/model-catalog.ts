import { useSyncExternalStore } from "react";
import { readLocalState, writeLocalState } from "./local-state";
import type { Model } from "./protocol";

/**
 * 上一次 Pi 报告的模型目录，同步可读。
 *
 * `get_available_models` 只能问 Pi，而 Pi 冷启动要一两秒；这之前打开模型菜单只能
 * 看到「Pi 还没有报告任何可用模型」。目录来自 models.json 和各 provider 的配置，
 * 两次启动之间几乎不变，所以把上一份整个记在 localStorage，菜单和搜索先按它画，
 * Pi 起来后查询自然换成新的一份。
 *
 * 只是加速缓存（ARCHITECTURE.md「缓存只是加速，不是数据」）：按它选到的模型如果
 * Pi 已经不认识，`set_model` 会报错，和在线时选到一个刚被删掉的模型一样处理。
 */
const CATALOG_KEY = "pi-gui.modelCatalog.v1";
let cache: { models: Model[]; source: unknown; json: string } | null | undefined;
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function parse(raw: string | null): Model[] | null {
  if (!raw) return null;
  try {
    const value: unknown = JSON.parse(raw);
    if (!Array.isArray(value) || value.length === 0) return null;
    if (!value.every((item) => item && typeof item === "object" && typeof (item as Model).id === "string" && typeof (item as Model).provider === "string")) return null;
    return value as Model[];
  } catch {
    return null;
  }
}

/** 一次成功的 `get_available_models` 之后调用；空目录不覆盖上一份。 */
export function rememberCatalog(models: Model[]): void {
  if (!models.length || cache?.source === models) return;
  const json = JSON.stringify(models);
  // 另一个面板的同一份目录（不同的数组、相同的内容）：只换引用，不再写一遍盘。
  if (cache?.json === json) {
    cache = { models, source: models, json };
    return;
  }
  cache = { models, source: models, json };
  writeLocalState(CATALOG_KEY, json);
  for (const listener of listeners) listener();
}

export function recallCatalog(): Model[] | null {
  const raw = readLocalState(CATALOG_KEY);
  if (cache !== undefined && (cache?.json ?? null) === raw) return cache?.models ?? null;
  const models = parse(raw);
  cache = models ? { models, source: null, json: raw ?? "" } : null;
  return models;
}

/** `recallCatalog()` 作为 React 快照：后台预热或其他面板拉到目录后，离线菜单立刻显示。 */
export function useRecalledCatalog(): Model[] | null {
  return useSyncExternalStore(subscribe, recallCatalog, recallCatalog);
}

/** 仅供测试：丢掉内存里的那一份，下一次重新读盘。 */
export function forgetCatalog(): void {
  cache = undefined;
}
