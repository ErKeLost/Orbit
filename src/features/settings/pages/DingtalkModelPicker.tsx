import { memo, useMemo, useRef, useState } from "react";
import { ModelLogo } from "../../../components/ModelMeta";
import { EffortSlider } from "../../../components/chat/EffortSlider";
import { effortLabel } from "../../../components/chat/effort-slider-model";
import { useRecalledCatalog } from "../../../lib/model-catalog";
import { modelLabel } from "../../../lib/model-meta";
import type { ProviderProfile } from "../../../lib/rpc-projects";
import {
  clampThinkingLevel,
  recallThinkingLevels,
  supportedThinkingLevels,
  type ThinkingLevel,
} from "../../../lib/thinking-levels";
import { Popover } from "../../../shared/ui/Popover";
import { Check, ChevronDown, Search } from "../../../shared/ui/icons";

const VALID_LEVELS = new Set<string>(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
const compactNumber = new Intl.NumberFormat("en-US", { maximumFractionDigits: 1, notation: "compact" });

type ResolvedOption = {
  provider: string;
  providerLabel: string;
  id: string;
  name?: string;
  contextWindow: number;
  reasoning: boolean;
  effortLevels: ThinkingLevel[];
};

function formatModelName(id: string, fallback?: string): string {
  return modelLabel(id, fallback).replace(/^gpt-/i, "GPT-").replace(/[_]+/g, " ");
}

function normalizeEffortList(raw?: readonly string[]): ThinkingLevel[] | null {
  if (!raw?.length) return null;
  const out: ThinkingLevel[] = [];
  for (const item of raw) {
    const level = item.trim().toLowerCase();
    if (VALID_LEVELS.has(level) && !out.includes(level as ThinkingLevel)) {
      out.push(level as ThinkingLevel);
    }
  }
  return out.length > 0 ? out : null;
}

function parseThinkingLevel(raw?: string): ThinkingLevel | undefined {
  const level = raw?.trim().toLowerCase();
  return level && VALID_LEVELS.has(level) ? (level as ThinkingLevel) : undefined;
}

type DingtalkModelSelection = {
  sessionProvider: string;
  sessionModel: string;
  sessionThinkingLevel: string;
};

/**
 * 复用 Orbit 默认对话栏 `ModelPicker` 的视觉与交互规范（搜索 + Provider 分组 + 品牌图标 +
 * 上下文窗口 + 底部像素星云 EffortSlider），用于钉钉设置页统一选择会话模型与思考强度。
 */
export const DingtalkModelPicker = memo(function DingtalkModelPicker({
  profiles,
  provider,
  modelId,
  thinkingLevel,
  loading = false,
  error = false,
  ariaLabel = "会话模型与思考强度",
  defaultLabel = "跟随 Pi 会话设置",
  defaultDescription = "使用项目会话默认模型与思考强度",
  onChange,
}: {
  profiles: readonly ProviderProfile[];
  provider: string;
  modelId: string;
  thinkingLevel: string;
  loading?: boolean;
  error?: boolean;
  ariaLabel?: string;
  defaultLabel?: string;
  defaultDescription?: string;
  onChange: (next: DingtalkModelSelection) => void;
}) {
  const recalledCatalog = useRecalledCatalog();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");

  const allModels = useMemo<ResolvedOption[]>(() => {
    const catalog = recalledCatalog ?? [];
    const out: ResolvedOption[] = [];
    for (const profile of profiles) {
      const providerLabel = profile.name?.trim() || profile.id;
      for (const item of profile.models ?? []) {
        if (item.type === "image") continue;
        const match = catalog.find((entry) => entry.provider === profile.id && entry.id === item.id);
        const contextWindow = item.overrides?.contextWindow ?? item.context_window ?? match?.contextWindow ?? profile.contextWindow ?? 0;
        const reasoning = item.overrides?.reasoning ?? item.reasoning ?? match?.reasoning ?? false;
        const thinkingLevelMap = item.overrides?.thinkingLevelMap ?? match?.thinkingLevelMap;
        const matchThinkingLevels = (match as { thinkingLevels?: unknown } | undefined)?.thinkingLevels;
        const effortLevels =
          recallThinkingLevels({ provider: profile.id, id: item.id, api: profile.api, baseUrl: profile.baseUrl })
          ?? normalizeEffortList(item.effort_levels)
          ?? supportedThinkingLevels({
            provider: profile.id,
            id: item.id,
            reasoning,
            thinkingLevelMap,
            thinkingLevels: matchThinkingLevels,
          });
        out.push({
          provider: profile.id,
          providerLabel,
          id: item.id,
          name: item.overrides?.name ?? item.name ?? match?.name,
          contextWindow,
          reasoning: reasoning || effortLevels.some((lvl) => lvl !== "off"),
          effortLevels,
        });
      }
    }
    return out;
  }, [profiles, recalledCatalog]);

  const selectedModel = useMemo(() => {
    if (!provider) return undefined;
    if (modelId) return allModels.find((item) => item.provider === provider && item.id === modelId);
    return allModels.find((item) => item.provider === provider);
  }, [allModels, provider, modelId]);

  const groups = useMemo(() => {
    const query = search.trim().toLowerCase();
    const visible = allModels.filter((item) => {
      if (!query) return true;
      return `${item.name ?? ""} ${item.id} ${item.provider} ${item.providerLabel}`.toLowerCase().includes(query);
    });
    const byProvider = new Map<string, { provider: string; label: string; items: ResolvedOption[] }>();
    for (const item of visible) {
      const group = byProvider.get(item.provider);
      if (group) group.items.push(item);
      else byProvider.set(item.provider, { provider: item.provider, label: item.providerLabel, items: [item] });
    }
    return [...byProvider.values()];
  }, [allModels, search]);

  const showFollowDefault = useMemo(() => {
    const query = search.trim().toLowerCase();
    if (!query) return true;
    return `${defaultLabel} ${defaultDescription} 跟随 pi 会话设置 复用 主模型 默认 自动`.toLowerCase().includes(query);
  }, [search, defaultLabel, defaultDescription]);

  const effortLevels = selectedModel?.effortLevels ?? [];
  const showEffort = effortLevels.some((level) => level !== "off") || (effortLevels.length > 0 && Boolean(selectedModel?.reasoning));
  const parsedLevel = parseThinkingLevel(thinkingLevel);
  const activeEffort = showEffort ? clampThinkingLevel(effortLevels, parsedLevel ?? "medium") : undefined;
  const sliderKey = `${selectedModel?.provider ?? ""}/${selectedModel?.id ?? ""}/${effortLevels.join(",")}`;

  const dismiss = () => {
    setOpen(false);
    setSearch("");
  };

  const selectFollowDefault = () => {
    onChange({ sessionProvider: "", sessionModel: "", sessionThinkingLevel: "" });
    dismiss();
  };

  const selectModel = (option: ResolvedOption) => {
    const alreadyActive = provider === option.provider && modelId === option.id;
    const optionSupportsEffort = option.effortLevels.some((level) => level !== "off") || (option.effortLevels.length > 0 && option.reasoning);
    const nextThinking = optionSupportsEffort
      ? (clampThinkingLevel(option.effortLevels, parsedLevel ?? "medium") ?? option.effortLevels[0] ?? "")
      : "";
    onChange({
      sessionProvider: option.provider,
      sessionModel: option.id,
      sessionThinkingLevel: nextThinking,
    });
    // 若模型不支持 Effort 或再次点击已选中的模型，直接收起；支持 Effort 时保持展开以便顺手拖滑块。
    if (!optionSupportsEffort || alreadyActive) dismiss();
  };

  const selectEffort = (level: ThinkingLevel) => {
    if (!selectedModel) return;
    onChange({
      sessionProvider: selectedModel.provider,
      sessionModel: modelId || selectedModel.id,
      sessionThinkingLevel: level,
    });
  };

  const triggerText = !provider
    ? defaultLabel
    : selectedModel
      ? modelId
        ? formatModelName(selectedModel.id, selectedModel.name)
        : `${selectedModel.providerLabel} · 自动选择`
      : modelId
        ? `${formatModelName(modelId)}（不可用）`
        : `${provider}（不可用）`;

  const triggerTitle = !provider
    ? defaultLabel
    : `${provider}${modelId ? ` · ${modelId}` : ""}${parsedLevel ? ` · Effort ${effortLabel(parsedLevel)}` : ""}`;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        data-model-control
        aria-label={ariaLabel}
        aria-expanded={open}
        aria-haspopup="dialog"
        title={triggerTitle}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => (open ? dismiss() : setOpen(true))}
        className="flex h-8 max-w-full shrink-0 items-center gap-1.5 rounded-full border border-line bg-surface-raised/75 px-3 text-ink-1 transition-[background-color,border-color] hover:border-hover-line hover:bg-hover"
      >
        {selectedModel ? <ModelLogo modelId={selectedModel.id} size={15} /> : null}
        <span className={`truncate text-xs font-medium ${!provider ? "text-ink-2" : "text-ink-1"}`}>{triggerText}</span>
        {showEffort && parsedLevel ? (
          <span className="shrink-0 text-xs text-ink-3">{effortLabel(parsedLevel)}</span>
        ) : null}
        <ChevronDown className={`size-3 shrink-0 text-ink-3 transition-transform ${open ? "rotate-180" : ""}`} strokeWidth={1.75} />
      </button>

      {open ? (
        <Popover
          anchor={triggerRef}
          side="bottom"
          align="end"
          width={288}
          maxHeight={470}
          bare
          autoFocus
          onDismiss={dismiss}
          role="dialog"
          aria-label="选择钉钉会话模型和思考强度"
          tabIndex={-1}
          className="composer-model-menu border border-line shadow-menu"
        >
          <div>
            <label className="composer-model-search">
              <Search strokeWidth={1.75} />
              <input
                autoFocus
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder="搜索模型"
              />
            </label>
          </div>
          <div className="composer-model-groups">
            {showFollowDefault ? (
              <section className="composer-model-group">
                <button
                  type="button"
                  className={`composer-model-row ${!provider ? "active" : ""}`}
                  aria-pressed={!provider}
                  onClick={selectFollowDefault}
                >
                  <span className="composer-model-row-copy">
                    <strong>{defaultLabel}</strong>
                    <small>{defaultDescription}</small>
                  </span>
                  {!provider ? <Check className="composer-model-check" strokeWidth={1.75} /> : null}
                </button>
              </section>
            ) : null}
            {groups.map((group) => (
              <section className="composer-model-group" key={group.provider}>
                <h3>
                  {group.label}
                  <span className="composer-model-group-count">{group.items.length}</span>
                </h3>
                {group.items.map((item) => {
                  const active = provider === item.provider && modelId === item.id;
                  return (
                    <button
                      key={`${item.provider}/${item.id}`}
                      type="button"
                      className={`composer-model-row ${active ? "active" : ""}`}
                      aria-pressed={active}
                      onClick={() => selectModel(item)}
                    >
                      <ModelLogo modelId={item.id} size={15} />
                      <span className="composer-model-row-copy">
                        <strong>{formatModelName(item.id, item.name)}</strong>
                        {item.contextWindow > 0 ? <small>{compactNumber.format(item.contextWindow)} context window</small> : null}
                      </span>
                      {active ? <Check className="composer-model-check" strokeWidth={1.75} /> : null}
                    </button>
                  );
                })}
              </section>
            ))}
            {groups.length === 0 && !showFollowDefault ? (
              <p className={`composer-model-empty ${error ? "composer-model-error" : ""}`}>
                {search.trim()
                  ? `未找到“${search.trim()}”`
                  : error
                    ? "读取模型端点失败"
                    : loading
                      ? "加载中…"
                      : "暂无可用模型"}
              </p>
            ) : null}
          </div>
          {selectedModel && showEffort ? (
            <div className="composer-effort-footer">
              <EffortSlider
                key={sliderKey}
                levels={effortLevels}
                value={activeEffort}
                onChange={selectEffort}
              />
            </div>
          ) : null}
        </Popover>
      ) : null}
    </>
  );
});
