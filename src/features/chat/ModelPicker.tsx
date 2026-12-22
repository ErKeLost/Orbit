import { memo, useMemo, useRef, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { isSessionBusy, useWorkspace, useWorkspaceStore } from "../../lib/store";
import { modelLabel } from "../../lib/model-meta";
import { clearDeferredThinkingLevel, connect, deferModel, deferThinkingLevel, expectModel, openWorkspaceConnection, pendingModel, pendingThinkingLevel, persistDefaultModel, primeConnectionSnapshot, refresh, report, request, settleModel } from "../../lib/rpc";
import { normalizeProjectPath } from "../../lib/projects";
import { useShell } from "../shell/shellStore";
import { rememberThinkingLevel, useRecalledModel } from "../../lib/last-model";
import { rememberCatalog, useRecalledCatalog } from "../../lib/model-catalog";
import { clampThinkingLevel, recallThinkingLevels, rememberThinkingLevels, supportedThinkingLevels, type ThinkingLevel } from "../../lib/thinking-levels";
import { sameModel, type Model, type RpcSessionState } from "../../lib/protocol";
import { Popover } from "../../shared/ui/Popover";
import { Check, ChevronDown, Search } from "../../shared/ui/icons";
import { ModelLogo } from "../../components/ModelMeta";
import { EffortSlider } from "../../components/chat/EffortSlider";
import { effortLabel } from "../../components/chat/effort-slider-model";
import { useSessionTarget } from "../shell/use-session-target";

type EffortLevels = { levels: ThinkingLevel[] };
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
  const connection = useWorkspace((state) => state.connection);
  const connectionError = useWorkspace((state) => state.error);
  const runtimeTarget = useWorkspace((state) => state.runtimeTarget);
  const online = connection === "online";
  const sessionBusy = useWorkspace(isSessionBusy);
  const canDeferEffort = runtimeTarget !== "mobile";
  const state = useWorkspace((workspace) => workspace.state);
  const current = state?.model;
  // Pi 进程冷启动到 `get_state` 回来要几百毫秒到一两秒。这之前 chip 先画：用户刚选的（待 Pi 确认）优先，
  // 其次上一次记住的那个（见 `lib/last-model.ts`）；真实状态一到就换上。
  // 在线却没有模型不算预览：那是 Pi 真的没报告模型。
  const pending = current ? undefined : pendingModel(target);
  const remembered = useRecalledModel();
  const recalled = !current && !online ? remembered : null;
  const shown = current ?? pending ?? recalled;
  // 目录同理（见 `lib/model-catalog.ts`）：Pi 还没起来就先摆出上一份，后台预热拿到目录后立刻响应。
  const recalledModels = useRecalledCatalog();
  const recalledCatalog = useMemo(
    () => (recalledModels ? { models: recalledModels } : undefined),
    [recalledModels],
  );
  const button = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  // 在线切模型往返期间（`set_model` 还没落定）：暂存新模型的完整元数据，既不让
  // `get_available_thinking_levels` 抢跑撞上旧模型，又能立刻按新模型展示 Effort 档位。
  const [switchingTo, setSwitchingTo] = useState<Model | null>(null);
  // 离线空面（还没起 Pi）点选模型或调节 Effort 时只改 pending 缓存，不会触发 store 更新；
  // 这里加一针让 chip 和滑块立刻换到刚选的那个。
  const [, setChoiceRevision] = useState(0);
  const models = useQuery({
    queryKey: ["pi", "models", project, target],
    queryFn: async () => {
      const result = await request<{ models: Model[] }>({ type: "get_available_models" }, 30000, target);
      rememberCatalog(result.models);
      return result;
    },
    enabled: online,
    staleTime: 5 * 60_000,
    placeholderData: recalledCatalog,
  });
  const levels = useQuery({
    queryKey: ["pi", "levels", ...modelIdentity(current)],
    enabled: online && !!current && !switchingTo,
    staleTime: 5 * 60_000,
    queryFn: async () => {
      const result = await request<EffortLevels>({ type: "get_available_thinking_levels" }, 30000, target);
      if (current && result?.levels?.length) rememberThinkingLevels(current, result.levels);
      return result;
    },
  });
  const changingLevel = useMutation({
    mutationFn: async (level: ThinkingLevel) => {
      clearDeferredThinkingLevel(target);
      await request({ type: "set_thinking_level", level }, 30000, target);
      const next = await refresh(target);
      if (next.thinkingLevel !== level) {
        throw new Error(`当前模型不支持 ${effortLabel(level)}，已保持 ${effortLabel(next.thinkingLevel)}`);
      }
    },
    onError: (error) => report(new Error(`切换思考强度失败：${error.message}`)),
  });
  const allModels = models.data?.models ?? emptyModels;
  // 刚选的或离线记住的模型：从缓存目录补齐 `reasoning` / `thinkingLevelMap`，
  // 这样 Pi 还没起、甚至懒启动空标签页下也能 0ms 画出准确的 Effort 档位。
  const catalogMatch = useMemo(
    () => (shown ? allModels.find((model) => sameModel(shown, model)) : undefined),
    [allModels, shown],
  );
  const effectiveModel = switchingTo ?? (current ? (catalogMatch && !current.thinkingLevelMap ? { ...catalogMatch, ...current } : current) : catalogMatch ?? (recalled ? { ...recalled, reasoning: recalled.reasoning ?? false } : undefined));
  const shownName = switchingTo?.name ?? current?.name ?? catalogMatch?.name ?? recalled?.name;
  // 没有 `state` 时按 chip 上画的那个模型分组：菜单一打开就是同一个 provider 的模型，和在线时一样。
  const activeProvider = shown?.provider ?? state?.model?.provider;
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
    if (isSessionBusy(live)) return;
    dismiss();
    if (live.connection !== "online") {
      // Pi 还没起来（或刚断、马上重连）：先记下用户要的，chip 立刻就是它；
      // 连接一上线由 `applyDeferredModel` 推给 Pi，再写默认模型。
      deferModel(target, { provider: model.provider, id: model.id });
      setChoiceRevision((value) => value + 1);
      return;
    }
    const previous = live.state;
    setSwitchingTo(model);
    expectModel(target, { provider: model.provider, id: model.id });
    try {
      await request({ type: "set_model", provider: model.provider, modelId: model.id }, 30000, target);
      const next = await request<RpcSessionState>({ type: "get_state" }, 30000, target);
      settleModel(target, next);
      if (next.model?.provider !== model.provider || next.model.id !== model.id) {
        report(new Error("切换模型失败，请重试"));
        return;
      }
    } catch (error) {
      settleModel(target, previous ?? undefined);
      report(error);
      return;
    } finally {
      setSwitchingTo(null);
    }
    try {
      await persistDefaultModel(model.provider, model.id);
    } catch (error) {
      report(error);
    }
  }

  const label = shown ? composerModelLabel(shown.id, shownName) : models.isLoading ? "加载中…" : "选择模型";
  // 档位优先用 Pi 本次权威返回；未返回前（离线新标签 / 启动中 / 刚切模型）直接用
  // 持久化缓存或按 `model.reasoning` + `thinkingLevelMap` 与 Pi 同口径本地推导，0ms 即时显示。
  const liveLevels = !switchingTo && online && current ? levels.data?.levels : undefined;
  const fallbackLevels = useMemo(
    () => recallThinkingLevels(effectiveModel) ?? supportedThinkingLevels(effectiveModel),
    [effectiveModel],
  );
  const namedLevels = liveLevels ?? fallbackLevels;
  const showEffort = namedLevels.some(level => level !== "off") || (namedLevels.length > 0 && Boolean(effectiveModel?.reasoning));
  const deferredLevel = pendingThinkingLevel(target);
  const rawThinkingLevel = online && current && !switchingTo
    ? (deferredLevel ?? state?.thinkingLevel)
    : (deferredLevel ?? state?.thinkingLevel ?? recalled?.thinkingLevel);
  const activeThinkingLevel = clampThinkingLevel(namedLevels, rawThinkingLevel);
  const effortDisabled = sessionBusy || changingLevel.isPending || (!online && !canDeferEffort);
  // 已有即时推导/缓存档位时不再展示“正在读取”占位文案。
  const effortStatus = !showEffort && online && levels.isLoading ? "加载中…" : null;
  const sliderKey = `${effectiveModel?.provider ?? ""}/${effectiveModel?.id ?? ""}/${namedLevels.join(",")}/${changingLevel.isError}`;

  function chooseThinkingLevel(level: ThinkingLevel) {
    const live = workspace.getState();
    if (effortDisabled || isSessionBusy(live)) return;
    if (live.connection !== "online") {
      deferThinkingLevel(target, level);
      rememberThinkingLevel(level);
      setChoiceRevision((value) => value + 1);
      return;
    }
    changingLevel.mutate(level);
  }

  function reconnectForCatalog() {
    if (runtimeTarget !== "desktop" || !project) return;
    const live = workspace.getState();
    if (live.connection !== "offline") return;
    const hashAt = target.indexOf("#");
    const placeholder = hashAt > 0 && normalizeProjectPath(target.slice(0, hashAt)) === normalizeProjectPath(project);
    if (placeholder) {
      void openWorkspaceConnection(project, target, { keepTranscript: true }).catch(report);
      return;
    }
    const shell = useShell.getState();
    const active = shell.workspaces.find((item) => item.id === shell.activeWorkspaceId);
    if (active && !active.connectionId && normalizeProjectPath(active.cwd) === normalizeProjectPath(project)) {
      const bound = `${project}#${crypto.randomUUID()}`;
      shell.bindWorkspaceConnection(active.id, bound);
      primeConnectionSnapshot(bound);
      void openWorkspaceConnection(project, bound, { keepTranscript: true }).catch(report);
      return;
    }
    void connect(project, live.workspaceMode, { restoreLast: false }).catch(report);
  }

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
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => {
          if (open) {
            dismiss();
            return;
          }
          // A catalog fetched while the worker was still starting (or across a
          // reconnect) stays failed until something asks again; the menu is the
          // one place the user can ask. `refetch` 不看 enabled，离线时别往 Pi 发请求。
          if (online && (models.isError || allModels.length === 0)) void models.refetch();
          if (online && levels.isError) void levels.refetch();
          // 异常断开或首次挂载尚未建连且无目录缓存时，静默触发重连，不向用户暴露「启动 Pi」。
          if (!online && allModels.length === 0) reconnectForCatalog();
          setOpen(true);
        }}
        className="flex h-7 shrink-0 items-center gap-1.5 rounded-full px-2 text-ink-1 transition-colors disabled:opacity-40"
      >
        {shown ? <ModelLogo modelId={shown.id} size={15} /> : null}
        <span className="whitespace-nowrap text-xs font-medium">{label}</span>
        {showEffort ? <span className="shrink-0 text-xs text-ink-3">{effortLabel(activeThinkingLevel)}</span> : null}
        <ChevronDown className={`size-3 shrink-0 text-ink-3 transition-transform ${open ? "rotate-180" : ""}`} strokeWidth={1.75} />
      </button>
      {open ? (
        <Popover
          anchor={button}
          side="top"
          align="start"
          width={280}
          maxHeight={470}
          bare
          autoFocus
          onDismiss={dismiss}
          role="dialog"
          aria-label="选择模型和思考强度"
          tabIndex={-1}
          className="composer-model-menu border border-line shadow-menu"
        >
          <div>
            <label className="composer-model-search">
              <Search strokeWidth={1.75} />
              <input autoFocus value={search} onChange={(event) => setSearch(event.target.value)} placeholder="搜索模型" />
            </label>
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
                    active={shown?.provider === model.provider && shown.id === model.id}
                    disabled={sessionBusy}
                    onSelect={() => void chooseModel(model)}
                  />
                ))}
              </section>
            ))}
            {groups.length === 0 ? (
              <p className={`composer-model-empty ${models.isError || (connection === "offline" && connectionError) ? "composer-model-error" : ""}`}>
                {search.trim()
                  ? `未找到“${search.trim()}”`
                  : !online
                    ? connection === "offline" && connectionError
                      ? "加载失败"
                      : "加载中…"
                    : models.isError
                      ? "加载失败"
                      : models.isFetching
                        ? "加载中…"
                        : "暂无可用模型"}
                {!search.trim() && connection === "offline" && connectionError && runtimeTarget === "desktop" && project ? (
                  <button type="button" className="composer-model-retry" onClick={reconnectForCatalog}>重试</button>
                ) : null}
                {!search.trim() && online && (models.isError || allModels.length === 0) ? (
                  <button type="button" className="composer-model-retry" onClick={() => void models.refetch()}>重试</button>
                ) : null}
              </p>
            ) : null}
          </div>
          {effectiveModel && (showEffort || effortStatus || levels.error) ? (
            <div className="composer-effort-footer">
              {effortStatus ? <p role="status" className="text-2xs text-ink-3">{effortStatus}</p> : null}
              {showEffort ? (
                <EffortSlider
                  key={sliderKey}
                  levels={namedLevels}
                  value={activeThinkingLevel}
                  disabled={effortDisabled}
                  onChange={chooseThinkingLevel}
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
