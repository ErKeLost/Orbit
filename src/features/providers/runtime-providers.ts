import type { Model } from "../../lib/protocol";
import type { ProviderModel, ProviderProfile } from "../../lib/rpc";

const THINKING_LEVEL_ORDER = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

function reportedEfforts(model: Model): string[] | undefined {
  if (model.reasoning === false) return [];
  const map = model.thinkingLevelMap as Record<string, unknown> | undefined;
  if (!map || typeof map !== "object") return undefined;
  const known = THINKING_LEVEL_ORDER.filter((level) => map[level] !== undefined && map[level] !== null);
  const extra = Object.entries(map)
    .filter(([level, value]) => value !== undefined && value !== null && !(THINKING_LEVEL_ORDER as readonly string[]).includes(level))
    .map(([level]) => level);
  const levels = [...known, ...extra];
  return levels.length > 0 ? levels : undefined;
}

function uniqueString(values: (string | undefined)[]): string | undefined {
  const nonEmpty = new Set(values.map((value) => value?.trim()).filter((value): value is string => Boolean(value)));
  return nonEmpty.size === 1 ? [...nonEmpty][0] : undefined;
}

/** 将 Pi 运行时 `get_available_models` 返回的模型转换为 Provider 页展示结构。 */
export function runtimeModelToProviderModel(model: Model): ProviderModel {
  const raw = model as unknown as Record<string, unknown>;
  const outputModalities = Array.isArray(raw.outputModalities)
    ? raw.outputModalities.filter((item): item is string => typeof item === "string")
    : model.type === ("image" as unknown) ? ["image"] : ["text"];
  const cost = model.cost as Record<string, unknown> | undefined;
  const pricing = cost && typeof cost === "object"
    ? Object.fromEntries(Object.entries(cost).filter(([, value]) => typeof value === "number") as [string, number][])
    : undefined;
  return {
    id: model.id,
    name: model.name,
    type: (typeof raw.type === "string" ? raw.type : undefined) ?? "chat",
    context_window: model.contextWindow,
    max_output_tokens: model.maxTokens,
    input_modalities: Array.isArray(model.input) ? [...model.input] : undefined,
    output_modalities: outputModalities.length ? outputModalities : undefined,
    reasoning: model.reasoning,
    effort_levels: reportedEfforts(model),
    pricing: pricing && Object.keys(pricing).length ? pricing : undefined,
    raw,
  };
}

/**
 * 把 Pi 运行时报告的动态 Provider（例如由 Pi 扩展通过 `registerProvider` 注册，
 * 或通过环境变量注入的 Provider）合并进静态/原生 Provider 列表。
 *
 * - 静态 / 原生 Provider 保持原样，不因扩展拦截或离线缓存被覆盖。
 * - 后端因 `settings.json.defaultProvider` 兜底产出的 `dynamic` 占位条目，会在这里补齐模型与端点。
 * - 仅存在于运行时模型目录里的 Provider 会以 `dynamic: true` 追加在后面。
 */
export function mergeRuntimeProviders(
  profiles: readonly ProviderProfile[],
  runtimeModels: readonly Model[],
  activeModel?: { provider: string; id: string } | null,
): ProviderProfile[] {
  const byProvider = new Map<string, Model[]>();
  for (const model of runtimeModels) {
    if (!model.provider) continue;
    const list = byProvider.get(model.provider);
    if (list) list.push(model);
    else byProvider.set(model.provider, [model]);
  }

  const seen = new Set<string>();
  const merged = profiles.map((profile) => {
    seen.add(profile.id);
    if (!profile.dynamic) return profile;
    const live = byProvider.get(profile.id);
    if (!live?.length) return profile;
    const models = live.map(runtimeModelToProviderModel);
    return {
      ...profile,
      baseUrl: profile.baseUrl ?? uniqueString(live.map((model) => model.baseUrl)),
      api: profile.api ?? uniqueString(live.map((model) => model.api)),
      defaultModel: profile.defaultModel ?? (activeModel?.provider === profile.id ? activeModel.id : undefined),
      models,
      modelCount: models.length,
    };
  });

  const extraIds = [...byProvider.keys()].filter((id) => !seen.has(id)).sort();
  for (const id of extraIds) {
    const live = byProvider.get(id)!;
    const models = live.map(runtimeModelToProviderModel);
    merged.push({
      id,
      name: id,
      baseUrl: uniqueString(live.map((model) => model.baseUrl)),
      api: uniqueString(live.map((model) => model.api)),
      isDefault: false,
      defaultModel: activeModel?.provider === id ? activeModel.id : undefined,
      models,
      hasApiKey: false,
      native: false,
      dynamic: true,
      modelCount: models.length,
    });
  }

  return merged;
}
