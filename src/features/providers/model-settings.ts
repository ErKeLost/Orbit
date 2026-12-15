import type { ProviderModel, ProviderModelSettings } from "../../lib/rpc";

/** Overlay only intentional user overrides; discovery remains authoritative for live metadata. */
export function mergeConfiguredModels(catalog: ProviderModel[], saved: ProviderModel[] = []): ProviderModel[] {
  const configured = new Map(saved.map(model => [model.id, model]));
  const merged = catalog.map(model => {
    const overrides = configured.get(model.id)?.overrides ?? model.overrides;
    return {
      ...model,
      overrides,
      ...(overrides?.name !== undefined ? { name: overrides.name } : {}),
      ...(overrides?.contextWindow !== undefined ? { context_window: overrides.contextWindow } : {}),
      ...(overrides?.maxTokens !== undefined ? { max_output_tokens: overrides.maxTokens } : {}),
    };
  });
  const discovered = new Set(catalog.map(model => model.id));
  return [...merged, ...saved.filter(model => !discovered.has(model.id))];
}

export function parseModelSettings(fields: { name: string; contextWindow: string; maxTokens: string }): ProviderModelSettings {
  const positiveInteger = (value: string, label: string) => {
    if (!value.trim()) return null;
    if (!/^\d+$/.test(value.trim()) || !Number.isSafeInteger(Number(value)) || Number(value) <= 0) {
      throw new Error(`${label}必须是大于 0 的整数`);
    }
    return Number(value);
  };
  const contextWindow = positiveInteger(fields.contextWindow, "上下文长度");
  const maxTokens = positiveInteger(fields.maxTokens, "最大输出");
  if (contextWindow !== null && maxTokens !== null && maxTokens > contextWindow) {
    throw new Error("最大输出不能超过上下文长度");
  }
  return { name: fields.name.trim() || null, contextWindow, maxTokens };
}
