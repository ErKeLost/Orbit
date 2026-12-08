import { memo, useMemo, useRef, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { isSessionBusy, useWorkspace, useWorkspaceStore } from "../../lib/store";
import { modelLabel } from "../../lib/model-meta";
import { expectModel, persistDefaultModel, refresh, report, request, settleModel } from "../../lib/rpc";
import { recallModel } from "../../lib/last-model";
import type { Model, RpcSessionState } from "../../lib/protocol";
import { Popover } from "../../shared/ui/Popover";
import { Check, ChevronDown, Search } from "../../shared/ui/icons";
import { ModelLogo } from "../../components/ModelMeta";
import { EffortSlider } from "../../components/chat/EffortSlider";
import { effortLabel } from "../../components/chat/effort-slider-model";
import { useSessionTarget } from "../shell/use-session-target";

type ThinkingLevel = NonNullable<RpcSessionState["thinkingLevel"]>;
type EffortLevels = { levels: ThinkingLevel[] };
const emptyLevels: ThinkingLevel[] = [];
const modelIdentity = (model?: Model) => [model?.provider, model?.id, model?.api, model?.baseUrl];

const compactNumber = new Intl.NumberFormat("en-US", { maximumFractionDigits: 1, notation: "compact" });
const emptyModels: Model[] = [];

function composerModelLabel(id: string, fallback?: string) {
  return modelLabel(id, fallback).replace(/^gpt-/i, "GPT-").replace(/[_]+/g, " ");
}

function ModelRow({ model, active, disabled, onSelect }: { model: Model; active: boolean; disabled: boolean; onSelect: () => void }) {
  return (
    <button type="button" className={`composer-model-row ${active ? "active" : ""}`} aria-pressed={active} disabled={disabled} onClick={onSelect}>
      <ModelLogo modelId={model.id} size={15} />
      <span className="composer-model-row-copy">
        <strong>{composerModelLabel(model.id, model.name)}</strong>
        {model.contextWindow > 0 && <small>{compactNumber.format(model.contextWindow)} context window</small>}
      </span>
      {active && <Check className="composer-model-check" strokeWidth={1.75} />}
    </button>
  );
}

/**
 * The model / provider / effort menu keeps Orbit's own dropdown: the grouped
 * model list with search and the styled EffortSlider footer. Only the trigger
 * and the popover frame follow Orbit.
 */
function ModelPickerImpl() {
  const project = useWorkspace((state) => state.cwd);
  // 模型切换必须发到**这个面板自己的连接**：同一个项目可以有好几条会话连接，
  // 只用 cwd 会被 `route(cwd)` 解析成 projectActive[cwd]（可能是后台那条），
  // 结果前台面板的模型没变——就是那个「点了没反应」。
  const target = useSessionTarget();
  const workspace = useWorkspaceStore();
  const online = useWorkspace((state) => state.connection === "online");
  const sessionBusy = useWorkspace(isSessionBusy);
  const locked = !online || sessionBusy;
  const state = useWorkspace((workspace) => workspace.state);
  const current = state?.model;
  // Pi 进程冷启动到 `get_state` 回来要一两秒，这之前先把上一次的模型画出来（见 `lib/last-model.ts`），
  // 真实状态一到就换上。在线却没有模型不算预览：那是 Pi 真的没报告模型。
  const preview = !current && !online ? recallModel() : null;
  const shown = current ?? preview;
  const button = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const models = useQuery({
    queryKey: ["pi", "models", project, target],
    queryFn: () => request<{ models: Model[] }>({ type: "get_available_models" }, 30000, target),
    enabled: online,
  });
  const levels = useQuery({
    queryKey: ["pi", "levels", project, target, state?.sessionId, ...modelIdentity(current)],
    enabled: online && !!current,
    queryFn: () => request<EffortLevels>({ type: "get_available_thinking_levels" }, 30000, target),
  });
  const changingLevel = useMutation({
    mutationFn: async (level: ThinkingLevel) => {
      await request({ type: "set_thinking_level", level }, 30000, target);
      const next = await refresh(target);
      if (next.thinkingLevel !== level) {
        throw new Error(`Pi 未接受 ${effortLabel(level)}，当前档位为 ${effortLabel(next.thinkingLevel)}`);
      }
    },
    onError: (error) => report(new Error(`设置 Effort 失败：${error.message}`)),
  });
  const allModels = models.data?.models ?? emptyModels;
  const activeProvider = state?.model?.provider;
  const providerModels = useMemo(
    () => (activeProvider ? allModels.filter((model) => model.provider === activeProvider) : emptyModels),
    [activeProvider, allModels],
  );
  const groups = useMemo(() => {
    const query = search.trim().toLowerCase();
    // Searching spans every provider; without a query we stay in the active one.
    // When there is no active provider at all — a worker that reported no model
    // (Pi's `get_state.model` is optional) or a model this catalog never listed —
    // filtering by it would show an empty menu and read as 「模型加载不出来」.
    // The catalog is still the right answer there: list everything.
    const pool = query || providerModels.length === 0 ? allModels : providerModels;
    const visible = pool.filter((model) => !query || `${model.name ?? ""} ${model.id} ${model.provider}`.toLowerCase().includes(query));
    const byProvider = new Map<string, Model[]>();
    for (const model of visible) byProvider.set(model.provider, [...(byProvider.get(model.provider) ?? []), model]);
    return [...byProvider.entries()].map(([family, items]) => ({ family, items }));
  }, [allModels, providerModels, search]);
  const dismiss = () => {
    setOpen(false);
    setSearch("");
  };

  async function chooseModel(model: Model) {
    const live = workspace.getState();
    if (live.connection !== "online" || isSessionBusy(live)) return;
    dismiss();
    const previous = live.state;
    expectModel(target, { provider: model.provider, id: model.id });
    try {
      await request({ type: "set_model", provider: model.provider, modelId: model.id }, 30000, target);
      const next = await request<RpcSessionState>({ type: "get_state" }, 30000, target);
      settleModel(target, next);
      if (next.model?.provider !== model.provider || next.model.id !== model.id) {
        report(new Error("Pi 没有确认模型切换"));
        return;
      }
    } catch (error) {
      settleModel(target, previous ?? undefined);
      report(error);
      return;
    }
    try {
      await persistDefaultModel(model.provider, model.id);
    } catch (error) {
      report(error);
    }
  }

  const label = shown ? composerModelLabel(shown.id, shown.name) : models.isLoading ? "Loading…" : "选择模型";
  const namedLevels = levels.data?.levels ?? emptyLevels;
  const showEffort = namedLevels.some(level => level !== "off") || (namedLevels.length > 0 && current?.reasoning);
  // 预览期间档位表还没回来：按上次记住的「推理模型 + 档位」先把 Effort 标签画上，免得在线后宽度再跳一下。
  const previewEffort = !current && preview?.reasoning ? preview.thinkingLevel : undefined;
  const effortDisabled = locked || changingLevel.isPending;
  const effortStatus = levels.isLoading ? "正在从 Pi 读取 Effort 档位…" : null;

  return (
    <>
      <button
        ref={button}
        type="button"
        data-model-control
        title={shown ? `${shown.provider} · ${shown.id}` : "选择模型"}
        aria-label="选择模型和思考强度"
        aria-expanded={open}
        aria-haspopup="dialog"
        disabled={!online}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => {
          if (open) {
            dismiss();
            return;
          }
          // A catalog fetched while the worker was still starting (or across a
          // reconnect) stays failed until something asks again; the menu is the
          // one place the user can ask.
          if (models.isError || allModels.length === 0) void models.refetch();
          // `refetch` 不看 enabled，离线时别往 Pi 发请求。
          if (online && levels.isError) void levels.refetch();
          setOpen(true);
        }}
        className={`flex h-6.5 shrink-0 items-center gap-1 rounded-md px-1.5 disabled:opacity-40 ${
          open ? "bg-selection text-ink-1" : "bg-selection text-ink-1 hover:bg-selection-hover"
        }`}
      >
        {shown ? <ModelLogo modelId={shown.id} size={16} /> : null}
        <span className="whitespace-nowrap text-2xs">{label}</span>
        {showEffort ? <span className="shrink-0 text-2xs text-ink-3">{effortLabel(state?.thinkingLevel)}</span> : null}
        {!showEffort && previewEffort ? <span className="shrink-0 text-2xs text-ink-3">{effortLabel(previewEffort)}</span> : null}
        <ChevronDown className={`size-3 shrink-0 text-ink-3 ${open ? "rotate-180" : ""}`} strokeWidth={1.75} />
      </button>
      {open ? (
        <Popover
          anchor={button}
          side="top"
          align="start"
          width={280}
          maxHeight={470}
          autoFocus
          onDismiss={dismiss}
          role="dialog"
          aria-label="选择模型和思考强度"
          tabIndex={-1}
          className="composer-model-menu"
        >
          <div>
            <label className="composer-model-search">
              <Search strokeWidth={1.75} />
              <input autoFocus value={search} onChange={(event) => setSearch(event.target.value)} placeholder="搜索模型" />
            </label>
            {sessionBusy ? <p role="status" className="px-3 pb-2 text-2xs text-ink-3">会话运行中，暂不可切换模型或调整思考强度</p> : null}
          </div>
          <div className="composer-model-groups">
            {groups.map((group) => (
              <section className="composer-model-group" key={group.family}>
                <h3>
                  {group.family}
                  <span className="composer-model-group-count">{group.items.length}</span>
                </h3>
                {group.items.map((model) => (
                  <ModelRow
                    key={`${model.provider}/${model.id}`}
                    model={model}
                    active={state?.model?.provider === model.provider && state.model.id === model.id}
                    disabled={locked}
                    onSelect={() => void chooseModel(model)}
                  />
                ))}
              </section>
            ))}
            {groups.length === 0 ? (
              <p className={`composer-model-empty ${models.isError ? "composer-model-error" : ""}`}>
                {search.trim()
                  ? `没有匹配“${search.trim()}”的模型`
                  : models.isError
                    ? `模型目录没有取到：${models.error instanceof Error ? models.error.message : String(models.error)}`
                    : models.isFetching
                      ? "正在从 Pi 读取模型目录…"
                      : "Pi 还没有报告任何可用模型"}
                {!search.trim() && (models.isError || allModels.length === 0) ? (
                  <button type="button" className="composer-model-retry" onClick={() => void models.refetch()}>重试</button>
                ) : null}
              </p>
            ) : null}
          </div>
          {current && (showEffort || effortStatus || levels.error) ? (
            <div className="composer-effort-footer">
              {effortStatus ? <p role="status" className="text-2xs text-ink-3">{effortStatus}</p> : null}
              {showEffort ? (
                <EffortSlider
                  key={`${current.provider}/${current.id}/${namedLevels.join(",")}/${changingLevel.isError}`}
                  levels={namedLevels}
                  value={state?.thinkingLevel}
                  disabled={effortDisabled}
                  onChange={(level) => {
                    const live = workspace.getState();
                    if (!effortDisabled && !isSessionBusy(live) && live.connection === "online") changingLevel.mutate(level);
                  }}
                />
              ) : null}
              {levels.error ? <p role="alert" className="composer-model-error mt-1 text-2xs">{levels.error.message}</p> : null}
            </div>
          ) : null}
        </Popover>
      ) : null}
    </>
  );
}

export const ModelPicker = memo(ModelPickerImpl);
