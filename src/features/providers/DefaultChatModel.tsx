import { useState } from "react";
import { modelDisplayName } from "../../lib/model-meta";
import { persistDefaultModel, report, type ProviderProfile } from "../../lib/rpc";
import { Button, Group, Row, Select } from "../../shared/ui/controls";
import { toast } from "../../shared/ui/toast";

export function DefaultChatModel({ profiles }: { profiles: ProviderProfile[] }) {
  const current = profiles.find(profile => profile.isDefault);
  const [draft, setDraft] = useState<{ provider: string; modelId: string }>();
  const [saving, setSaving] = useState(false);
  const provider = draft?.provider ?? current?.id ?? "";
  const modelId = draft?.modelId ?? current?.defaultModel ?? "";
  const providers = profiles.filter(profile => profile.id === provider || profile.models?.some(model => model.type !== "image"));
  const available = profiles.find(profile => profile.id === provider)?.models?.filter(model => model.type !== "image") ?? [];
  const modelOptions = available.map(model => ({ value: model.id, label: modelDisplayName(model) }));
  if (modelId && !available.some(model => model.id === modelId)) {
    modelOptions.unshift({ value: modelId, label: `${modelId}（不可用）` });
  }
  const dirty = provider !== current?.id || modelId !== current?.defaultModel;

  async function save() {
    setSaving(true);
    try {
      await persistDefaultModel(provider, modelId);
      toast.success("已保存默认模型", { description: `${provider} / ${modelId}`, showTimestamp: false });
    } catch (error) {
      report(error);
    } finally {
      setSaving(false);
    }
  }

  return <Group title="默认对话模型" description="新建 Pi 会话时使用。">
    <Row label="默认 Provider">
      <Select label="默认 Provider" value={provider} disabled={saving || !providers.length}
        options={[{ value: "", label: "选择 Provider", disabled: true }, ...providers.map(profile => ({ value: profile.id, label: profile.name || profile.id }))]}
        onChange={id => {
          if (id === provider) return;
          const profile = profiles.find(item => item.id === id);
          const models = profile?.models?.filter(model => model.type !== "image") ?? [];
          setDraft({ provider: id, modelId: models.find(model => model.id === profile?.defaultModel)?.id ?? models[0]?.id ?? "" });
        }} />
    </Row>
    <Row label="默认模型">
      <div className="flex min-w-0 flex-wrap items-center justify-end gap-2">
        <Select label="默认模型" value={modelId} disabled={saving || !available.length}
          options={[{ value: "", label: "选择模型", disabled: true }, ...modelOptions]} onChange={id => setDraft({ provider, modelId: id })} />
        <Button variant="outline" disabled={saving || !dirty || !available.some(model => model.id === modelId)} onClick={() => void save()}>
          {saving ? "保存中…" : "保存默认模型"}
        </Button>
      </div>
    </Row>
  </Group>;
}
