import { useEffect, useState } from "react";
import { invoke } from "../../lib/native";
import { SecondaryButton, Segmented, Toggle } from "../../shared/ui/controls";

type Intensity = "light" | "normal" | "heavy" | "blizzard";

type Prefs = { enabled: boolean; intensity: Intensity; captureVisible: boolean };

type DisplayStatus = {
  id: number;
  width: number;
  height: number;
  renderScale: number;
  paused: string | null;
  pausedLabel: string | null;
  particles: number;
  frames: number;
  plowOut: boolean;
  santaOut: boolean;
};

type Status = {
  supported: boolean;
  running: boolean;
  displays: DisplayStatus[];
  fps: number;
  frameMs: number;
  error: string | null;
};

const DEFAULT_PREFS: Prefs = { enabled: false, intensity: "normal", captureVisible: false };

const INTENSITIES: { value: Intensity; label: string }[] = [
  { value: "light", label: "小雪" },
  { value: "normal", label: "中雪" },
  { value: "heavy", label: "大雪" },
  { value: "blizzard", label: "暴雪" },
];

const PAUSE_LABELS: Record<string, string> = {
  disabled: "已关闭",
  screen_locked: "屏幕已锁定",
  screens_asleep: "显示器已休眠",
  session_inactive: "用户会话不活动",
  display_covered: "被全屏窗口遮挡",
};

function Row({ title, description, children, settingId }: { title: string; description: string; children: React.ReactNode; settingId?: string }) {
  return (
    <div data-setting-id={settingId} className="flex items-center justify-between gap-4 py-3.5">
      <div className="min-w-0">
        <h3 className="text-sm font-medium text-ink-1">{title}</h3>
        <p className="mt-1 text-sm text-ink-3">{description}</p>
      </div>
      {children}
    </div>
  );
}

/**
 * 冬日雪景（仅 macOS）：桌面飘雪、窗沿积雪、铲雪车与圣诞老人。
 * 开关和档位由 Rust 侧落盘并在启动时自启；这里只负责展示与下发。
 */
export function SnowSceneSection() {
  const [supported, setSupported] = useState(false);
  const [prefs, setPrefs] = useState<Prefs>(DEFAULT_PREFS);
  const [status, setStatus] = useState<Status | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const [scene, settings] = await Promise.all([
          invoke<Status>("snow_scene_status"),
          invoke<{ settings: { snowScene?: Partial<Prefs> } }>("get_gui_settings"),
        ]);
        if (!alive) return;
        setSupported(scene.supported);
        setStatus(scene);
        setPrefs({ ...DEFAULT_PREFS, ...(settings.settings?.snowScene ?? {}) });
      } catch {
        if (alive) setSupported(false);
      }
    })();
    return () => {
      alive = false;
    };
  }, []);

  // 跑着的时候每秒刷一次状态：帧率、粒子数、哪块屏幕暂停了。
  useEffect(() => {
    if (!supported || !prefs.enabled) return;
    let alive = true;
    const tick = async () => {
      try {
        const next = await invoke<Status>("snow_scene_status");
        if (alive) setStatus(next);
      } catch {
        // 下一拍再试。
      }
    };
    void tick();
    const timer = window.setInterval(tick, 1000);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [supported, prefs.enabled]);

  if (!supported) return null;

  const apply = async (change: Partial<Prefs>) => {
    setError(null);
    try {
      if (change.enabled !== undefined) {
        await invoke<Prefs>("snow_scene_set_enabled", { enabled: change.enabled });
        setPrefs((prev) => ({ ...prev, enabled: change.enabled ?? prev.enabled }));
      } else if (change.intensity !== undefined) {
        const next = await invoke<Prefs>("snow_scene_set_intensity", { intensity: change.intensity });
        setPrefs((prev) => ({ ...prev, intensity: next.intensity }));
      } else if (change.captureVisible !== undefined) {
        await invoke<Prefs>("snow_scene_set_capture_visible", { visible: change.captureVisible });
        setPrefs((prev) => ({ ...prev, captureVisible: change.captureVisible ?? prev.captureVisible }));
      }
      setStatus(await invoke<Status>("snow_scene_status"));
    } catch (cause) {
      setError(String(cause));
    }
  };

  const summon = async (who: "plow" | "santa") => {
    setError(null);
    try {
      await invoke(`snow_scene_summon_${who}`);
    } catch (cause) {
      setError(String(cause));
    }
  };

  const runningDisplays = status?.displays ?? [];
  const summary = !prefs.enabled
    ? "关着。打开后雪会落在所有窗口的顶边和屏幕底边，鼠标能把雪推开。"
    : status?.error
      ? status.error
      : runningDisplays.length === 0
        ? "正在准备显示器…"
        : runningDisplays
            .map((display) => {
              const name = display.width >= 2000 ? "外接屏" : "主屏";
              const state = display.paused ? `已暂停：${display.pausedLabel ?? PAUSE_LABELS[display.paused] ?? display.paused}` : `${Math.round(status?.fps ?? 0)} fps · ${display.particles} 粒`;
              return `${name} ${state}`;
            })
            .join(" · ");

  return (
    <section className="pt-8 first:pt-1" data-setting-id="snow-scene">
      <h2 className="text-sm font-medium text-ink-1">冬日雪景</h2>
      <p className="mt-1 max-w-xl text-sm leading-relaxed text-ink-3">
        雪落在窗口顶边和屏幕底边，积多了铲雪车会出来清；圣诞老人在窗口屋顶上散步，铲车一到就跳下去。鼠标划过能推雪。被全屏窗口盖住的屏幕会自动暂停。
      </p>
      <div className="mt-3 rounded-2xl border border-line bg-fill-weak px-4">
        <div className="divide-y divide-line">
          <Row title="开启雪景" description={summary} settingId="snow-scene-enabled">
            <Toggle label="开启雪景" on={prefs.enabled} onChange={(on) => void apply({ enabled: on })} />
          </Row>
          <Row title="雪量" description="档位越大雪花越密、风越大、积雪越快。" settingId="snow-scene-intensity">
            <Segmented<Intensity>
              label="Snow intensity"
              value={prefs.intensity}
              options={INTENSITIES}
              onChange={(intensity) => void apply({ intensity })}
            />
          </Row>
          <Row title="录屏时可见" description="默认对截屏和屏幕共享隐身，桌面操控的截图里不会出现雪。打开后录屏也能拍到。" settingId="snow-scene-capture-visible">
            <Toggle label="录屏时可见" on={prefs.captureVisible} onChange={(on) => void apply({ captureVisible: on })} />
          </Row>
          <div data-setting-id="snow-scene-summon" className="flex items-center justify-between gap-4 py-3.5">
            <div className="min-w-0">
              <h3 className="text-sm font-medium text-ink-1">叫他们出来</h3>
              <p className="mt-1 text-sm text-ink-3">等不及雪积厚，可以直接把铲车或圣诞老人叫出来。</p>
              {error ? <p className="mt-1 text-sm text-red-500">{error}</p> : null}
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <SecondaryButton onClick={() => void summon("plow")} disabled={!prefs.enabled}>
                铲雪车
              </SecondaryButton>
              <SecondaryButton onClick={() => void summon("santa")} disabled={!prefs.enabled}>
                圣诞老人
              </SecondaryButton>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
