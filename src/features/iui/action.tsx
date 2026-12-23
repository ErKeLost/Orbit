import { createContext, useContext, type ReactNode } from "react";

/**
 * Intelligent UI 的双向动作（借鉴 A2UI `Action.event`）：
 * UI 里的 `<button prompt={...}>` 可以把用户调好后的当前状态拼成下一轮指令，
 * 回发给当前聊天窗的 Composer（空闲且无草稿时直接发送；否则安全填入草稿并聚焦）。
 */

export const IUI_PROMPT_EVENT = "orbit:iui-prompt";

export interface IuiPromptDetail {
  prompt: string;
  submit?: boolean;
  source?: Element | null;
}

type PromptHandler = (prompt: string, source: Element | null) => void;

function dispatchIuiPrompt(prompt: string, source: Element | null): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent<IuiPromptDetail>(IUI_PROMPT_EVENT, {
      detail: { prompt, submit: true, source },
    }),
  );
}

const IuiActionContext = createContext<PromptHandler>(dispatchIuiPrompt);

export function IuiActionProvider({ onPrompt, children }: { onPrompt: PromptHandler; children: ReactNode }) {
  return <IuiActionContext.Provider value={onPrompt}>{children}</IuiActionContext.Provider>;
}

export function useIuiPrompt(): PromptHandler {
  return useContext(IuiActionContext);
}
