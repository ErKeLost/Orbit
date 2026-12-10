import type { Model } from "../../lib/protocol";
import { request } from "../../lib/rpc";

/** Set the model on this Pi session only. The chat picker persists the global default separately. */
export async function applySessionProvider(
  connectionId: string,
  provider: string | undefined,
  current: Model | undefined,
  needsImages = false,
  modelId?: string,
): Promise<Model | undefined> {
  if (!provider) return current;
  const supportsInput = (model: Model) => !needsImages || model.input?.includes("image");
  if (current?.provider === provider && (!modelId || current.id === modelId) && supportsInput(current)) return current;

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
  return model;
}
