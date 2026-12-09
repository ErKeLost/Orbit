import type { Model } from "../../lib/protocol";
import { request } from "../../lib/rpc";

/** Set the model on this Pi session only. The chat picker persists the global default separately. */
export async function applySessionProvider(
  connectionId: string,
  provider: string | undefined,
  current: Model | undefined,
  needsImages = false,
): Promise<Model | undefined> {
  if (!provider) return current;
  if (current?.provider === provider && (!needsImages || current.input?.includes("image"))) return current;

  const { models } = await request<{ models: Model[] }>({ type: "get_available_models" }, 30_000, connectionId);
  const model = models.find((candidate) => candidate.provider === provider && (!needsImages || candidate.input?.includes("image")));
  if (!model) {
    throw new Error(needsImages
      ? `Provider「${provider}」没有可用的图片输入模型，请检查钉钉会话的 Provider 设置。`
      : `Provider「${provider}」没有可用模型，请检查模型端点的凭据和模型配置。`);
  }
  await request({ type: "set_model", provider, modelId: model.id }, 30_000, connectionId);
  return model;
}
