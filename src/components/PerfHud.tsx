import { useCallback, useEffect, useState } from "react";
import { toast } from "../shared/ui/toast";
import { currentShortcut, shortcutLabel } from "../lib/keybindings";
import { piProcessStats } from "../lib/rpc-connection";
import { MAX_LIVE_CONNECTIONS } from "../features/shell/use-workspace-tabs";
import {
  getPerfSnapshot,
  onPerfDegrade,
  perfHudEnabled,
  perfReport,
  resetPerfStats,
  subscribePerf,
  togglePerfHud,
  PERF_HUD_EVENT,
  type PerfSnapshot,
} from "../lib/perf-monitor";

/**
 * 实时性能 HUD。
 *
 * 不是给用户看的功能，是「卡了到底卡在哪」的仪表盘：帧率、帧间隔、最近操作
 * 花了多久、掉了几帧、最近几次停顿发生在哪个操作里。默认关闭，
 * `⌘⇧P` 或 `__orbitPerf.hud(true)` 打开，`localStorage` 记住选择。
 *
 * 采样 4Hz，只 re-render 这一小块，不影响被测量的界面。
 */
function tone(fps: number, refreshHz: number): string {
  if (!fps) return "text-ink-3";
  const ratio = fps / Math.max(30, refreshHz);
  if (ratio >= 0.85) return "text-positive";
  if (ratio >= 0.55) return "text-warning";
  return "text-negative";
}

function Bar({ value, max, className }: { value: number; max: number; className?: string }) {
  const width = Math.max(2, Math.min(100, (value / Math.max(1, max)) * 100));
  return (
    <span className="block h-1.5 w-full overflow-hidden rounded-full bg-fill-strong">
      <span className={`block h-full rounded-full ${className ?? "bg-accent"}`} style={{ width: `${width}%` }} />
    </span>
  );
}

