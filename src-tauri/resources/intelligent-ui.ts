/**
 * Intelligent UI（富回答）在 Pi 进程里的开关状态。
 *
 * 规范文本不在扩展里复制一份：前端从组件目录生成（`src/features/iui/spec.ts`），
 * 在会话模式同步时用 `/gui-intelligent-ui-mode {"enabled":true,"spec":"…"}` 推过来。
 * 目录仍是唯一真相源——改了组件默认值，下一次同步自动带上新规范。
 *
 * 默认关闭：频道会话、子 agent、还没收到前端推送的进程都不会被注入，模型照旧写
 * Markdown。开启后每次 `before_agent_start` 写进 `systemPromptOptions.sections`
 * 的一个独立段（和 `current_date` 同机制，幂等覆盖，不碰 forceSystemPrompt）。
 */

export const INTELLIGENT_UI_SECTION = "intelligent_ui";

export interface IntelligentUiState {
  enabled: boolean;
  spec: string;
}

const DISABLED: IntelligentUiState = { enabled: false, spec: "" };

export function createIntelligentUiMode() {
  let state: IntelligentUiState = DISABLED;
  return {
    /** `/gui-intelligent-ui-mode` 的参数。关闭时不要求带 spec；开启但 spec 为空视为错误。 */
    set(value: { enabled?: unknown; spec?: unknown }): IntelligentUiState {
      if (typeof value.enabled !== "boolean") throw new Error("Expected enabled boolean");
      if (!value.enabled) {
        state = DISABLED;
        return state;
      }
      const spec = typeof value.spec === "string" ? value.spec.trim() : "";
      if (!spec) throw new Error("Expected spec text when enabling Intelligent UI");
      state = { enabled: true, spec };
      return state;
    },
    get: (): IntelligentUiState => state,
    /** 写进 system prompt 的 sections；没开启就把同名段删掉（会话中途关掉时不残留）。 */
    apply(sections: Record<string, string | undefined>): void {
      if (state.enabled) sections[INTELLIGENT_UI_SECTION] = state.spec;
      else delete sections[INTELLIGENT_UI_SECTION];
    },
  };
}

export type IntelligentUiMode = ReturnType<typeof createIntelligentUiMode>;
