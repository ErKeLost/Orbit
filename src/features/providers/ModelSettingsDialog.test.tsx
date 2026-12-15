import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, test, vi } from "vitest";
import { ModelSettingsDialog } from "./ModelSettingsDialog";

test("saves manual context without discovery/reconnect and resets overrides", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host=document.createElement("div"); document.body.append(host);
  const root=createRoot(host); const save=vi.fn(async()=>{}); const close=vi.fn();
  try {
    await act(async()=>root.render(<ModelSettingsDialog model={{id:"custom",overrides:{contextWindow:1000000}}} running onClose={close} onSave={save}/>));
    expect(document.body.textContent).toContain("当前正在运行");
    expect((document.querySelector('[aria-label="模型上下文长度"]') as HTMLInputElement).value).toBe("1000000");
    const button=(label:string)=>Array.from(document.querySelectorAll("button")).find(button=>button.textContent===label)!;
    await act(async()=>button("保存模型配置").click());
    expect(save).toHaveBeenCalledWith({name:null,contextWindow:1000000,maxTokens:null});
    expect(close).toHaveBeenCalled();
    await act(async()=>button("恢复默认配置").click());
    expect(save).toHaveBeenLastCalledWith({name:null,contextWindow:null,maxTokens:null});
  } finally { await act(async()=>root.unmount()); host.remove(); vi.unstubAllGlobals(); }
});