export function PerfHud() {
  const [enabled, setEnabled] = useState(() => perfHudEnabled());
  const [snapshot, setSnapshot] = useState<PerfSnapshot>(() => getPerfSnapshot());
  const [copied, setCopied] = useState(false);
  // 每个会话一个 pi 进程（100–200 MB），壳层有同时存活的上限、超了会把空闲后台会话休眠。
  // 显示 N/上限和总内存，「那个会话怎么睡了」就有解释。1 Hz，只在 HUD 开着时问。
  const [processes, setProcesses] = useState<{ count: number; rssMb: number | null } | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    const read = async () => {
      const stats = await piProcessStats();
      if (cancelled) return;
      const total = stats.reduce((sum, item) => sum + (item.rssKb ?? 0), 0);
      setProcesses({ count: stats.length, rssMb: stats.some((item) => item.rssKb !== undefined) ? Math.round(total / 1024) : null });
    };
    void read();
    const timer = window.setInterval(() => void read(), 1000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [enabled]);

  useEffect(() => {
    const onToggle = () => setEnabled(perfHudEnabled());
    window.addEventListener(PERF_HUD_EVENT, onToggle);
    return () => window.removeEventListener(PERF_HUD_EVENT, onToggle);
  }, []);

  // 降级是自动发生的，必须让用户知道为什么画面「变朴素了」，否则那看起来就
  // 像界面坏了。只在真正降级时播一次。
  useEffect(
    () =>
      onPerfDegrade((reason) => {
        toast.info("已进入性能模式", {
          description: `${reason}。已停掉装饰动画并关闭窗口特效，重启应用即恢复。`,
          showTimestamp: false,
        });
      }),
    [],
  );

  useEffect(() => {
    if (!enabled) return;
    const refresh = () => setSnapshot(getPerfSnapshot());
    refresh();
    const timer = window.setInterval(refresh, 250);
    const unsubscribe = subscribePerf(refresh);
    return () => {
      window.clearInterval(timer);
      unsubscribe();
    };
  }, [enabled]);

  const copy = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(perfReport());
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1200);
    } catch {
      // 剪贴板不可用时把报告打到控制台，仍然拿得到。
      console.info(perfReport());
    }
  }, []);

  if (!enabled) return null;

  const refreshHz = Math.max(30, Math.round(snapshot.refreshHz));
  const history = snapshot.fpsHistory.slice(-48);
  const peak = Math.max(refreshHz, ...history, 1);
  const worstSpan = snapshot.spans.reduce<PerfSnapshot["spans"][number] | null>(
    (worst, span) => (!worst || span.ms > worst.ms ? span : worst),
    null,
  );

  return (
    <div
      data-perf-hud
      className="pointer-events-auto fixed bottom-3 left-3 z-[2147483000] w-[268px] select-none rounded-lg border border-stroke/70 bg-background-base/95 p-2.5 font-mono text-2xs leading-4 text-ink-1 shadow-2xl backdrop-blur"
    >
      <div className="mb-1.5 flex items-baseline justify-between gap-2">
        <span className={`text-base font-semibold tabular-nums ${tone(snapshot.fps, refreshHz)}`}>
          {snapshot.fps}
          <span className="ml-0.5 text-2xs font-normal text-ink-3">fps</span>
        </span>
        <span className="tabular-nums text-ink-3">
          {snapshot.frameMs}ms · p95 {snapshot.p95Ms}ms
        </span>
        <button
          type="button"
          onClick={() => togglePerfHud(false)}
          className="rounded px-1 text-ink-3 hover:bg-fill-strong hover:text-ink-1"
          title="关闭"
          aria-label="关闭性能面板"
        >
          ×
        </button>
      </div>

      {/* 最近 48 秒的帧率：一眼看出「什么时候开始掉的」。 */}
      <div className="mb-2 flex h-7 items-end gap-[2px]">
        {history.length ? (
          history.map((value, index) => (
            <span
              key={index}
              className={`flex-1 rounded-xs ${value >= refreshHz * 0.85 ? "bg-positive/70" : value >= refreshHz * 0.55 ? "bg-warning/80" : "bg-negative/85"}`}
              style={{ height: `${Math.max(6, Math.min(100, (value / peak) * 100))}%` }}
              title={`${value} fps`}
            />
          ))
        ) : (
          <span className="text-ink-3">正在采样…</span>
        )}
      </div>

      <div className="grid grid-cols-2 gap-x-3 gap-y-1 tabular-nums text-ink-2">
        <span>
          jank <b className="text-ink-1">{snapshot.janks}</b>
        </span>
        <span>
          停顿 <b className={snapshot.stalls ? "text-warning" : "text-ink-1"}>{snapshot.stalls}</b>
        </span>
        <span>
          卡死 <b className={snapshot.freezes ? "text-negative" : "text-ink-1"}>{snapshot.freezes}</b>
        </span>
        <span>
          最长 <b className="text-ink-1">{snapshot.worstMs}ms</b>
        </span>
        <span>
          长任务 <b className="text-ink-1">{snapshot.longTasks || "—"}</b>
        </span>
        <span>
          堆 <b className="text-ink-1">{snapshot.heapMB === null ? "—" : `${snapshot.heapMB}MB`}</b>
        </span>
      </div>

      <div className="mt-1.5 space-y-1">
        <Bar value={snapshot.fps} max={refreshHz} className={snapshot.fps >= refreshHz * 0.85 ? "bg-positive" : "bg-negative"} />
        <div className="flex items-center justify-between text-2xs text-ink-3">
          <span>DOM {snapshot.domNodes}</span>
          <span>{snapshot.refreshHz}Hz · {snapshot.visible ? "前台" : "后台"}</span>
        </div>
      </div>

      {worstSpan ? (
        <div className="mt-1.5 truncate text-2xs text-ink-3" title={`${worstSpan.name} ${worstSpan.ms}ms`}>
          最近操作 · {worstSpan.name} {worstSpan.ms}ms{worstSpan.dropped ? `（掉 ${worstSpan.dropped} 帧）` : ""}
        </div>
      ) : null}

      {processes && processes.count ? (
        <div className="mt-1.5 truncate text-2xs text-ink-3">
          pi 进程 {processes.count}/{MAX_LIVE_CONNECTIONS}
          {processes.rssMb !== null ? ` · ${processes.rssMb} MB` : ""}
          {processes.count >= MAX_LIVE_CONNECTIONS ? " · 空闲后台会话会被休眠" : ""}
        </div>
      ) : null}

      {snapshot.stallsRecent.length ? (
        <div className="mt-1.5 space-y-0.5 border-t border-stroke/50 pt-1.5 text-2xs text-ink-3">
          {snapshot.stallsRecent.slice(-3).map((stall, index) => (
            <div key={index} className="truncate" title={`${stall.gapMs}ms · ${stall.span ?? ""}`}>
              <span className={stall.kind === "freeze" ? "text-negative" : stall.kind === "stall" ? "text-warning" : "text-ink-2"}>
                {stall.kind}
              </span>{" "}
              {stall.gapMs}ms{stall.span ? ` · ${stall.span}` : ""}
            </div>
          ))}
        </div>
      ) : null}

      {snapshot.degraded ? (
        <div className="mt-1.5 rounded bg-warning/10 px-1.5 py-1 text-2xs text-warning">已自动降级：{snapshot.degradeReason}</div>
      ) : null}

      <div className="mt-2 flex items-center gap-1.5">
        <button
          type="button"
          onClick={() => void copy()}
          className="rounded border border-stroke/60 px-1.5 py-0.5 text-2xs text-ink-2 hover:bg-fill-strong hover:text-ink-1"
        >
          {copied ? "已复制" : "复制报告"}
        </button>
        <button
          type="button"
          onClick={() => {
            resetPerfStats();
            setSnapshot(getPerfSnapshot());
          }}
          className="rounded border border-stroke/60 px-1.5 py-0.5 text-2xs text-ink-2 hover:bg-fill-strong hover:text-ink-1"
        >
          重置
        </button>
        <span className="ml-auto text-2xs text-ink-3">{shortcutLabel(currentShortcut("App: Perf HUD"))}</span>
      </div>
    </div>
  );
}
