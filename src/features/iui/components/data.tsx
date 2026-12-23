import * as ShadcnProgress from "../../../components/ui/progress";
import { entriesOf, num, text } from "./shared";

/**
 * 数据组件。图表是不依赖 echarts 的轻量 SVG：几十个点的折线 / 柱 / 面积用
 * 一个 `<svg>` 就够，流式期间每帧重画也不心疼；大数据集再切 echarts。
 */

const SERIES_COLORS = ["var(--accent)", "#10b981", "#f59e0b", "#f43f5e", "#a78bfa", "#22d3ee"];

type Row = Record<string, unknown>;

export function Chart({
  type = "line",
  data,
  x,
  y,
  height = 200,
  selected,
  format,
  className = "",
}: {
  type?: unknown;
  data?: unknown;
  x?: unknown;
  y?: unknown;
  height?: unknown;
  selected?: unknown;
  format?: unknown;
  className?: string;
}) {
  const rows = entriesOf<Row>(data);
  const xKey = text(x) || "x";
  const yKeys = (Array.isArray(y) ? y : [y]).map(text).filter(Boolean);
  const keys = yKeys.length ? yKeys : ["y"];
  const kind = text(type);
  const W = 600;
  const H = Math.max(80, num(height, 200));
  const L = 44;
  const R = 16;
  const T = 14;
  const B = 28;
  const plotW = W - L - R;
  const plotH = H - T - B;
  const series = keys.map((key, index) => ({
    key,
    color: SERIES_COLORS[index % SERIES_COLORS.length],
    points: rows.map((row, position) => ({ position, label: row[xKey], value: num(row[key], Number.NaN) })),
  }));
  const values = series.flatMap((entry) => entry.points.map((point) => point.value)).filter((value) => Number.isFinite(value));
  if (!rows.length || !values.length) {
    return (
      <div className={`grid place-items-center rounded-lg border border-dashed border-line text-xs text-ink-3 ${className}`} style={{ height: H }}>
        暂无数据
      </div>
    );
  }
  let min = Math.min(...values);
  let max = Math.max(...values);
  if (min === max) {
    min -= 1;
    max += 1;
  }
  const pad = (max - min) * 0.08;
  min -= pad;
  max += pad;
  const sx = (index: number) => L + plotW * (rows.length === 1 ? 0.5 : index / (rows.length - 1));
  const sy = (value: number) => T + plotH * (1 - (value - min) / (max - min));
  const tickFormat = typeof format === "function" ? (value: number) => text((format as (value: number) => unknown)(value)) : (value: number) => String(Math.round(value * 100) / 100);
  const ticks = Array.from({ length: 4 }, (_, index) => min + ((max - min) * index) / 3);
  const sel = Number.isInteger(num(selected, -1)) ? num(selected, -1) : -1;
  const showXLabels = rows.length <= 14;
  const barWidth = (plotW / rows.length) * (kind === "bar" ? 0.7 : 0.5);

  const svg = (
    <svg viewBox={`0 0 ${W} ${H}`} width="100%" className={`block max-w-full ${series.length > 1 ? "" : className}`} role="img" aria-label="图表">
      {ticks.map((tick, index) => (
        <g key={index}>
          <line x1={L} x2={W - R} y1={sy(tick)} y2={sy(tick)} stroke="var(--line)" strokeWidth={1} />
          <text x={L - 8} y={sy(tick) + 4} textAnchor="end" fontSize={11} fill="var(--ink-3)">
            {tickFormat(tick)}
          </text>
        </g>
      ))}
      {sel >= 0 && sel < rows.length ? <line x1={sx(sel)} x2={sx(sel)} y1={T} y2={H - B} stroke="var(--line-strong)" strokeDasharray="3 3" /> : null}
      {series.map((entry, seriesIndex) => {
        const solid = entry.points.filter((point) => Number.isFinite(point.value));
        if (!solid.length) return null;
        const d = solid.map((point, index) => `${index ? "L" : "M"}${sx(point.position).toFixed(1)} ${sy(point.value).toFixed(1)}`).join(" ");
        const offset = kind === "bar" ? (seriesIndex - (series.length - 1) / 2) * barWidth : 0;
        return (
          <g key={entry.key}>
            {kind === "bar"
              ? solid.map((point) => (
                  <rect
                    key={point.position}
                    x={sx(point.position) + offset - barWidth / 2}
                    y={Math.min(sy(point.value), H - B)}
                    width={barWidth}
                    height={Math.abs(sy(point.value) - (H - B))}
                    rx={2}
                    fill={entry.color}
                    opacity={sel >= 0 && sel !== point.position ? 0.45 : 1}
                  />
                ))
              : null}
            {kind === "area" ? <path d={`${d} L${sx(solid[solid.length - 1].position).toFixed(1)} ${H - B} L${sx(solid[0].position).toFixed(1)} ${H - B} Z`} fill={entry.color} opacity={0.14} /> : null}
            {kind !== "bar" ? <path d={d} fill="none" stroke={entry.color} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" /> : null}
            {kind !== "bar"
              ? solid.map((point) => (
                  <circle
                    key={point.position}
                    cx={sx(point.position)}
                    cy={sy(point.value)}
                    r={point.position === sel ? 6 : 3.5}
                    fill={point.position === sel ? entry.color : "var(--surface-card)"}
                    stroke={entry.color}
                    strokeWidth={2}
                  />
                ))
              : null}
          </g>
        );
      })}
      {showXLabels
        ? rows.map((row, index) => (
            <text key={index} x={sx(index)} y={H - 8} textAnchor="middle" fontSize={11} fill="var(--ink-3)">
              {text(row[xKey])}
            </text>
          ))
        : null}
      {sel >= 0 && sel < rows.length
        ? series.map((entry) => {
            const point = entry.points[sel];
            if (!point || !Number.isFinite(point.value)) return null;
            return (
              <text key={entry.key} x={Math.min(W - R - 4, Math.max(L + 4, sx(sel)))} y={Math.max(12, sy(point.value) - 10)} textAnchor="middle" fontSize={11} fontWeight={600} fill="var(--ink-1)">
                {tickFormat(point.value)}
              </text>
            );
          })
        : null}
    </svg>
  );
  if (series.length <= 1) return svg;
  return (
    <div className={`min-w-0 ${className}`}>
      <div className="mb-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-2xs text-ink-2">
        {series.map((entry) => (
          <span key={entry.key} className="inline-flex items-center gap-1.5">
            <span className="size-2 shrink-0 rounded-full" style={{ background: entry.color }} aria-hidden />
            <span>{entry.key}</span>
          </span>
        ))}
      </div>
      {svg}
    </div>
  );
}

export function Metric({ value, label, delta, deltaTone, className = "" }: { value?: unknown; label?: unknown; delta?: unknown; deltaTone?: unknown; className?: string }) {
  const note = text(label);
  const change = text(delta);
  // 模型常写 positive / negative / good / bad，都归到 up / down。
  const raw = text(deltaTone);
  const tone = raw === "positive" || raw === "good" || raw === "success" ? "up" : raw === "negative" || raw === "bad" || raw === "error" ? "down" : raw;
  const color = tone === "up" ? "var(--positive)" : tone === "down" ? "var(--negative)" : "var(--ink-2)";
  const arrow = /^[▲▼▲▾▴+-]/.test(change) ? "" : tone === "up" ? "▲ " : tone === "down" ? "▼ " : "";
  return (
    <div className={`min-w-0 ${className}`}>
      <div className="text-2xl leading-8 font-semibold tracking-tight text-ink-1 tabular-nums">{text(value)}</div>
      {note ? <div className="text-xs text-ink-3">{note}</div> : null}
      {change ? (
        <div className="mt-0.5 text-xs tabular-nums" style={{ color }}>
          {arrow}
          {change}
        </div>
      ) : null}
    </div>
  );
}

const PROGRESS_TONE: Record<string, string> = {
  positive: "[&_[data-slot=progress-indicator]]:bg-positive",
  negative: "[&_[data-slot=progress-indicator]]:bg-destructive",
};

export function Progress({ value, max = 100, tone = "accent", className = "" }: { value?: unknown; max?: unknown; tone?: unknown; className?: string }) {
  const full = num(max, 100) || 100;
  const percent = Math.max(0, Math.min(100, (num(value, 0) / full) * 100));
  return <ShadcnProgress.Progress value={Math.round(percent)} className={`${PROGRESS_TONE[text(tone)] ?? ""} ${className}`.trim() || undefined} />;
}
