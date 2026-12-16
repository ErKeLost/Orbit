import type { ProviderModel, ProviderModelOverrides, ProviderModelSettings } from "../../lib/rpc";

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
const INPUT_MODALITIES = ["text", "image"] as const;

export type ModelSettingsFields = {
  name: string;
  contextWindow: string;
  maxTokens: string;
  reasoning: "" | "true" | "false";
  input: string;
  outputModalities: string;
  thinkingLevels: string;
  costInput: string;
  costOutput: string;
  costCacheRead: string;
  costCacheWrite: string;
  supportedEndpointTypes: string;
  supportedParameters: string;
};

export const EMPTY_MODEL_SETTINGS_FIELDS: ModelSettingsFields = {
  name: "",
  contextWindow: "",
  maxTokens: "",
  reasoning: "",
  input: "",
  outputModalities: "",
  thinkingLevels: "",
  costInput: "",
  costOutput: "",
  costCacheRead: "",
  costCacheWrite: "",
  supportedEndpointTypes: "",
  supportedParameters: "",
};

const numberText = (value?: number) => value === undefined ? "" : String(value);

function levelsFromMap(map: Record<string, string | null>): string[] {
  const canonical = THINKING_LEVELS.filter(level => typeof map[level] === "string");
  const extra = Object.keys(map).filter(level => !(THINKING_LEVELS as readonly string[]).includes(level) && typeof map[level] === "string");
  return [...canonical, ...extra];
}

/** Initial form values: only explicit overrides are shown so blank fields keep following discovery. */
export function modelSettingsFields(model: ProviderModel): ModelSettingsFields {
  const overrides = model.overrides;
  return {
    name: overrides?.name ?? "",
    contextWindow: numberText(overrides?.contextWindow),
    maxTokens: numberText(overrides?.maxTokens),
    reasoning: overrides?.reasoning === undefined ? "" : overrides.reasoning ? "true" : "false",
    input: overrides?.input?.join(", ") ?? "",
    outputModalities: overrides?.outputModalities?.join(", ") ?? "",
    thinkingLevels: overrides?.thinkingLevelMap ? levelsFromMap(overrides.thinkingLevelMap).join(", ") : "",
    costInput: numberText(overrides?.cost?.input),
    costOutput: numberText(overrides?.cost?.output),
    costCacheRead: numberText(overrides?.cost?.cacheRead),
    costCacheWrite: numberText(overrides?.cost?.cacheWrite),
    supportedEndpointTypes: overrides?.supported_endpoint_types?.join(", ") ?? "",
    supportedParameters: overrides?.supported_parameters?.join(", ") ?? "",
  };
}

/** Overlay explicit user overrides onto a catalog model, mirroring Pi's key-by-key cost/map merge. */
export function applyModelOverrides(model: ProviderModel, overrides: ProviderModelOverrides | undefined): ProviderModel {
  if (!overrides) return model;
  const next: ProviderModel = { ...model, overrides };
  const wasReasoning = model.reasoning;
  if (overrides.name !== undefined) next.name = overrides.name;
  if (overrides.contextWindow !== undefined) next.context_window = overrides.contextWindow;
  if (overrides.maxTokens !== undefined) next.max_output_tokens = overrides.maxTokens;
  if (overrides.reasoning !== undefined) next.reasoning = overrides.reasoning;
  if (overrides.input !== undefined) next.input_modalities = [...overrides.input];
  if (overrides.outputModalities !== undefined) next.output_modalities = [...overrides.outputModalities];
  if (overrides.supported_endpoint_types !== undefined) next.supported_endpoint_types = [...overrides.supported_endpoint_types];
  if (overrides.supported_parameters !== undefined) next.supported_parameters = [...overrides.supported_parameters];
  if (overrides.cost !== undefined) {
    const cost = Object.fromEntries(Object.entries(overrides.cost).filter(([, value]) => typeof value === "number")) as Record<string, number>;
    next.pricing = { ...model.pricing, ...cost };
  }
  if (overrides.thinkingLevelMap !== undefined) next.effort_levels = levelsFromMap(overrides.thinkingLevelMap);
  if (next.reasoning === false) next.effort_levels = [];
  else if (overrides.thinkingLevelMap === undefined && overrides.reasoning === true && wasReasoning === false) delete next.effort_levels;
  return next;
}

