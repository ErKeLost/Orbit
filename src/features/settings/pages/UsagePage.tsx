import { useMemo, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  Activity,
  ArrowDownToLine,
  CalendarDays,
  ChevronRight,
  CircleDollarSign,
  Coins,
  Flame,
  FolderGit2,
  GitBranch,
  Layers,
  Minimize2,
  MessagesSquare,
} from "lucide-react";
import { Notice, Skeleton } from "../../../shared/ui/controls";
import { invoke } from "../../../lib/native";
import { ProviderMark } from "../../../components/ProviderLogo";
import { aliasProviderId } from "../../../components/providerIdentity";
import { ModelLogo } from "../../../components/ModelMeta";

type Totals = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
  cost: number;
  requests: number;
};

type Ranked = Totals & { key: string };
type SeriesPoint = Totals & { day: string };
type ProviderSeriesPoint = SeriesPoint & { provider: string };

type UsageReport = {
  days: number;
  totals: Totals;
  cacheReadShare: number;
  series: SeriesPoint[];
  /** 按天 × provider 的切片。旧版本后端没有这个字段，界面会自动退回整根柱子。 */
  seriesProviders?: ProviderSeriesPoint[];
  providers?: Ranked[];
  models: Ranked[];
  projects: Ranked[];
  kinds: Ranked[];
  sessions: number;
  forked: number;
  files: number;
  root: string;
};

type SessionUsage = {
  path: string;
  name: string;
  cwd: string;
  day: string;
  forked: boolean;
  totals: Totals;
};

type Metric = "cost" | "total" | "requests";

const RANGES = [
  { days: 7, label: "7 天" },
  { days: 30, label: "30 天" },
  { days: 90, label: "90 天" },
  { days: 0, label: "全部" },
] as const;

const METRICS = [
  { id: "cost", label: "费用" },
  { id: "total", label: "Token" },
  { id: "requests", label: "请求" },
] as const;

const KIND_META: Record<string, { label: string; icon: typeof Activity }> = {
  message: { label: "对话回答", icon: MessagesSquare },
  cache_warm: { label: "缓存预热", icon: Flame },
  compaction: { label: "上下文压缩", icon: Minimize2 },
  branch_summary: { label: "分支摘要", icon: GitBranch },
  usage: { label: "其他统计", icon: Activity },
};

/** 渠道显示名。有品牌标记的 id 走归一后的键去查表，其余按分隔符拆词。 */
const PROVIDER_LABELS: Record<string, string> = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  google: "Google",
  azure: "Azure",
  bedrock: "Amazon Bedrock",
  // `githubcopilot` 是 `resolveProviderIcon` 剥掉连字符后的键；两个都留，直接查表也对。
  "github-copilot": "GitHub Copilot",
  githubcopilot: "GitHub Copilot",
  opencode: "OpenCode",
  radius: "Radius",
  deepseek: "DeepSeek",
  xai: "xAI",
  zhipu: "智谱",
  zai: "Z.ai",
  bailian: "阿里百炼",
  siliconcloud: "硅基流动",
  // 归一后的键（连字符 / 点已剥掉）。
  alibabadashscope: "阿里百炼",
  dashscope: "阿里百炼",
  zhipuai: "智谱",
  zaicodingcn: "Z.ai",
  moonshotai: "Moonshot",
  kimi: "Moonshot",
  deepseekapi: "DeepSeek",
  openaiapi: "OpenAI",
  googleai: "Google",
  openrouterai: "OpenRouter",
  moonshot: "Moonshot",
  openrouter: "OpenRouter",
  vercel: "Vercel",
  volcengine: "火山引擎",
  doubao: "豆包",
  qwen: "通义千问",
  minimax: "MiniMax",
  mistral: "Mistral",
  groq: "Groq",
  cerebras: "Cerebras",
  together: "Together",
  deepinfra: "DeepInfra",
  fireworks: "Fireworks",
  nvidia: "NVIDIA",
  cohere: "Cohere",
  ollama: "Ollama",
  perplexity: "Perplexity",
  cloudflare: "Cloudflare",
  dcloud: "DCloud",
};

/** 图表的渠道配色：第一条是主题强调色，后面几条是同一明度带的邻居色。 */
const CHART_COLORS = [
  "var(--accent)",
  "#2fa89b",
  "#dfa03a",
  "#9a7ce0",
  "#dd7189",
  "#7b8b9e",
  "#4aa3d6",
  "#d4895c",
];

const REST_COLOR = "color-mix(in srgb, var(--ink-3) 45%, transparent)";

function tokens(value: number): string {
  if (value >= 1_000_000_000) return `${(value / 1_000_000_000).toFixed(2)}B`;
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(value >= 100_000_000 ? 0 : 1)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(value >= 100_000 ? 0 : 1)}k`;
  return Math.round(value).toLocaleString();
}

function money(value: number): string {
  if (!value) return "$0";
  if (value < 0.01) return `$${value.toFixed(4)}`;
  if (value >= 1000) return `$${value.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  return `$${value.toFixed(2)}`;
}

function percent(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "0%";
  if (value < 0.001) return "<0.1%";
  return `${(value * 100).toFixed(value >= 0.995 ? 0 : 1)}%`;
}

/** 坐标轴刻度要短：`$0.0001` 会把 12px 宽的轴撑爆。 */
function axisValue(value: number, metric: Metric): string {
  if (metric === "cost") {
    if (!value) return "$0";
    if (value >= 1000) return `$${(value / 1000).toFixed(1)}k`;
    if (value >= 10) return `$${value.toFixed(1).replace(/\.0$/, "")}`;
    if (value >= 1) return `$${value.toFixed(1)}`;
    return `$${value.toFixed(2)}`;
  }
  if (metric === "total") return tokens(value);
  return Math.round(value).toLocaleString();
}

function readable(value: number, metric: Metric): string {
  if (metric === "cost") return money(value);
  if (metric === "total") return `${tokens(value)} token`;
  return `${Math.round(value).toLocaleString()} 次请求`;
}

function shortDay(day: string): string {
  return day.length >= 10 ? day.slice(5, 10) : day;
}

function splitModelKey(key: string): { provider: string; model: string } {
  const idx = key.indexOf("/");
  if (idx <= 0) return { provider: "", model: key };
  return { provider: key.slice(0, idx), model: key.slice(idx + 1) };
}

function splitProjectPath(path: string): { name: string; full: string } {
  const cleaned = path.replace(/[\\/]+$/, "");
  if (!cleaned) return { name: path || "未记录目录", full: "" };
  const parts = cleaned.split(/[\\/]/);
  const name = parts[parts.length - 1] || cleaned;
  return { name, full: cleaned };
}

function isUnknownProvider(id: string): boolean {
  return !id || id === "unknown";
}

