import { useState } from "react";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../../components/Dialog";
import { Button, Input } from "../../shared/ui/controls";
import type { ProviderModel, ProviderModelSettings } from "../../lib/rpc";
import { parseModelSettings } from "./model-settings";

/** Empty fields remove explicit overrides rather than persisting a discovered default. */
export function ModelSettingsDialog({ model, running, onClose, onSave }: {
  model: ProviderModel;
  running: boolean;
  onClose: () => void;
  onSave: (settings: ProviderModelSettings) => Promise<void>;
}) {
  const [name, setName] = useState(model.overrides?.name ?? "");
  const [contextWindow, setContextWindow] = useState(String(model.overrides?.contextWindow ?? ""));
  const [maxTokens, setMaxTokens] = useState(String(model.overrides?.maxTokens ?? ""));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function save(reset = false) {
    try {
      const settings = parseModelSettings(reset ? { name: "", contextWindow: "", maxTokens: "" } : { name, contextWindow, maxTokens });
      setBusy(true);
      setError("");
      await onSave(settings);
      onClose();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally { setBusy(false); }
  }
  return <Dialog open onOpenChange={open => { if (!open && !busy) onClose(); }}>
    <DialogContent className="provider-editor-dialog">
      <DialogHeader><DialogTitle>编辑模型配置</DialogTitle><DialogDescription>{model.id} · 手动配置优先于接口目录；留空则使用接口或默认配置。</DialogDescription></DialogHeader>
      <div className="provider-dialog-grid">
        <label>显示名称<Input aria-label="模型显示名称" value={name} disabled={busy} placeholder={model.name || model.id} onChange={event => setName(event.target.value)} /></label>
        <label>上下文长度（tokens）<Input aria-label="模型上下文长度" inputMode="numeric" value={contextWindow} disabled={busy} placeholder={String(model.context_window ?? "接口未返回")} onChange={event => setContextWindow(event.target.value)} /><small>填写模型实际支持的 context window，Pi 会据此判断自动压缩阈值。</small></label>
        <label>最大输出（tokens）<Input aria-label="模型最大输出" inputMode="numeric" value={maxTokens} disabled={busy} placeholder={String(model.max_output_tokens ?? "接口未返回")} onChange={event => setMaxTokens(event.target.value)} /></label>
      </div>
      <p className="provider-models-note">{running ? "当前正在运行：保存不会中断任务，也不会修改本轮运行配置。" : "保存不会立即重启 Pi。"} 下次重新连接或点击「应用配置」后生效。</p>
      {error && <p role="alert" className="provider-field-error">{error}</p>}
      <DialogFooter><Button variant="outline" disabled={busy} onClick={() => void save(true)}>恢复默认配置</Button><Button variant="outline" disabled={busy} onClick={onClose}>取消</Button><Button disabled={busy} onClick={() => void save()}>{busy ? "保存中…" : "保存模型配置"}</Button></DialogFooter>
    </DialogContent>
  </Dialog>;
}
