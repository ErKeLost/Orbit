import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, test, vi } from "vitest";
import { ModelSettingsDialog } from "./ModelSettingsDialog";
import { EMPTY_MODEL_SETTINGS_FIELDS, parseModelSettings } from "./model-settings";

test("saves manual metadata without discovery/reconnect and resets overrides", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host); const save = vi.fn(async () => {}); const close = vi.fn();
  try {
    await act(async () => root.render(<ModelSettingsDialog model={{ id: "custom", context_window: 128000, input_modalities: ["text"], overrides: { contextWindow: 1000000, thinkingLevelMap: { low: "low", high: "high" } } }} running onClose={close} onSave={save} />));
    expect(document.body.textContent).toContain("当前正在运行");
    expect((document.querySelector('[aria-label="模型上下文长度"]') as HTMLInputElement).value).toBe("1000000");
    expect((document.querySelector('[aria-label="Effort 档位"]') as HTMLInputElement).value).toBe("low, high");
    const input = async (label: string, value: string) => {
      await act(async () => {
        const field = document.querySelector(`[aria-label="${label}"]`) as HTMLInputElement;
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
        setter.call(field, value);
        field.dispatchEvent(new Event("input", { bubbles: true }));
      });
    };
    await input("输入类型", "text, image");
    await input("缓存读取价格", "0.1");
    await input("支持参数", "tools, temperature");
    const button = (label: string) => Array.from(document.querySelectorAll("button")).find(button => button.textContent === label)!;
    await act(async () => button("保存模型配置").click());
    expect(save).toHaveBeenCalledWith(parseModelSettings({
      ...EMPTY_MODEL_SETTINGS_FIELDS,
      contextWindow: "1000000",
      input: "text, image",
      thinkingLevels: "low, high",
      costCacheRead: "0.1",
      supportedParameters: "tools, temperature",
    }, { thinkingLevelMap: { low: "low", high: "high" } }));
    expect(save.mock.calls[0]?.[0]).toMatchObject({ contextWindow: 1000000, thinkingLevelMap: { low: "low", high: "high", medium: null }, cost: { cacheRead: 0.1 }, supported_parameters: ["tools", "temperature"] });
    expect(close).toHaveBeenCalled();
    await act(async () => button("恢复默认配置").click());
    expect(save).toHaveBeenLastCalledWith(parseModelSettings(EMPTY_MODEL_SETTINGS_FIELDS));
  } finally { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
});