function prettifyProvider(id: string): string {
  if (isUnknownProvider(id)) return "未标注渠道";
  const lower = id.toLowerCase();
  // 和品牌标记用同一套别名表：`kimi` → `moonshot`、`zai-coding-cn` → `zhipu`，都能对上显示名。
  const canonical = aliasProviderId(lower);
  const known = PROVIDER_LABELS[canonical] ?? PROVIDER_LABELS[lower];
  if (known) return known;
  return id
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((word) => (/^[a-z]{1,3}\d*$/i.test(word) && word.length <= 3 ? word.toUpperCase() : word[0].toUpperCase() + word.slice(1)))
    .join(" ");
}

/**
 * 坐标轴顶刻度：1 / 1.5 / 2 / 2.5 / 3 / 4 / 5 / 6 / 8 × 10^n。阶梯够密，峰值不会被
 * 抬得太离谱（130 → 150，而不是翻到 200），刻度又仍然是读得懂的整数。
 */
function niceMax(value: number): number {
  if (!(value > 0)) return 1;
  const exponent = Math.floor(Math.log10(value));
  const base = 10 ** exponent;
  for (const step of [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8]) {
    if (value <= step * base) return step * base;
  }
  return 10 * base;
}

function isoDay(epochMs: number): string {
  return new Date(epochMs).toISOString().slice(0, 10);
}

/** 补齐没有记录的日子：30 天的图不该只画有数据的那 20 根柱子。 */
function buildAxis(series: SeriesPoint[], days: number): string[] {
  if (series.length === 0) return [];
  const last = series.reduce((max, point) => (point.day > max ? point.day : max), series[0].day);
  const first = series.reduce((min, point) => (point.day < min ? point.day : min), series[0].day);
  const span = Math.round((Date.parse(`${last}T00:00:00Z`) - Date.parse(`${first}T00:00:00Z`)) / 86_400_000) + 1;
  const width = days > 0 ? days : span <= 120 ? span : 0;
  if (!width || width < span) return series.map((point) => point.day).sort();
  const end = Date.parse(`${last}T00:00:00Z`);
  return Array.from({ length: width }, (_, index) => isoDay(end - (width - 1 - index) * 86_400_000));
}

const metricOf = (totals: Totals, metric: Metric) =>
  metric === "cost" ? totals.cost : metric === "total" ? totals.total : totals.requests;

/**
 * 跨会话用量看板。
 *
 * 单会话只能看到上下文构成（`contextBreakdown`），费用和缓存收益散在每条 assistant
 * usage 里。这里按天 / 渠道 / 模型 / 项目聚合，`cacheWarming` 到底有没有用第一次有了数字。
 */
