import { useState } from "react";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../../components/Dialog";
import { Button, Input, Select } from "../../shared/ui/controls";
import type { ProviderModel, ProviderModelSettings } from "../../lib/rpc";
import { EMPTY_MODEL_SETTINGS_FIELDS, modelSettingsFields, parseModelSettings, type ModelSettingsFields } from "./model-settings";

const listPlaceholder = (values?: readonly string[], fallback = "跟随接口") => values?.length ? values.join(", ") : fallback;

/** Empty fields remove explicit overrides rather than persisting a discovered default. */
export function ModelSettingsDialog({ model, running, onClose, onSave }: {
  model: ProviderModel;
  running: boolean;
  onClose: () => void;
  onSave: (settings: ProviderModelSettings) => Promise<void>;
}) {
  const [fields, setFields] = useState<ModelSettingsFields>(() => modelSettingsFields(model));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const update = (key: keyof ModelSettingsFields, value: string) => setFields(previous => ({ ...previous, [key]: value }));
  const text = (key: keyof ModelSettingsFields, label: string, placeholder?: string, inputMode?: "numeric" | "decimal") => (
    <label>{label}<Input aria-label={label} inputMode={inputMode} value={fields[key]} disabled={busy} placeholder={placeholder} onChange={event => update(key, event.target.value)} /></label>
  );
  async function save(reset = false) {
    try {
      const settings = parseModelSettings(reset ? EMPTY_MODEL_SETTINGS_FIELDS : fields, reset ? undefined : model.overrides);
      setBusy(true);
      setError("");
      await onSave(settings);
      onClose();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally { setBusy(false); }
  }
  const raw = model.raw ?? {};
  return <Dialog open onOpenChange={open => { if (!open && !busy) onClose(); }}>
    <DialogContent className="provider-editor-dialog">
      <DialogHeader><DialogTitle>编辑模型配置</DialogTitle><DialogDescription>{model.id} · 手动配置优先于接口目录；留空则使用接口或默认配置。</DialogDescription></DialogHeader>
      <div className="provider-dialog-body provider-model-settings">
        <div className="provider-dialog-grid">
          {text("name", "模型显示名称", model.name || model.id)}
          {text("contextWindow", "模型上下文长度", String(model.context_window ?? "接口未返回"), "numeric")}
          {text("maxTokens", "模型最大输出", String(model.max_output_tokens ?? "接口未返回"), "numeric")}
          <label>Thinking / reasoning<Select label="Thinking / reasoning" className="w-full max-w-none" value={fields.reasoning} options={[
            { value: "", label: `跟随接口${model.reasoning === undefined ? "" : `（当前：${model.reasoning ? "支持" : "不支持"}）`}` },
            { value: "true", label: "支持" },
            { value: "false", label: "不支持" },
          ]} onChange={value => update("reasoning", value)} disabled={busy} /></label>
        </div>
        <p className="provider-models-note provider-dialog-note">所有字段留空时跟随接口目录或模型定义；保存会写入 Pi 的 modelOverrides，下次重新连接或点击「应用配置」后生效。</p>
        <div className="provider-dialog-section">
          <h3>类型与 Effort 档位</h3>
          <div className="provider-dialog-grid">
            {text("input", "输入类型", listPlaceholder(model.input_modalities))}
            {text("outputModalities", "输出类型", listPlaceholder(model.output_modalities))}
            {text("thinkingLevels", "Effort 档位", listPlaceholder(model.effort_levels))}
          </div>
          <small className="provider-dialog-hint">多个值用逗号分隔。输入类型仅支持 text、image；Effort 档位可填 off、minimal、low、medium、high、xhigh、max。</small>
        </div>
        <div className="provider-dialog-section">
          <h3>价格（美元 / 百万 tokens）</h3>
          <div className="provider-dialog-grid">
            {text("costInput", "输入价格", model.pricing?.input === undefined ? "跟随接口" : String(model.pricing.input), "decimal")}
            {text("costOutput", "输出价格", model.pricing?.output === undefined ? "跟随接口" : String(model.pricing.output), "decimal")}
            {text("costCacheRead", "缓存读取价格", model.pricing?.cacheRead === undefined ? "跟随接口" : String(model.pricing.cacheRead), "decimal")}
            {text("costCacheWrite", "缓存写入价格", model.pricing?.cacheWrite === undefined ? "跟随接口" : String(model.pricing.cacheWrite), "decimal")}
          </div>
        </div>
        <div className="provider-dialog-section">
          <h3>目录元数据</h3>
          <div className="provider-dialog-grid">
            {text("supportedEndpointTypes", "端点类型", listPlaceholder(model.supported_endpoint_types ?? (raw.supported_endpoint_types as string[] | undefined)))}
            {text("supportedParameters", "支持参数", listPlaceholder(model.supported_parameters ?? (raw.supported_parameters as string[] | undefined)))}
          </div>
          <small className="provider-dialog-hint">端点和参数当前仅用于模型详情展示，不会改变 Pi 实际使用的 API 类型。</small>
        </div>
        <p className="provider-dialog-note">{running ? "当前正在运行：保存不会中断任务，也不会修改本轮运行配置。" : "保存不会立即重启 Pi。"} 下次重新连接或点击「应用配置」后生效。</p>
      </div>
      {error && <p role="alert" className="provider-field-error">{error}</p>}
      <DialogFooter><Button variant="outline" disabled={busy} onClick={() => void save(true)}>恢复默认配置</Button><Button variant="outline" disabled={busy} onClick={onClose}>取消</Button><Button disabled={busy} onClick={() => void save()}>{busy ? "保存中…" : "保存模型配置"}</Button></DialogFooter>
    </DialogContent>
  </Dialog>;
}