/** Overlay only intentional user overrides; discovery remains authoritative for live metadata. */
export function mergeConfiguredModels(catalog: ProviderModel[], saved: ProviderModel[] = []): ProviderModel[] {
  const configured = new Map(saved.map(model => [model.id, model]));
  const merged = catalog.map(model => {
    const overrides = configured.get(model.id)?.overrides ?? model.overrides;
    return applyModelOverrides(model, overrides);
  });
  const discovered = new Set(catalog.map(model => model.id));
  return [...merged, ...saved.filter(model => !discovered.has(model.id))];
}

function parseList(value: string, label: string, allowed?: readonly string[]): string[] | null {
  const items = value.split(/[,，]+/).map(item => item.trim()).filter(Boolean);
  if (!items.length) return null;
  const unique: string[] = [];
  for (const item of items) {
    if (allowed && !allowed.includes(item)) throw new Error(`${label}仅支持：${allowed.join("、")}`);
    if (!unique.includes(item)) unique.push(item);
  }
  return unique;
}

function parseLevels(value: string, existing?: Record<string, string | null>): Record<string, string | null> | null {
  const items = value.split(/[,，\s]+/).map(item => item.trim()).filter(Boolean);
  if (!items.length) return null;
  for (const item of items) {
    if (!(THINKING_LEVELS as readonly string[]).includes(item)) {
      throw new Error(`Effort 档位仅支持：${THINKING_LEVELS.join("、")}`);
    }
  }
  const selected = new Set(items);
  const map: Record<string, string | null> = {};
  for (const level of THINKING_LEVELS) {
    if (!selected.has(level)) {
      map[level] = null;
      continue;
    }
    const wire = existing?.[level];
    map[level] = typeof wire === "string" && wire.trim() ? wire.trim() : level === "off" ? "none" : level;
  }
  return map;
}

function parseCost(fields: ModelSettingsFields): ProviderModelSettings["cost"] {
  const number = (value: string, label: string) => {
    if (!value.trim()) return undefined;
    if (!/^\d+(\.\d+)?$/.test(value.trim())) throw new Error(`${label}必须是非负数`);
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed < 0) throw new Error(`${label}必须是非负数`);
    return parsed;
  };
  const cost = {
    input: number(fields.costInput, "输入价格"),
    output: number(fields.costOutput, "输出价格"),
    cacheRead: number(fields.costCacheRead, "缓存读取价格"),
    cacheWrite: number(fields.costCacheWrite, "缓存写入价格"),
  };
  const entries = Object.entries(cost).filter(([, value]) => value !== undefined) as [keyof typeof cost, number][];
  return entries.length ? Object.fromEntries(entries) : null;
}

export function parseModelSettings(fields: ModelSettingsFields, existing?: ProviderModelOverrides): ProviderModelSettings {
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
  return {
    name: fields.name.trim() || null,
    contextWindow,
    maxTokens,
    reasoning: fields.reasoning === "" ? null : fields.reasoning === "true",
    input: parseList(fields.input, "输入类型", INPUT_MODALITIES),
    outputModalities: parseList(fields.outputModalities, "输出类型"),
    thinkingLevelMap: parseLevels(fields.thinkingLevels, existing?.thinkingLevelMap),
    cost: parseCost(fields),
    supported_endpoint_types: parseList(fields.supportedEndpointTypes, "端点类型"),
    supported_parameters: parseList(fields.supportedParameters, "支持参数"),
  };
}