export function UsagePage({ initialDays = 30 }: { initialDays?: number } = {}) {
  const [days, setDays] = useState<number>(initialDays);
  const [metric, setMetric] = useState<Metric>("cost");
  const [hoveredDay, setHoveredDay] = useState<string | null>(null);
  // 悬停渠道（图例、环、列表）时，堆叠柱里对应的色段高亮、其余退到半透明。
  const [hoveredProvider, setHoveredProvider] = useState<string | null>(null);
  const [showAllModels, setShowAllModels] = useState(false);
  const [showAllProjects, setShowAllProjects] = useState(false);
  const [showUnpriced, setShowUnpriced] = useState(false);
  const [showUnpricedModels, setShowUnpricedModels] = useState(false);

  const report = useQuery({
    queryKey: ["usage-report", days],
    queryFn: () => invoke<UsageReport>("usage_report", { days }),
    staleTime: 30_000,
  });

  const sessions = useQuery({
    queryKey: ["usage-sessions"],
    queryFn: () => invoke<SessionUsage[]>("usage_sessions", { limit: 12 }),
    staleTime: 30_000,
  });

  const data = report.data;

  /** 后端给了 `providers` 就用它；旧后端按模型键的前缀现算一份。 */
  const providers = useMemo<Ranked[]>(() => {
    if (!data) return [];
    if (data.providers?.length) return data.providers;
    const merged = new Map<string, Totals>();
    for (const { key: modelKey, ...totals } of data.models) {
      const { provider } = splitModelKey(modelKey);
      const key = isUnknownProvider(provider) ? "unknown" : provider;
      const current = merged.get(key);
      if (!current) merged.set(key, totals);
      else {
        current.input += totals.input;
        current.output += totals.output;
        current.cacheRead += totals.cacheRead;
        current.cacheWrite += totals.cacheWrite;
        current.total += totals.total;
        current.cost += totals.cost;
        current.requests += totals.requests;
      }
    }
    // `totals` 里已经没有 `key`（上面解构掉了），渠道键不会被模型键覆盖。
    return [...merged.entries()].map(([key, totals]) => ({ key, ...totals })).sort((a, b) => b.cost - a.cost || b.total - a.total);
  }, [data]);

  const costBasis = (data?.totals.cost ?? 0) > 0;

  /** 算不了钱的渠道 / 模型：费用为 0 但有调用。它们不进环形图、不参与比例。 */
  const pricedProviders = useMemo(
    () => (costBasis ? providers.filter((row) => row.cost > 0) : providers),
    [providers, costBasis],
  );
  const unpricedProviders = useMemo(
    () => (costBasis ? providers.filter((row) => row.cost <= 0 && row.requests > 0) : []),
    [providers, costBasis],
  );
  const pricedModels = useMemo(
    () => (costBasis ? (data?.models ?? []).filter((row) => row.cost > 0) : data?.models ?? []),
    [data, costBasis],
  );
  const unpricedModels = useMemo(
    () => (costBasis ? (data?.models ?? []).filter((row) => row.cost <= 0 && row.requests > 0) : []),
    [data, costBasis],
  );

  const colorByProvider = useMemo(() => {
    const map = new Map<string, string>();
    // 计价的渠道先挑颜色，没定价的排在后面，不会把强调色从真正的消费大户手里抢走。
    [...pricedProviders, ...unpricedProviders].forEach((row, index) => {
      map.set(row.key, index < CHART_COLORS.length - 1 ? CHART_COLORS[index] : REST_COLOR);
    });
    return map;
  }, [pricedProviders, unpricedProviders]);

  /** 堆叠柱里每个渠道一根色带；前 7 个渠道单独成段，其余合成「其他」。 */
  const stackKeys = useMemo(() => {
    const keys = pricedProviders.map((row) => row.key);
    return keys.length > 8 ? [...keys.slice(0, 7), "rest"] : keys;
  }, [pricedProviders]);

  /** 每个渠道下的模型键，给渠道行写「N 模型」。 */
  const modelsOfProvider = useMemo(() => {
    const map = new Map<string, number>();
    for (const row of data?.models ?? []) {
      const { provider } = splitModelKey(row.key);
      const key = isUnknownProvider(provider) ? "unknown" : provider;
      map.set(key, (map.get(key) ?? 0) + 1);
    }
    return (provider: string) => map.get(provider) ?? 0;
  }, [data]);

  const axis = useMemo(() => (data ? buildAxis(data.series, data.days) : []), [data]);

  const dayTotals = useMemo(() => {
    const map = new Map<string, SeriesPoint>();
    for (const point of data?.series ?? []) map.set(point.day, point);
    return map;
  }, [data]);

  const dayStacks = useMemo(() => {
    const map = new Map<string, Map<string, Totals>>();
    for (const { day, provider, ...point } of data?.seriesProviders ?? []) {
      const byProvider = map.get(day) ?? new Map<string, Totals>();
      const key = stackKeys.includes(provider) ? provider : "rest";
      const current = byProvider.get(key);
      if (!current) byProvider.set(key, point);
      else {
        current.input += point.input;
        current.output += point.output;
        current.cacheRead += point.cacheRead;
        current.cacheWrite += point.cacheWrite;
        current.total += point.total;
        current.cost += point.cost;
        current.requests += point.requests;
      }
      map.set(day, byProvider);
    }
    return map;
  }, [data, stackKeys]);

  const values = useMemo(
    () => axis.map((day) => readableDay(dayTotals.get(day), metric)),
    [axis, dayTotals, metric],
  );

  const chart = useMemo(() => {
    const peak = values.reduce((max, value) => Math.max(max, value), 0);
    const max = niceMax(peak);
    const total = values.reduce((sum, value) => sum + value, 0);
    const activeDays = values.filter((value) => value > 0).length;
    return { peak, max, total, activeDays, avg: activeDays > 0 ? total / activeDays : 0 };
  }, [values]);

  const activeDay = hoveredDay ? (dayTotals.get(hoveredDay) ?? null) : null;

  const tokenBreakdown = useMemo(() => {
    if (!data) return [];
    const { cacheRead, input, output, cacheWrite } = data.totals;
    const sum = cacheRead + input + output + cacheWrite;
    if (sum <= 0) return [];
    return [
      { id: "cacheRead", label: "缓存读取", value: cacheRead, share: cacheRead / sum, color: "var(--accent)" },
      { id: "input", label: "新输入", value: input, share: input / sum, color: "color-mix(in srgb, var(--ink-1) 55%, transparent)" },
      { id: "output", label: "输出", value: output, share: output / sum, color: "var(--positive)" },
      { id: "cacheWrite", label: "缓存写入", value: cacheWrite, share: cacheWrite / sum, color: "var(--warning)" },
    ].filter((item) => item.value > 0);
  }, [data]);

  const activeDaysCount = chart.activeDays;
  const dailyAvgCost = activeDaysCount > 0 && data ? data.totals.cost / activeDaysCount : 0;

  const shareOf = (row: Totals) => {
    if (!data) return 0;
    if (costBasis) return row.cost / data.totals.cost;
    return data.totals.total > 0 ? row.total / data.totals.total : 0;
  };

  return (
    <div className="flex flex-col gap-7 pb-8">
      {/* 顶部控制栏：左侧统计范围摘要，右侧分段切换 */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2 text-xs text-ink-3">
          {data ? (
            <>
              <span className="tabular-nums">{data.sessions.toLocaleString()} 个会话</span>
              <Dot />
              <span className="tabular-nums">{data.files.toLocaleString()} 个文件</span>
              <Dot />
              <span className="tabular-nums">{activeDaysCount} 个活跃日</span>
            </>
          ) : (
            <span>跨会话聚合统计</span>
          )}
          {report.isFetching && data ? (
            <span className="ml-1 rounded-full bg-fill px-2 py-0.5 text-2xs text-ink-3">刷新中…</span>
          ) : null}
        </div>

        <Segmented
          label="统计时间范围"
          value={days}
          items={RANGES.map((range) => ({ id: range.days, label: range.label }))}
          onChange={(next) => {
            setHoveredDay(null);
            setDays(next);
          }}
        />
      </div>

      {report.error ? (
        <div className="rounded-xl border border-negative/30 bg-negative/5 px-4 py-3 text-xs text-negative">
          用量读取失败：{String(report.error)}
        </div>
      ) : null}

      {!data && report.isLoading ? <UsageSkeleton /> : null}

      {data ? (
        <>
          {/* 核心 KPI */}
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <MetricCard
              icon={<CircleDollarSign className="size-3.5" strokeWidth={1.9} />}
              label="总费用"
              value={money(data.totals.cost)}
              sub={`${data.totals.requests.toLocaleString()} 次请求${dailyAvgCost > 0 ? ` · 日均 ${money(dailyAvgCost)}` : ""}`}
              trend={
                <Sparkline
                  values={axis.map((day) => dayTotals.get(day)?.cost ?? 0)}
                  color="var(--accent)"
                />
              }
            />
            <MetricCard
              icon={<Layers className="size-3.5" strokeWidth={1.9} />}
              label="Token 总量"
              value={tokens(data.totals.total)}
              sub={`输出 ${tokens(data.totals.output)} · 新输入 ${tokens(data.totals.input)}`}
              trend={
                <Sparkline
                  values={axis.map((day) => dayTotals.get(day)?.total ?? 0)}
                  color="color-mix(in srgb, var(--ink-1) 45%, transparent)"
                />
              }
            />
            <MetricCard
              icon={<Coins className="size-3.5" strokeWidth={1.9} />}
              label="缓存读取占比"
              value={percent(data.cacheReadShare)}
              sub={`${tokens(data.totals.cacheRead)} token 命中缓存`}
              trend={<MiniBar share={data.cacheReadShare} color="var(--accent)" />}
            />
            <MetricCard
              icon={<ArrowDownToLine className="size-3.5" strokeWidth={1.9} />}
              label="缓存写入"
              value={tokens(data.totals.cacheWrite)}
              sub={
                data.totals.requests > 0
                  ? `每次请求平均写入 ${tokens(data.totals.cacheWrite / data.totals.requests)} token`
                  : "未记录写入"
              }
              trend={
                <Sparkline
                  values={axis.map((day) => dayTotals.get(day)?.cacheWrite ?? 0)}
                  color="var(--warning)"
                />
              }
            />
          </div>

          {/* 渠道费用 */}
          <SectionCard
            title="按渠道"
            description={
              costBasis
                ? "按费用降序。没配价格的渠道算不出钱，收在最后一行，不计入比例。"
                : "所选区间没有可计价的调用，这里改用 token 占比。"
            }
          >
            {providers.length ? (
              <div className="grid gap-5 p-4 md:grid-cols-[190px_1fr] md:items-center">
                <ProviderDonut
                  rows={pricedProviders}
                  shareOf={shareOf}
                  colorByProvider={colorByProvider}
                  label={costBasis ? "总费用" : "总 token"}
                  value={costBasis ? money(data.totals.cost) : tokens(data.totals.total)}
                  displayed={(row) => (costBasis ? money(row.cost) : tokens(row.total))}
                  hovered={hoveredProvider}
                  onHover={setHoveredProvider}
                />
                <div className="flex flex-col divide-y divide-line">
                  {pricedProviders.map((row) => (
                    <ProviderRow
                      key={row.key}
                      row={row}
                      share={shareOf(row)}
                      color={colorByProvider.get(row.key) ?? CHART_COLORS[0]}
                      models={modelsOfProvider(row.key)}
                      hovered={hoveredProvider === row.key}
                      onHover={setHoveredProvider}
                    />
                  ))}
                  {unpricedProviders.length ? (
                    <UnpricedRow
                      rows={unpricedProviders}
                      models={unpricedModels.length}
                      expanded={showUnpriced}
                      onToggle={() => setShowUnpriced((value) => !value)}
                    />
                  ) : null}
                </div>
              </div>
            ) : (
              <Notice>没有渠道记录。</Notice>
            )}
          </SectionCard>

          {/* 每日趋势 */}
          <SectionCard
            title="每日趋势"
            description={
              activeDay ? (
                <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-0.5 text-ink-2">
                  <span className="font-medium text-ink-1">{activeDay.day}</span>
                  <span className="tabular-nums">{money(activeDay.cost)}</span>
                  <Dot />
                  <span className="tabular-nums">{tokens(activeDay.total)} token</span>
                  <Dot />
                  <span className="tabular-nums">{activeDay.requests.toLocaleString()} 次请求</span>
                </span>
              ) : (
                <span className="tabular-nums">
                  峰值 {readable(chart.peak, metric)} · 活跃日均 {readable(Math.round(chart.avg), metric)}
                  {axis.length > activeDaysCount ? ` · ${axis.length - activeDaysCount} 天无调用` : ""}
                </span>
              )
            }
            action={<Segmented label="图表指标" value={metric} items={METRICS.map((item) => ({ id: item.id, label: item.label }))} onChange={setMetric} small />}
          >
            {data.series.length === 0 ? (
              <div className="p-4">
                <Notice>这个区间里还没有可统计的回答。费用来自 Pi 写入的 usage 字段，自定义模型没配价格时以 0 计。</Notice>
              </div>
            ) : (
              <>
                <div className="px-4 pt-4 pb-3">
                  <DailyChart
                    axis={axis}
                    dayTotals={dayTotals}
                    dayStacks={dayStacks}
                    stackKeys={stackKeys}
                    colorByProvider={colorByProvider}
                    metric={metric}
                    max={chart.max}
                    avg={chart.avg}
                    hoveredDay={hoveredDay}
                    onHover={setHoveredDay}
                    hoveredProvider={hoveredProvider}
                  />
                </div>
                <StackLegend
                  stackKeys={stackKeys}
                  colorByProvider={colorByProvider}
                  providers={providers}
                  hovered={hoveredProvider}
                  onHover={setHoveredProvider}
                />
              </>
            )}
          </SectionCard>

          {/* Token 构成 */}
          {tokenBreakdown.length > 0 ? (
            <SectionCard title="Token 构成" description="缓存读取吃掉大部分 prompt，就是缓存预热的收益。">
              <div className="px-4 py-3.5">
                <div className="flex h-2.5 w-full overflow-hidden rounded-full bg-fill">
                  {tokenBreakdown.map((seg) => (
                    <div
                      key={seg.id}
                      style={{ width: `${Math.max(seg.share * 100, 0.6)}%`, background: seg.color }}
                      title={`${seg.label}：${tokens(seg.value)}（${percent(seg.share)}）`}
                    />
                  ))}
                </div>
                <div className="mt-3 flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
                  <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-2xs">
                    {tokenBreakdown.map((seg) => (
                      <span key={seg.id} className="inline-flex items-center gap-1.5 tabular-nums">
                        <span className="size-2 rounded-full" style={{ background: seg.color }} />
                        <span className="text-ink-2">{seg.label}</span>
                        <span className="text-ink-1">{tokens(seg.value)}</span>
                        <span className="text-ink-3">({percent(seg.share)})</span>
                      </span>
                    ))}
                  </div>
                  <span className="text-2xs font-medium tabular-nums text-ink-2">合计 {money(data.totals.cost)}</span>
                </div>
              </div>
            </SectionCard>
          ) : null}

          {/* 按模型 */}
          <SectionCard
            title="按模型"
            description="按费用降序；没配价格的模型不计入比例，收在最后。"
            action={
              data.models.length > 8 && pricedModels.length > 8 ? (
                <button
                  type="button"
                  onClick={() => setShowAllModels((v) => !v)}
                  className="text-xs text-ink-3 transition-colors hover:text-ink-1"
                >
                  {showAllModels ? "收起" : `展开全部 (${pricedModels.length})`}
                </button>
              ) : null
            }
          >
            {data.models.length ? (
              <div className="divide-y divide-line">
                {(showAllModels ? pricedModels : pricedModels.slice(0, 8)).map((row) => {
                  const { provider, model } = splitModelKey(row.key);
                  const color = colorByProvider.get(isUnknownProvider(provider) ? "unknown" : provider) ?? CHART_COLORS[0];
                  return (
                    <RankedRow
                      key={row.key}
                      leading={<ModelLogo modelId={model} size={16} />}
                      title={<span className="truncate font-mono text-xs font-medium text-ink-1" title={row.key}>{model}</span>}
                      chip={
                        provider ? (
                          <span className="inline-flex shrink-0 items-center gap-1.5 rounded-md bg-fill px-1.5 py-0.5 text-2xs text-ink-3">
                            <span className="size-1.5 rounded-full" style={{ background: color }} />
                            {prettifyOrEmpty(provider)}
                          </span>
                        ) : null
                      }
                      meta={`${row.requests.toLocaleString()} 次 · ${tokens(row.total)} token`}
                      value={money(row.cost)}
                      share={shareOf(row)}
                      color={color}
                    />
                  );
                })}
                {unpricedModels.length ? (
                  <button
                    type="button"
                    onClick={() => setShowUnpricedModels((value) => !value)}
                    className="flex w-full items-center gap-3 px-4 py-2.5 text-left text-2xs text-ink-3 transition-colors hover:bg-fill-weak/60 hover:text-ink-1"
                  >
                    <span className="grid size-5 shrink-0 place-items-center">
                      <ChevronRight className={`size-3.5 transition-transform ${showUnpricedModels ? "rotate-90" : ""}`} strokeWidth={2} />
                    </span>
                    <span className="flex-1">
                      {unpricedModels.length} 个模型没有配置价格
                      <span className="ml-1.5 text-ink-3/80">· {tokens(unpricedModels.reduce((sum, row) => sum + row.total, 0))} token 不计费</span>
                    </span>
                  </button>
                ) : null}
                {showUnpricedModels
                  ? unpricedModels.map((row) => {
                      const { provider, model } = splitModelKey(row.key);
                      return (
                        <RankedRow
                          key={row.key}
                          leading={<ModelLogo modelId={model} size={16} />}
                          title={<span className="truncate font-mono text-xs font-medium text-ink-2" title={row.key}>{model}</span>}
                          chip={
                            provider ? (
                              <span className="rounded-md bg-fill px-1.5 py-0.5 text-2xs text-ink-3">{prettifyOrEmpty(provider)}</span>
                            ) : null
                          }
                          meta={`${row.requests.toLocaleString()} 次 · ${tokens(row.total)} token`}
                          value="无定价"
                          share={0}
                          color="var(--fill-strong)"
                          unpriced
                        />
                      );
                    })
                  : null}
              </div>
            ) : (
              <Notice>没有模型记录。</Notice>
            )}
          </SectionCard>

          {/* 按项目 */}
          <SectionCard
            title="按项目"
            description="按工作目录统计的累计消耗。"
            action={
              data.projects.length > 8 ? (
                <button
                  type="button"
                  onClick={() => setShowAllProjects((v) => !v)}
                  className="text-xs text-ink-3 transition-colors hover:text-ink-1"
                >
                  {showAllProjects ? "收起" : `展开全部 (${data.projects.length})`}
                </button>
              ) : null
            }
          >
            {data.projects.length ? (
              <div className="divide-y divide-line">
                {(showAllProjects ? data.projects : data.projects.slice(0, 8)).map((row) => {
                  const { name, full } = splitProjectPath(row.key);
                  return (
                    <RankedRow
                      key={row.key}
                      leading={<FolderGit2 className="size-4 text-ink-3" strokeWidth={1.7} />}
                      title={
                        <div className="flex min-w-0 items-baseline gap-2">
                          <span className="shrink-0 text-ui font-medium text-ink-1">{name}</span>
                          {full && full !== name ? (
                            <span className="min-w-0 truncate font-mono text-2xs text-ink-3" title={full}>
                              {full}
                            </span>
                          ) : null}
                        </div>
                      }
                      meta={`${row.requests.toLocaleString()} 次 · ${tokens(row.total)} token`}
                      value={money(row.cost)}
                      share={shareOf(row)}
                      color="var(--accent)"
                    />
                  );
                })}
              </div>
            ) : (
              <Notice>没有项目记录。</Notice>
            )}
          </SectionCard>

          {/* 按类型 */}
          {data.kinds.length ? (
            <SectionCard title="按类型" description="对话、上下文压缩、分支摘要与缓存预热的费用分布。">
              <div className="grid grid-cols-2 gap-2 p-2 sm:grid-cols-3 lg:grid-cols-4">
                {data.kinds.map((row) => {
                  const meta = KIND_META[row.key] ?? { label: row.key, icon: Activity };
                  const Icon = meta.icon;
                  const share = shareOf(row);
                  return (
                    <div key={row.key} className="rounded-lg border border-line/70 bg-fill-weak/40 px-3 py-2.5">
                      <div className="flex items-center gap-1.5 text-2xs text-ink-3">
                        <Icon className="size-3.5 shrink-0" strokeWidth={1.8} />
                        <span className="truncate text-ink-2">{meta.label}</span>
                      </div>
                      <p className="mt-1.5 text-base font-semibold tabular-nums text-ink-1">{money(row.cost)}</p>
                      <p className="mt-0.5 flex items-center gap-1.5 text-2xs tabular-nums text-ink-3">
                        <span>{percent(share)}</span>
                        <Dot />
                        <span className="truncate">{row.requests.toLocaleString()} 次</span>
                      </p>
                    </div>
                  );
                })}
              </div>
            </SectionCard>
          ) : null}

          {/* 最贵的会话 */}
          <SectionCard title="最贵的会话" description="最近 30 天按费用排序；分叉会话带「分叉」标记。">
            {sessions.data?.length ? (
              <div className="divide-y divide-line">
                {sessions.data.map((row) => {
                  const primaryLabel = row.cwd ? splitProjectPath(row.cwd).name : row.name || row.path;
                  const secondaryLabel = row.cwd || row.path;
                  return (
                    <div
                      key={row.path}
                      className="flex items-center gap-3 px-4 py-3 transition-colors hover:bg-fill-weak/60"
                    >
                      <CalendarDays className="size-4 shrink-0 text-ink-3" strokeWidth={1.7} />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <span className="truncate text-ui font-medium text-ink-1" title={row.path}>
                            {primaryLabel}
                          </span>
                          {row.forked ? (
                            <span className="shrink-0 rounded bg-warning/15 px-1.5 py-0.5 text-2xs font-medium text-warning">
                              分叉
                            </span>
                          ) : null}
                        </div>
                        <div className="mt-0.5 flex items-center gap-2 text-2xs text-ink-3">
                          {row.day ? <span className="shrink-0 tabular-nums">{row.day}</span> : null}
                          {row.day && secondaryLabel ? <Dot /> : null}
                          <span className="min-w-0 truncate font-mono" title={secondaryLabel}>
                            {secondaryLabel}
                          </span>
                        </div>
                      </div>
                      <div className="shrink-0 text-right tabular-nums">
                        <div className="text-ui font-semibold text-ink-1">{money(row.totals.cost)}</div>
                        <div className="mt-0.5 text-2xs text-ink-3">{tokens(row.totals.total)} token</div>
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="p-4">
                <Notice>{sessions.isLoading ? "正在读取会话…" : "没有会话记录。"}</Notice>
              </div>
            )}
          </SectionCard>

          <footer className="border-t border-line pt-4 text-2xs leading-relaxed text-ink-3">
            统计口径：按会话文件里记录的每次请求累加，日期取 Pi 写入条目的时间戳（可能为 UTC）。
            {data.forked > 0
              ? ` 其中包含 ${data.forked} 个分叉会话，它们的继承历史同时计在父会话里，合计会略偏高。`
              : ""}{" "}
            自定义模型未配置价格时费用以 $0 计，不参与比例。
          </footer>
        </>
      ) : null}
    </div>
  );
}

function prettifyOrEmpty(provider: string): string {
  return isUnknownProvider(provider) ? "未标注" : prettifyProvider(provider);
}

function readableDay(totals: SeriesPoint | undefined, metric: Metric): number {
  if (!totals) return 0;
  return metricOf(totals, metric);
}

function Dot() {
  return (
    <span aria-hidden className="text-ink-3/60">
      ·
    </span>
  );
}

function Segmented<T extends string | number>({
  label,
  value,
  items,
  onChange,
  small = false,
}: {
  label: string;
  value: T;
  items: readonly { id: T; label: string }[];
  onChange: (next: T) => void;
  small?: boolean;
}) {
  return (
    <div role="group" aria-label={label} className="inline-flex items-center rounded-lg border border-line bg-fill-weak p-0.5">
      {items.map((item) => {
        const active = value === item.id;
        return (
          <button
            key={String(item.id)}
            type="button"
            aria-pressed={active}
            onClick={() => onChange(item.id)}
            className={`rounded-md font-medium transition-all ${small ? "px-2 py-0.5 text-2xs" : "px-2.5 py-1 text-xs"} ${
              active ? "bg-surface-card text-ink-1 shadow-[0_1px_2px_rgba(0,0,0,0.06)] ring-1 ring-line" : "text-ink-3 hover:text-ink-1"
            }`}
          >
            {item.label}
          </button>
        );
      })}
    </div>
  );
}

function MetricCard({
  icon,
  label,
  value,
  sub,
  trend,
}: {
  icon: ReactNode;
  label: string;
  value: string;
  sub: string;
  trend?: ReactNode;
}) {
  return (
    <div className="flex flex-col justify-between gap-2 rounded-xl border border-line bg-surface-card px-4 py-3.5 transition-colors hover:border-line-strong">
      <div className="flex items-center gap-2">
        <span className="grid size-6 shrink-0 place-items-center rounded-md bg-fill text-ink-2">{icon}</span>
        <p className="truncate text-xs font-medium text-ink-3">{label}</p>
      </div>
      <p className="text-2xl font-semibold leading-none tracking-tight tabular-nums text-ink-1">{value}</p>
      {trend ? <div className="mt-0.5">{trend}</div> : null}
      <p className="truncate text-2xs tabular-nums text-ink-3" title={sub}>
        {sub}
      </p>
    </div>
  );
}

function Sparkline({ values, color }: { values: number[]; color: string }) {
  const geometry = useMemo(() => {
    if (values.length < 2) return null;
    const peak = values.reduce((max, value) => Math.max(max, value), 0);
    if (peak <= 0) return null;
    const points = values.map((value, index) => {
      const x = (index / (values.length - 1)) * 100;
      const y = 100 - Math.max((value / peak) * 100, value > 0 ? 3 : 0);
      return `${x.toFixed(2)},${y.toFixed(2)}`;
    });
    return { line: `M${points.join(" L")}`, area: `M0,100 L${points.join(" L")} L100,100 Z` };
  }, [values]);

  return (
    <div className="h-7 w-full" aria-hidden>
      {geometry ? (
        <svg viewBox="0 0 100 100" preserveAspectRatio="none" className="size-full overflow-visible">
          <path d={geometry.area} style={{ fill: color, opacity: 0.14 }} />
          <path
            d={geometry.line}
            fill="none"
            style={{ stroke: color }}
            strokeWidth={1.5}
            strokeLinejoin="round"
            strokeLinecap="round"
            vectorEffect="non-scaling-stroke"
          />
        </svg>
      ) : (
        <div className="h-full w-full rounded bg-fill/60" />
      )}
    </div>
  );
}

function MiniBar({ share, color }: { share: number; color: string }) {
  return (
    <div className="flex h-7 items-center" aria-hidden>
      <div className="h-2 w-full overflow-hidden rounded-full bg-fill">
        <div className="h-full rounded-full" style={{ width: `${Math.min(100, Math.max(2, share * 100))}%`, background: color }} />
      </div>
    </div>
  );
}

const DONUT_RADIUS = 40;
const DONUT_CIRCUMFERENCE = 2 * Math.PI * DONUT_RADIUS;

function ProviderDonut({
  rows,
  shareOf,
  colorByProvider,
  label,
  value,
  displayed,
  hovered,
  onHover,
}: {
  rows: Ranked[];
  shareOf: (row: Totals) => number;
  colorByProvider: Map<string, string>;
  label: string;
  value: string;
  /** 悬停某个渠道时中心显示的读数（费用或 token）。 */
  displayed: (row: Ranked) => string;
  hovered: string | null;
  onHover: (next: string | null) => void;
}) {
  const segments = rows
    .map((row) => ({
      key: row.key,
      row,
      share: shareOf(row),
      color: colorByProvider.get(row.key) ?? CHART_COLORS[0],
      label: prettifyProvider(row.key),
    }))
    .filter((segment) => segment.share > 0);
  const active = hovered ? segments.find((segment) => segment.key === hovered) : undefined;

  // 每段的起始弧长 = 前面各段占比之和，再乘周长；一次 reduce 算完，渲染里不留可变量。
  const shares = segments.map((segment) => segment.share);
  const arcs = segments.map((segment, index) => {
    const length = segment.share * DONUT_CIRCUMFERENCE;
    return {
      segment,
      offset: shares.slice(0, index).reduce((sum, share) => sum + share, 0) * DONUT_CIRCUMFERENCE,
      dash: Math.max(length - 1.2, 0.6),
    };
  });

  return (
    <div className="relative mx-auto grid size-44 place-items-center">
      <svg viewBox="0 0 100 100" className="size-full -rotate-90" aria-hidden>
        <circle cx="50" cy="50" r={DONUT_RADIUS} fill="none" stroke="var(--fill)" strokeWidth={11} />
        {arcs.map(({ segment, offset, dash }) => (
          <circle
            key={segment.key}
            cx="50"
            cy="50"
            r={DONUT_RADIUS}
            fill="none"
            style={{ stroke: segment.color }}
            strokeWidth={hovered === segment.key ? 14 : 11}
            strokeDasharray={`${dash} ${DONUT_CIRCUMFERENCE - dash}`}
            strokeDashoffset={-offset}
            className="transition-[stroke-width] duration-150"
            onMouseEnter={() => onHover(segment.key)}
            onMouseLeave={() => onHover(null)}
          />
        ))}
      </svg>
      <div className="pointer-events-none absolute inset-0 grid place-content-center text-center">
        {active ? (
          <>
            <ProviderMark id={active.key} name={active.label} />
            <p className="mt-1 max-w-24 truncate text-2xs text-ink-3">{active.label}</p>
            <p className="mt-0.5 text-lg font-semibold tabular-nums tracking-tight text-ink-1">
              {displayed(active.row)}
            </p>
            <p className="text-2xs tabular-nums text-ink-3">{percent(active.share)}</p>
          </>
        ) : (
          <>
            <p className="text-2xs text-ink-3">{label}</p>
            <p className="mt-0.5 text-xl font-semibold tabular-nums tracking-tight text-ink-1">{value}</p>
          </>
        )}
      </div>
    </div>
  );
}

function ProviderRow({
  row,
  share,
  color,
  models,
  hovered,
  onHover,
}: {
  row: Ranked;
  share: number;
  color: string;
  models: number;
  hovered: boolean;
  onHover: (next: string | null) => void;
}) {
  return (
    <div
      className="py-2.5 transition-colors first:pt-0 last:pb-0"
      onMouseEnter={() => onHover(row.key)}
      onMouseLeave={() => onHover(null)}
      style={{ opacity: hovered || row.cost > 0 ? 1 : 0.7 }}
    >
      <div className="flex items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2">
          <ProviderMark id={row.key} name={prettifyProvider(row.key)} />
          <span className="truncate text-ui font-medium text-ink-1">{prettifyProvider(row.key)}</span>
        </div>
        <div className="flex shrink-0 items-baseline gap-2.5 tabular-nums">
          <span className="text-ui font-semibold text-ink-1">{money(row.cost)}</span>
          <span className="w-11 text-right text-2xs text-ink-3">{percent(share)}</span>
        </div>
      </div>
      <div className="mt-1.5 flex items-center gap-3 pl-8">
        <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-fill">
          <div
            className="h-full rounded-full transition-all"
            style={{ width: `${Math.min(100, Math.max(share > 0 ? 2 : 0, share * 100))}%`, background: color }}
          />
        </div>
        <span className="shrink-0 text-2xs tabular-nums text-ink-3">
          {models > 1 ? `${models} 模型 · ` : ""}
          {row.requests.toLocaleString()} 次 · {tokens(row.total)} token
        </span>
      </div>
    </div>
  );
}

/**
 * 算不了钱的渠道：折叠成一行。模型目录里没配价格时费用恒为 0，把它们和计价的放在同一张
 * 排行里只会把百分比搞糊，但调用确实发生了，所以留下次数和 token 供对照。
 */
function UnpricedRow({
  rows,
  models,
  expanded,
  onToggle,
}: {
  rows: Ranked[];
  models: number;
  expanded: boolean;
  onToggle: () => void;
}) {
  const requests = rows.reduce((sum, row) => sum + row.requests, 0);
  const total = rows.reduce((sum, row) => sum + row.total, 0);
  return (
    <div className="py-2.5">
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={expanded}
        className="flex w-full items-center gap-2 text-left text-ink-3 transition-colors hover:text-ink-1"
      >
        <ChevronRight className={`size-3.5 shrink-0 transition-transform ${expanded ? "rotate-90" : ""}`} strokeWidth={2} />
        <span className="text-2xs">
          {rows.length} 个渠道没有配置价格
          <span className="ml-1.5 tabular-nums">
            · {models} 模型 · {requests.toLocaleString()} 次 · {tokens(total)} token 不计费
          </span>
        </span>
      </button>
      {expanded
        ? rows.map((row) => (
            <div key={row.key} className="mt-2 flex items-center gap-2 pl-5 text-2xs text-ink-3">
              <ProviderMark id={row.key} name={prettifyProvider(row.key)} />
              <span className="text-ink-2">{prettifyProvider(row.key)}</span>
              <span className="tabular-nums">
                · {row.requests.toLocaleString()} 次 · {tokens(row.total)} token
              </span>
            </div>
          ))
        : null}
    </div>
  );
}

const CHART_HEIGHT = 200;

function DailyChart({
  axis,
  dayTotals,
  dayStacks,
  stackKeys,
  colorByProvider,
  metric,
  max,
  avg,
  hoveredDay,
  onHover,
  hoveredProvider,
}: {
  axis: string[];
  dayTotals: Map<string, SeriesPoint>;
  dayStacks: Map<string, Map<string, Totals>>;
  stackKeys: string[];
  colorByProvider: Map<string, string>;
  metric: Metric;
  max: number;
  avg: number;
  hoveredDay: string | null;
  onHover: (next: string | null) => void;
  hoveredProvider: string | null;
}) {
  const count = axis.length;
  const gap = count > 60 ? 1 : count > 31 ? 2 : count > 14 ? 3 : 5;
  const ticks = [1, 0.75, 0.5, 0.25];
  const activeIndex = hoveredDay ? axis.indexOf(hoveredDay) : -1;

  const xTickIndexes = useMemo(() => {
    if (count === 0) return [];
    const wanted = Math.min(count, 6);
    const step = (count - 1) / Math.max(1, wanted - 1);
    return [...new Set(Array.from({ length: wanted }, (_, index) => Math.round(index * step)))];
  }, [count]);

  const activePoint = activeIndex >= 0 ? dayTotals.get(axis[activeIndex]) : undefined;
  const activeStack = activeIndex >= 0 ? dayStacks.get(axis[activeIndex]) : undefined;

  return (
    <div className="flex gap-2">
      <div className="relative w-11 shrink-0 text-right text-2xs tabular-nums text-ink-3" style={{ height: CHART_HEIGHT }}>
        {ticks.map((tick) => (
          <span key={tick} className="absolute right-0 -translate-y-1/2" style={{ top: `${(1 - tick) * 100}%` }}>
            {axisValue(max * tick, metric)}
          </span>
        ))}
        <span className="absolute right-0 bottom-0 translate-y-1/2">{axisValue(0, metric)}</span>
      </div>

      <div className="min-w-0 flex-1">
        <div className="relative" style={{ height: CHART_HEIGHT }} onMouseLeave={() => onHover(null)}>
          {/* 网格线 */}
          <div aria-hidden className="pointer-events-none absolute inset-0">
            {ticks.map((tick) => (
              <div key={tick} className="absolute inset-x-0 border-t border-dashed border-line/60" style={{ top: `${(1 - tick) * 100}%` }} />
            ))}
            <div className="absolute inset-x-0 bottom-0 border-t border-line" />
          </div>

          {avg > 0 && max > 0 ? (
            <div
              aria-hidden
              className="pointer-events-none absolute inset-x-0 border-t border-dotted border-ink-3/45"
              style={{ top: `${(1 - avg / max) * 100}%` }}
            />
          ) : null}

          {activeIndex >= 0 ? (
            <div
              aria-hidden
              className="pointer-events-none absolute inset-y-0 rounded-sm bg-fill-weak"
              style={{ left: `${(activeIndex / count) * 100}%`, width: `${(1 / count) * 100}%` }}
            />
          ) : null}

          {/* 柱子 */}
          {axis.map((day, index) => {
            const totals = dayTotals.get(day);
            const value = totals ? metricOf(totals, metric) : 0;
            const stacks = dayStacks.get(day);
            const segments = stackKeys
              .map((key) => {
                const bucket = stacks?.get(key);
                return { key, value: bucket ? metricOf(bucket, metric) : 0 };
              })
              .filter((segment) => segment.value > 0);

            const heightPx = max > 0 ? Math.min(CHART_HEIGHT, (value / max) * CHART_HEIGHT) : 0;
            const dimmed = hoveredProvider !== null && !segments.some((segment) => segment.key === hoveredProvider);

            return (
              <button
                key={day}
                type="button"
                onMouseEnter={() => onHover(day)}
                onFocus={() => onHover(day)}
                onBlur={() => onHover(null)}
                aria-label={`${day}：${money(totals?.cost ?? 0)}，${tokens(totals?.total ?? 0)} token，${totals?.requests ?? 0} 次请求`}
                className="group absolute inset-y-0 focus:outline-none"
                style={{ left: `${(index / count) * 100}%`, width: `${(1 / count) * 100}%` }}
              >
                <span
                  className="absolute inset-x-0 bottom-0 flex flex-col-reverse overflow-hidden rounded-t-[3px] transition-opacity"
                  style={{
                    height: value > 0 ? Math.max(2, heightPx) : 2,
                    marginInline: gap / 2,
                    background: value > 0 ? undefined : "var(--fill)",
                    opacity: dimmed ? 0.35 : 1,
                  }}
                >
                  {segments.length ? (
                    segments.map((segment) => {
                      const px = (segment.value / (value || 1)) * Math.max(2, heightPx);
                      return (
                        <span
                          key={segment.key}
                          style={{
                            height: px,
                            background: colorByProvider.get(segment.key) ?? CHART_COLORS[0],
                            opacity:
                              hoveredProvider === null || hoveredProvider === segment.key
                                ? 1
                                : 0.4,
                          }}
                        />
                      );
                    })
                  ) : (
                    <span className="size-full" style={{ background: value > 0 ? "var(--accent)" : "var(--fill)" }} />
                  )}
                </span>
              </button>
            );
          })}

          {/* 悬浮读数 */}
          {activePoint ? (
            <div
              className="pointer-events-none absolute top-1 z-10 w-44 max-w-[calc(100%-8px)] rounded-lg border border-line bg-surface-card px-2.5 py-2 shadow-sm"
              style={{
                left: `${Math.min(78, Math.max(0, ((activeIndex + 0.5) / count) * 100 - 12))}%`,
              }}
            >
              <div className="flex items-baseline justify-between gap-2">
                <span className="text-2xs font-medium tabular-nums text-ink-1">{activePoint.day}</span>
                <span className="text-2xs tabular-nums text-ink-2">{readable(metricOf(activePoint, metric), metric)}</span>
              </div>
              <div className="mt-1.5 flex flex-col gap-1">
                {stackKeys
                  .map((key) => {
                    const bucket = activeStack?.get(key);
                    return { key, value: bucket ? metricOf(bucket, metric) : 0 };
                  })
                  .filter((segment) => segment.value > 0)
                  .sort((a, b) => b.value - a.value)
                  .slice(0, 5)
                  .map((segment) => (
                    <div key={segment.key} className="flex items-center gap-1.5 text-2xs">
                      <span className="size-1.5 shrink-0 rounded-full" style={{ background: colorByProvider.get(segment.key) ?? CHART_COLORS[0] }} />
                      <span className="min-w-0 flex-1 truncate text-ink-3">
                        {segment.key === "rest" ? "其他渠道" : prettifyProvider(segment.key)}
                      </span>
                      <span className="shrink-0 tabular-nums text-ink-2">{readable(segment.value, metric)}</span>
                    </div>
                  ))}
              </div>
            </div>
          ) : null}
        </div>

        {/* X 轴 */}
        <div className="relative mt-1.5 h-4 text-2xs tabular-nums text-ink-3">
          {xTickIndexes.map((index) => (
            <span
              key={axis[index]}
              className="absolute -translate-x-1/2 whitespace-nowrap"
              style={{ left: `${((index + 0.5) / count) * 100}%` }}
            >
              {shortDay(axis[index])}
            </span>
          ))}
        </div>
      </div>
    </div>
  );
}

function StackLegend({
  stackKeys,
  colorByProvider,
  providers,
  hovered,
  onHover,
}: {
  stackKeys: string[];
  colorByProvider: Map<string, string>;
  providers: Ranked[];
  hovered: string | null;
  onHover: (next: string | null) => void;
}) {
  if (stackKeys.length === 0) return null;
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 border-t border-line bg-fill-weak/40 px-4 py-2.5">
      {stackKeys.map((key) => {
        const row = providers.find((item) => item.key === key);
        const label = key === "rest" ? "其他渠道" : prettifyProvider(key);
        return (
          <button
            key={key}
            type="button"
            onMouseEnter={() => onHover(key)}
            onMouseLeave={() => onHover(null)}
            onFocus={() => onHover(key)}
            onBlur={() => onHover(null)}
            className="inline-flex items-center gap-1.5 text-2xs text-ink-3 transition-colors hover:text-ink-1"
            style={{ opacity: hovered === null || hovered === key ? 1 : 0.5 }}
          >
            <span className="size-2 shrink-0 rounded-sm" style={{ background: colorByProvider.get(key) ?? REST_COLOR }} />
            {row ? <ProviderMark id={row.key} name={label} /> : null}
            <span className="text-ink-2">{label}</span>
            {row ? <span className="tabular-nums">{money(row.cost)}</span> : null}
          </button>
        );
      })}
    </div>
  );
}

function SectionCard({
  title,
  description,
  action,
  children,
}: {
  title: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="flex flex-col gap-2.5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="min-w-0 flex-1">
          <h2 className="text-ui font-semibold text-ink-1">{title}</h2>
          {description ? <div className="mt-0.5 text-xs leading-relaxed text-ink-3">{description}</div> : null}
        </div>
        {action ? <div className="shrink-0">{action}</div> : null}
      </div>
      <div className="overflow-hidden rounded-xl border border-line bg-surface-card">{children}</div>
    </section>
  );
}

function RankedRow({
  leading,
  title,
  chip,
  meta,
  value,
  share,
  color,
  unpriced = false,
}: {
  leading?: ReactNode;
  title: ReactNode;
  chip?: ReactNode;
  meta: string;
  value: string;
  share: number;
  color: string;
  unpriced?: boolean;
}) {
  const barPct = Math.min(100, Math.max(share > 0 ? 2 : 0, share * 100));
  return (
    <div className="px-4 py-3 transition-colors hover:bg-fill-weak/60">
      <div className="flex items-center gap-3">
        {leading ? <span className="grid size-5 shrink-0 place-items-center">{leading}</span> : null}
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-2">
            {title}
            {chip}
          </div>
        </div>
        <div className="flex shrink-0 items-baseline gap-2.5 tabular-nums">
          <span className="text-ui font-semibold text-ink-1">{value}</span>
          <span className="w-11 text-right text-2xs text-ink-3">{unpriced ? "无定价" : percent(share)}</span>
        </div>
      </div>
      <div className="mt-2 flex items-center gap-3 pl-8">
        <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-fill">
          <div className="h-full rounded-full" style={{ width: `${barPct}%`, background: unpriced ? "var(--fill-strong)" : color }} />
        </div>
        <span className="shrink-0 text-2xs tabular-nums text-ink-3">{meta}</span>
      </div>
    </div>
  );
}

function UsageSkeleton() {
  return (
    <div className="flex flex-col gap-6">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        {Array.from({ length: 4 }, (_, i) => (
          <div key={i} className="rounded-xl border border-line bg-surface-card px-4 py-3.5">
            <Skeleton className="h-3 w-14" />
            <Skeleton className="mt-2.5 h-7 w-24" />
            <Skeleton className="mt-2.5 h-3 w-32" />
          </div>
        ))}
      </div>
      <div className="rounded-xl border border-line bg-surface-card p-4">
        <Skeleton className="h-44 w-full" />
      </div>
      <div className="rounded-xl border border-line bg-surface-card p-4">
        <Skeleton paragraph={{ rows: 5 }} />
      </div>
    </div>
  );
}
