import type { Model } from "../../lib/protocol";
import { request } from "../../lib/rpc";
import { clampThinkingLevel, supportedThinkingLevels, type ThinkingLevel } from "../../lib/thinking-levels";

const VALID_THINKING_LEVELS = new Set<string>(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

function parseThinkingLevel(raw?: string): ThinkingLevel | undefined {
  const normalized = raw?.trim().toLowerCase();
  return normalized && VALID_THINKING_LEVELS.has(normalized) ? (normalized as ThinkingLevel) : undefined;
}

async function applyThinkingLevel(connectionId: string, model: Model | undefined, rawLevel?: string): Promise<void> {
  const requested = parseThinkingLevel(rawLevel);
  if (!requested) return;
  const available = await request<{ levels?: ThinkingLevel[] }>({ type: "get_available_thinking_levels" }, 15_000, connectionId).catch(() => null);
  const levels = available?.levels?.length ? available.levels : supportedThinkingLevels(model);
  const effective = levels.length ? clampThinkingLevel(levels, requested) : requested;
  if (!effective) return;
  await request({ type: "set_thinking_level", level: effective }, 15_000, connectionId).catch(() => undefined);
}

/** Set the model (and optional Effort / thinking level) on this Pi session only. The chat picker persists the global default separately. */
export async function applySessionProvider(
  connectionId: string,
  provider: string | undefined,
  current: Model | undefined,
  needsImages = false,
  modelId?: string,
  thinkingLevel?: string,
): Promise<Model | undefined> {
  if (!provider) {
    await applyThinkingLevel(connectionId, current, thinkingLevel);
    return current;
  }
  const supportsInput = (model: Model) => !needsImages || model.input?.includes("image");
  if (current?.provider === provider && (!modelId || current.id === modelId) && supportsInput(current)) {
    await applyThinkingLevel(connectionId, current, thinkingLevel);
    return current;
  }

  const { models } = await request<{ models: Model[] }>({ type: "get_available_models" }, 30_000, connectionId);
  const candidates = models.filter((candidate) => candidate.provider === provider);
  const model = modelId ? candidates.find((candidate) => candidate.id === modelId) : candidates.find(supportsInput);
  if (modelId && !model) {
    throw new Error(`钉钉会话模型「${provider}/${modelId}」不可用，请检查模型设置。`);
  }
  if (modelId && model && !supportsInput(model)) {
    throw new Error(`钉钉会话模型「${provider}/${modelId}」不支持图片输入，请在钉钉设置里选择支持图片的模型。`);
  }
  if (!model) {
    throw new Error(needsImages
      ? `Provider「${provider}」没有可用的图片输入模型，请检查钉钉会话的 Provider 设置。`
      : `Provider「${provider}」没有可用模型，请检查模型端点的凭据和模型配置。`);
  }
  await request({ type: "set_model", provider, modelId: model.id }, 30_000, connectionId);
  await applyThinkingLevel(connectionId, model, thinkingLevel);
  return model;
}
