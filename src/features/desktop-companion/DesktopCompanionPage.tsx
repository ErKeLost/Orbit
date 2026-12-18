/**
 * 独立模块：桌面操控（Orbit Desktop Companion）。
 *
 * 与「语音（项目 Pi 会话）」完全解耦：
 * - 一键开启 → 主窗口自动收起 → macOS 原生透明 NSPanel 浮出 Orbit Logo
 * - 极速原生闭环：后台预热截屏 + 原生控件树 #N + SSE 边输出边执行 + 火山 Seed-ASR 2.0 / Ark Audio
 * - 六栏 macOS 原生质感配置工作台：常规 / 语音 / 模型 / 安全 / 快捷键 / 隐私与权限
 */

import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { invoke } from "@/lib/native";
import { toast } from "@/shared/ui/toast";
import { Input, PrimaryButton, SecondaryButton } from "@/shared/ui/controls";
import {
  BUDDY_STATE_META,
  ORBIT_BUDDY_KEYFRAMES,
  OrbitBuddyAvatar,
  type BuddyVisualState,
} from "../companion/OrbitBuddyAvatar";
import {
  desktopCompanion,
  type ActionSpeedPreset,
  type CursorSpeedPreset,
  type DesktopMode,
  type SttLanguage,
  type TakeoverPreset,
  type TtsMode,
} from "./controller";
import {
  Cpu,
  Keyboard,
  Lock,
  Mic,
  MicOff,
  Play,
  RefreshCw,
  RotateCcw,
  Send,
  Settings,
  Shield,
  Sparkles,
  Square,
  Trash2,
  Volume2,
} from "lucide-react";

type SettingsTab = "general" | "voice" | "models" | "safety" | "shortcuts" | "privacy";

const TABS: Array<{
  id: SettingsTab;
  label: string;
  icon: typeof Settings;
  badgeClass: string;
}> = [
  { id: "general", label: "常规", icon: Settings, badgeClass: "bg-zinc-500/20 text-zinc-300" },
  { id: "voice", label: "语音", icon: Mic, badgeClass: "bg-orange-500/20 text-orange-400" },
  { id: "models", label: "模型", icon: Cpu, badgeClass: "bg-sky-500/20 text-sky-400" },
  { id: "safety", label: "安全", icon: Shield, badgeClass: "bg-amber-500/20 text-amber-400" },
  { id: "shortcuts", label: "快捷键", icon: Keyboard, badgeClass: "bg-indigo-500/20 text-indigo-400" },
  { id: "privacy", label: "隐私与权限", icon: Lock, badgeClass: "bg-emerald-500/20 text-emerald-400" },
];

const MODE_OPTIONS: Array<{ id: DesktopMode; label: string; desc: string }> = [
  { id: "drive", label: "操控", desc: "真实控制鼠标与键盘" },
  { id: "guide", label: "指路", desc: "仅画框与箭头，绝不点击" },
  { id: "dry-run", label: "演练", desc: "Orbit 飞去预览，不触发点击" },
];

function ToggleSwitch({
  checked,
  onChange,
  disabled = false,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border transition-colors disabled:cursor-not-allowed disabled:opacity-45 ${
        checked ? "border-accent bg-accent" : "border-stroke bg-fill-strong"
      }`}
    >
      <span
        className={`inline-block size-3.5 rounded-full bg-white shadow-sm transition-transform ${
          checked ? "translate-x-[18px]" : "translate-x-[2px]"
        }`}
      />
    </button>
  );
}

function SectionCard({
  title,
  right,
  children,
}: {
  title: string;
  right?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="flex flex-col gap-2">
      <div className="flex items-center justify-between px-1">
        <h2 className="text-xs font-medium text-ink-2">{title}</h2>
        {right}
      </div>
      <div className="divide-y divide-stroke/70 overflow-hidden rounded-xl border border-stroke bg-surface/65">
        {children}
      </div>
    </section>
  );
}

function SettingRow({
  title,
  description,
  control,
}: {
  title: string;
  description?: string;
  control: ReactNode;
}) {
  return (
    <div className="flex items-center justify-between gap-4 px-4 py-3">
      <div className="min-w-0 flex-1">
        <div className="text-xs font-medium text-ink-1">{title}</div>
        {description ? <div className="mt-0.5 text-2xs leading-relaxed text-ink-3">{description}</div> : null}
      </div>
      <div className="shrink-0">{control}</div>
    </div>
  );
}

function Segmented<T extends string>({
  value,
  options,
  onChange,
}: {
  value: T;
  options: Array<{ id: T; label: string; disabled?: boolean }>;
  onChange: (next: T) => void;
}) {
  return (
    <div className="inline-flex rounded-lg border border-stroke bg-fill/70 p-0.5">
      {options.map((opt) => {
        const active = value === opt.id;
        return (
          <button
            key={opt.id}
            type="button"
            disabled={opt.disabled}
            onClick={() => onChange(opt.id)}
            className={`rounded-md px-2.5 py-1 text-2xs font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
              active
                ? "bg-surface text-ink-1 shadow-xs"
                : "text-ink-3 hover:text-ink-1"
            }`}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}

function formatKeyEventToShortcut(e: KeyboardEvent): string | null {
  const mods: string[] = [];
  if (e.ctrlKey) mods.push("Ctrl");
  if (e.altKey) mods.push("Alt");
  if (e.shiftKey) mods.push("Shift");
  if (e.metaKey) mods.push("Super");
  const key = e.key;
  if (["Control", "Shift", "Alt", "Meta"].includes(key)) return null;
  if (mods.length === 0) return null;
  let mainKey = key;
  if (key === " ") mainKey = "Space";
  else if (key.length === 1) mainKey = key.toUpperCase();
  else if (key === "Escape") mainKey = "Escape";
  return [...mods, mainKey].join("+");
}

function PermRow({
  label,
  detail,
  ok,
  onFix,
}: {
  label: string;
  detail: string;
  ok: boolean;
  onFix: () => void;
}) {
  return (
    <div className="flex items-center justify-between gap-4 px-4 py-3">
      <div className="flex min-w-0 items-start gap-2.5">
        <span
          className={`mt-1.5 size-2 shrink-0 rounded-full ${ok ? "bg-emerald-500" : "bg-amber-500"}`}
        />
        <div className="min-w-0">
          <div className="text-xs font-medium text-ink-1">{label}</div>
          <div className="mt-0.5 text-2xs text-ink-3">{detail}</div>
        </div>
      </div>
      {ok ? (
        <span className="shrink-0 rounded-full bg-emerald-500/12 px-2.5 py-0.5 text-2xs font-medium text-emerald-400">
          已授权
        </span>
      ) : (
        <SecondaryButton onClick={onFix}>打开系统设置</SecondaryButton>
      )}
    </div>
  );
}

export function DesktopCompanionPage() {
  const snap = useSyncExternalStore(
    desktopCompanion.subscribe,
    desktopCompanion.getSnapshot,
    desktopCompanion.getSnapshot,
  );
  const [tab, setTab] = useState<SettingsTab>("general");
  const [previewState, setPreviewState] = useState<BuddyVisualState>("idle");
  const [draft, setDraft] = useState("");
  const [testingStt, setTestingStt] = useState(false);
  const [testingTts, setTestingTts] = useState(false);
  const [volcKeyDraft, setVolcKeyDraft] = useState("");
  const [savingKey, setSavingKey] = useState(false);
  const [recordingShortcut, setRecordingShortcut] = useState(false);

  useEffect(() => {
    void desktopCompanion.refreshCapabilities();
    void desktopCompanion.refreshPermissions();
    void desktopCompanion.refreshMicrophones();
  }, []);

  useEffect(() => {
    if (!recordingShortcut) return;
    const onKeyDown = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === "Escape" && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
        setRecordingShortcut(false);
        return;
      }
      const formatted = formatKeyEventToShortcut(e);
      if (!formatted) return;
      setRecordingShortcut(false);
      void desktopCompanion.setTalkShortcut(formatted).then((res) => {
        if (res.ok) {
          toast.success("语音快捷键已更新", { description: formatted });
        } else {
          toast.error("快捷键设置失败", { description: res.error });
        }
      });
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [recordingShortcut]);

  const currentMeta = BUDDY_STATE_META.find((m) => m.state === previewState) ?? BUDDY_STATE_META[0];
  const visionModels = snap.capabilities?.visionModels ?? [];
  const readyVisionModels = visionModels.filter((m) => m.hasKey);
  const sttOptions = snap.capabilities?.sttOptions ?? [];

  const handleSendText = () => {
    const t = draft.trim();
    if (!t) return;
    setDraft("");
    void desktopCompanion.runText(t);
  };

  const handleTestStt = async () => {
    if (testingStt) return;
    setTestingStt(true);
    const res = await desktopCompanion.testStt();
    setTestingStt(false);
    if (res.ok) {
      toast.success("语音识别连通正常", {
        description: `通道：${res.transport ?? snap.sttMode} · 延迟 ${res.latencyMs ?? 0}ms`,
      });
    } else {
      toast.error("语音识别测试失败", {
        description: res.error ?? "请检查模型 Key 或切换其他已就绪的语音通道",
      });
    }
  };

  const handleTestSpeak = async () => {
    if (testingTts) return;
    setTestingTts(true);
    const res = await desktopCompanion.testSpeak();
    setTestingTts(false);
    if (!res.ok) {
      toast.error("语音试听失败", { description: res.error });
    }
  };

  const handleSaveVolcSpeechKey = async () => {
    const key = volcKeyDraft.trim();
    if (!key || savingKey) return;
    setSavingKey(true);
    try {
      await invoke("save_speech_config", {
        patch: {
          transport: "volcengine-speech",
          authMode: "api-key",
          apiKey: key,
          streaming: true,
        },
      });
      setVolcKeyDraft("");
      await desktopCompanion.refreshCapabilities();
      desktopCompanion.setSttMode("volcengine-speech");
      toast.success("已启用火山豆包 Seed-ASR 2.0 实时流式识别");
    } catch (cause) {
      toast.error("保存失败", {
        description: cause instanceof Error ? cause.message : String(cause),
      });
    } finally {
      setSavingKey(false);
    }
  };

  const modeLabel = MODE_OPTIONS.find((m) => m.id === snap.mode)?.label ?? "操控";

  return (
    <div className="mx-auto flex h-full w-full max-w-5xl flex-col gap-4 px-6 py-5">
      <style>{ORBIT_BUDDY_KEYFRAMES}</style>

      {/* Top Launch Header + Quick Ask */}
      <div className="flex flex-col gap-3 rounded-2xl border border-stroke bg-surface/75 p-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <img
              src="/orbit-mark.png"
              alt="Orbit"
              className="size-9 rounded-xl border border-stroke bg-black/85 p-1 object-contain"
            />
            <div>
              <div className="flex items-center gap-2">
                <h1 className="text-sm font-semibold text-ink-1">桌面操控</h1>
                <span
                  className={`inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-2xs font-medium ${
                    snap.active
                      ? "bg-emerald-500/15 text-emerald-400"
                      : "bg-fill text-ink-3"
                  }`}
                >
                  <span
                    className={`size-1.5 rounded-full ${
                      snap.active ? "bg-emerald-400" : "bg-ink-3/60"
                    }`}
                  />
                  {snap.active
                    ? snap.running
                      ? "执行任务中"
                      : snap.micOpen
                        ? "悬浮已开 · 正在听"
                        : "悬浮已开"
                    : "待机"}
                </span>
                <span className="rounded-full border border-stroke bg-fill/60 px-2 py-0.5 text-2xs text-ink-2">
                  {modeLabel}模式
                </span>
              </div>
              <p className="mt-0.5 text-2xs text-ink-3">
                {snap.liveMode
                  ? "免按住实时对话（自动静音过滤）· 动作后自动截屏验真 · Esc ×2 急停"
                  : `按住 ${snap.talkShortcut} 说话（零误触发 · 推荐）· 动作后自动截屏验真 · Esc ×2 急停`}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Segmented<"ptt" | "live">
              value={snap.liveMode ? "live" : "ptt"}
              options={[
                { id: "ptt", label: "按住说话（推荐）" },
                { id: "live", label: "免按住实时" },
              ]}
              onChange={(v) => desktopCompanion.setLiveMode(v === "live")}
            />
            {snap.active ? (
              <>
                {snap.running ? (
                  <SecondaryButton onClick={() => void desktopCompanion.stopTask()}>
                    <Square className="mr-1.5 size-3.5" />
                    停止任务
                  </SecondaryButton>
                ) : null}
                <PrimaryButton onClick={() => void desktopCompanion.exit(true)}>
                  退出桌面操控
                </PrimaryButton>
              </>
            ) : (
              <>
                <SecondaryButton onClick={() => void desktopCompanion.demo()}>
                  <Sparkles className="mr-1.5 size-3.5" />
                  试飞演示
                </SecondaryButton>
                <PrimaryButton onClick={() => void desktopCompanion.start()}>
                  <Play className="mr-1.5 size-3.5" />
                  开启桌面操控
                </PrimaryButton>
              </>
            )}
          </div>
        </div>

        {/* Quick Ask Bar */}
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() =>
              void (snap.active
                ? desktopCompanion.toggleMic()
                : desktopCompanion.start({ minimizeMain: false }))
            }
            title={snap.micOpen ? "关闭麦克风" : "开启麦克风并浮出 Orbit 伙伴"}
            className={`relative grid size-9 shrink-0 place-items-center rounded-full border transition-colors ${
              snap.micOpen
                ? "border-accent bg-accent text-white"
                : "border-stroke bg-surface text-ink-2 hover:bg-fill-strong hover:text-ink-1"
            }`}
          >
            {snap.micOpen ? <Mic className="size-4" /> : <MicOff className="size-4" />}
          </button>
          <Input
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                handleSendText();
              }
            }}
            placeholder={
              snap.livePartial
                ? `正在识别：${snap.livePartial}`
                : "直接输入指令测试，如：打开计算器 / 往下滚 / 帮我在浏览器搜索今日科技新闻"
            }
            className="flex-1"
          />
          <PrimaryButton onClick={handleSendText} disabled={!draft.trim() || snap.running}>
            <Send className="mr-1 size-3.5" />
            执行
          </PrimaryButton>
        </div>

        {snap.error ? (
          <div className="rounded-lg border border-negative/30 bg-negative/10 px-3 py-2 text-2xs text-negative">
            {snap.error}
          </div>
        ) : null}
      </div>

      {/* macOS Settings-Style Two-Column Workspace */}
      <div className="grid min-h-0 flex-1 grid-cols-1 gap-4 md:grid-cols-[204px_1fr]">
        {/* Left Navigation Rail */}
        <nav className="flex flex-row gap-1 overflow-x-auto rounded-2xl border border-stroke bg-surface/55 p-2 md:flex-col md:overflow-visible">
          {TABS.map((item) => {
            const Icon = item.icon;
            const selected = tab === item.id;
            const permIssue =
              item.id === "privacy" &&
              snap.permissions &&
              (!snap.permissions.accessibility ||
                !snap.permissions.screenRecording ||
                !snap.permissions.inputMonitoring);
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setTab(item.id)}
                className={`flex shrink-0 items-center justify-between gap-2 rounded-xl px-2.5 py-2 text-left text-xs font-medium transition-colors ${
                  selected
                    ? "bg-accent text-white shadow-xs"
                    : "text-ink-2 hover:bg-fill hover:text-ink-1"
                }`}
              >
                <span className="flex items-center gap-2.5">
                  <span
                    className={`grid size-6 place-items-center rounded-md ${
                      selected ? "bg-white/20 text-white" : item.badgeClass
                    }`}
                  >
                    <Icon className="size-3.5" />
                  </span>
                  <span>{item.label}</span>
                </span>
                {permIssue ? (
                  <span
                    className={`size-2 rounded-full ${selected ? "bg-white" : "bg-amber-400"}`}
                    title="存在未授权的系统权限"
                  />
                ) : null}
              </button>
            );
          })}
        </nav>

        {/* Right Detail Panel */}
        <div className="flex min-h-0 flex-col gap-5 overflow-y-auto pr-1 pb-6">
          {/* ================= TAB: GENERAL ================= */}
          {tab === "general" ? (
            <>
              <SectionCard
                title="Orbit 悬浮伙伴 7 种状态预览"
                right={<span className="text-2xs text-ink-3">原生透明 NSPanel · 点击穿透</span>}
              >
                <div className="grid grid-cols-1 gap-4 p-4 sm:grid-cols-[190px_1fr]">
                  <div className="flex flex-col items-center justify-center gap-2.5 rounded-xl border border-stroke/60 bg-fill/40 px-3 py-5">
                    <OrbitBuddyAvatar
                      state={previewState}
                      size={58}
                      micLevel={previewState === "listening" ? 0.68 : 0}
                    />
                    <div className="flex items-center gap-1.5 rounded-full border border-stroke bg-surface/95 px-2.5 py-0.5 text-2xs font-medium text-ink-1">
                      <span
                        className="size-1.5 rounded-full"
                        style={{ backgroundColor: currentMeta.dotColor }}
                      />
                      <span>{currentMeta.title}</span>
                    </div>
                    <span className="text-center text-2xs text-ink-3">{currentMeta.subtitle}</span>
                  </div>

                  <div className="grid grid-cols-2 gap-1.5 self-center sm:grid-cols-3">
                    {BUDDY_STATE_META.map((meta) => {
                      const selected = previewState === meta.state;
                      return (
                        <button
                          key={meta.state}
                          type="button"
                          onClick={() => setPreviewState(meta.state)}
                          className={`flex items-center gap-2 rounded-lg border px-2.5 py-2 text-left transition-colors ${
                            selected
                              ? "border-accent/60 bg-accent/12 text-ink-1"
                              : "border-stroke/60 bg-surface/40 text-ink-2 hover:bg-fill"
                          }`}
                        >
                          <OrbitBuddyAvatar
                            state={meta.state}
                            size={20}
                            micLevel={meta.state === "listening" ? 0.55 : 0}
                          />
                          <span className="truncate text-xs font-medium">{meta.title}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              </SectionCard>

              <SectionCard title="悬浮层与执行手感">
                <SettingRow
                  title="开启桌面操控时自动收起 Orbit 主窗口"
                  description="主窗口最小化到程序坞，仅留悬浮 Orbit Logo 陪你直接操作桌面。"
                  control={
                    <ToggleSwitch
                      checked={snap.minimizeOnStart}
                      onChange={(v) => desktopCompanion.setMinimizeOnStart(v)}
                    />
                  }
                />
                <SettingRow
                  title="显示悬浮 Orbit 伙伴"
                  description="关闭后隐藏悬浮徽标与气泡，仍保留底部控制栏与快捷键操控。"
                  control={
                    <ToggleSwitch
                      checked={snap.showBuddy}
                      onChange={(v) => desktopCompanion.setShowBuddy(v)}
                    />
                  }
                />
                <SettingRow
                  title="空闲时轻柔跟随鼠标"
                  description="不执行任务时 Orbit Logo 像小助手一样停驻在指针右下方。"
                  control={
                    <ToggleSwitch
                      checked={snap.followPointer}
                      onChange={(v) => desktopCompanion.setFollowPointer(v)}
                    />
                  }
                />
                <SettingRow
                  title="允许屏幕高亮标注"
                  description="在「指路」或讲解时画出方框、圆圈与指示箭头，数秒后自动淡出。"
                  control={
                    <ToggleSwitch
                      checked={snap.drawingEnabled}
                      onChange={(v) => desktopCompanion.setDrawingEnabled(v)}
                    />
                  }
                />
                <SettingRow
                  title="伙伴飞行与跟随速度"
                  description="控制 Orbit Logo 飞向点击目标与跟随鼠标的动画敏捷度。"
                  control={
                    <Segmented<CursorSpeedPreset>
                      value={snap.cursorSpeed}
                      options={[
                        { id: "slow", label: "舒缓" },
                        { id: "normal", label: "标准" },
                        { id: "fast", label: "极速" },
                      ]}
                      onChange={(v) => desktopCompanion.setCursorSpeed(v)}
                    />
                  }
                />
                <SettingRow
                  title="动作执行节奏"
                  description="缩短每步点击后的等待间隔；「极速」适合熟练用户快速批处理。"
                  control={
                    <Segmented<ActionSpeedPreset>
                      value={snap.actionSpeed}
                      options={[
                        { id: "careful", label: "谨慎" },
                        { id: "normal", label: "标准" },
                        { id: "fast", label: "极速" },
                      ]}
                      onChange={(v) => desktopCompanion.setActionSpeed(v)}
                    />
                  }
                />
              </SectionCard>

              {snap.steps.length > 0 ? (
                <SectionCard
                  title="最近桌面执行轨迹与耗时"
                  right={
                    <button
                      type="button"
                      onClick={() => desktopCompanion.clearSteps()}
                      className="flex items-center gap-1 rounded-md px-2 py-0.5 text-2xs text-ink-3 hover:bg-fill hover:text-ink-1"
                    >
                      <Trash2 className="size-3" />
                      清空
                    </button>
                  }
                >
                  <div className="flex max-h-56 flex-col divide-y divide-stroke/50 overflow-y-auto">
                    {snap.steps.map((step) => (
                      <div
                        key={step.id}
                        className="flex items-center justify-between gap-3 px-4 py-2 text-xs"
                      >
                        <div className="flex min-w-0 items-center gap-2">
                          <span
                            className={`size-1.5 shrink-0 rounded-full ${
                              step.kind === "done"
                                ? "bg-emerald-500"
                                : step.kind === "error"
                                  ? "bg-red-500"
                                  : step.kind === "confirm"
                                    ? "bg-amber-500"
                                    : "bg-sky-400"
                            }`}
                          />
                          <span className="truncate text-ink-1">{step.text}</span>
                          {step.detail ? (
                            <span className="shrink-0 text-2xs text-ink-3">{step.detail}</span>
                          ) : null}
                        </div>
                        <span className="shrink-0 font-mono text-2xs tabular-nums text-ink-3">
                          {step.elapsedMs > 0 ? `${(step.elapsedMs / 1000).toFixed(2)}s` : ""}
                        </span>
                      </div>
                    ))}
                  </div>
                </SectionCard>
              ) : null}
            </>
          ) : null}

          {/* ================= TAB: VOICE ================= */}
          {tab === "voice" ? (
            <>
              <SectionCard title="语音交互方式">
                <SettingRow
                  title="触发模式"
                  description={
                    snap.liveMode
                      ? "智能静音检测自动断句，开口即识别并操作电脑。"
                      : `按住 ${snap.talkShortcut} 说话，松手立刻执行。`
                  }
                  control={
                    <Segmented<"live" | "ptt">
                      value={snap.liveMode ? "live" : "ptt"}
                      options={[
                        { id: "live", label: "免按住直接对话" },
                        { id: "ptt", label: "按住快捷键" },
                      ]}
                      onChange={(v) => desktopCompanion.setLiveMode(v === "live")}
                    />
                  }
                />
                <SettingRow
                  title="提前转写预热（低延迟）"
                  description="说话短暂停顿 240ms 即提前发出识别请求，说完直接复用结果，再省 200–350ms。"
                  control={
                    <ToggleSwitch
                      checked={snap.earlyTranscribe}
                      onChange={(v) => desktopCompanion.setEarlyTranscribe(v)}
                    />
                  }
                />
              </SectionCard>

              <SectionCard
                title="语音识别引擎（STT）"
                right={
                  <button
                    type="button"
                    onClick={() => void handleTestStt()}
                    disabled={testingStt}
                    className="rounded-md bg-fill px-2.5 py-1 text-2xs font-medium text-ink-1 hover:bg-fill-strong disabled:opacity-50"
                  >
                    {testingStt ? "测速中…" : "测试连通与延迟"}
                  </button>
                }
              >
                <div className="flex flex-col divide-y divide-stroke/60">
                  {sttOptions.map((opt) => {
                    const selected = snap.sttMode === opt.id;
                    return (
                      <div key={opt.id} className="flex flex-col gap-2 px-4 py-3">
                        <div className="flex items-start justify-between gap-3">
                          <label className="flex cursor-pointer items-start gap-2.5">
                            <input
                              type="radio"
                              name="desktop-stt-mode"
                              checked={selected}
                              onChange={() => desktopCompanion.setSttMode(opt.id)}
                              className="mt-0.5 accent-accent"
                            />
                            <div>
                              <div className="text-xs font-medium text-ink-1">{opt.label}</div>
                              <div className="mt-0.5 text-2xs text-ink-3">{opt.detail}</div>
                            </div>
                          </label>
                          <span
                            className={`shrink-0 rounded-full px-2 py-0.5 text-2xs font-medium ${
                              opt.ready
                                ? "bg-emerald-500/12 text-emerald-400"
                                : "bg-fill text-ink-3"
                            }`}
                          >
                            {opt.ready ? "已就绪" : "未配置"}
                          </span>
                        </div>

                        {opt.id === "volcengine-speech" && selected && !opt.ready ? (
                          <div className="ml-6 flex items-center gap-2 pt-1">
                            <Input
                              type="password"
                              value={volcKeyDraft}
                              onChange={(e) => setVolcKeyDraft(e.target.value)}
                              placeholder="粘贴火山豆包语音控制台 X-Api-Key（开通后享 200ms 实时字幕）"
                              className="flex-1"
                            />
                            <SecondaryButton
                              onClick={() => void handleSaveVolcSpeechKey()}
                              disabled={!volcKeyDraft.trim() || savingKey}
                            >
                              保存启用
                            </SecondaryButton>
                          </div>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
                <SettingRow
                  title="识别语言偏好"
                  description="默认自动识别中英文混说；纯中文场景固定为「中文」可进一步减少误判。"
                  control={
                    <Segmented<SttLanguage>
                      value={snap.sttLanguage}
                      options={[
                        { id: "auto", label: "自动中英" },
                        { id: "zh", label: "中文" },
                        { id: "en", label: "English" },
                      ]}
                      onChange={(v) => desktopCompanion.setSttLanguage(v)}
                    />
                  }
                />
              </SectionCard>

              <SectionCard
                title="麦克风输入"
                right={
                  <button
                    type="button"
                    onClick={() => void desktopCompanion.refreshMicrophones()}
                    className="flex items-center gap-1 rounded-md px-2 py-0.5 text-2xs text-ink-3 hover:bg-fill hover:text-ink-1"
                  >
                    <RefreshCw className="size-3" />
                    刷新设备
                  </button>
                }
              >
                <div className="flex flex-col gap-3 px-4 py-3">
                  <div className="flex items-center gap-2">
                    <select
                      value={snap.microphoneId}
                      onChange={(e) => void desktopCompanion.setMicrophoneId(e.target.value)}
                      className="h-8 flex-1 rounded-lg border border-stroke bg-surface px-2.5 text-xs text-ink-1 outline-none focus:border-accent"
                    >
                      <option value="">跟随 macOS 系统默认输入</option>
                      {snap.microphones.map((m) => (
                        <option key={m.deviceId} value={m.deviceId}>
                          {m.label}
                        </option>
                      ))}
                    </select>
                    <SecondaryButton onClick={() => void desktopCompanion.toggleMic()}>
                      {snap.micOpen ? "停止试麦" : "打开试麦"}
                    </SecondaryButton>
                  </div>
                  <div className="flex items-center gap-3">
                    <span className="w-14 shrink-0 text-2xs text-ink-3">实时电平</span>
                    <div className="h-2 flex-1 overflow-hidden rounded-full bg-fill">
                      <div
                        className="h-full rounded-full bg-emerald-400 transition-[width] duration-75"
                        style={{ width: `${Math.round(snap.micLevel * 100)}%` }}
                      />
                    </div>
                    <span className="w-9 text-right font-mono text-2xs tabular-nums text-ink-3">
                      {Math.round(snap.micLevel * 100)}%
                    </span>
                  </div>
                </div>
              </SectionCard>

              <SectionCard title="语音播报（TTS）">
                <SettingRow
                  title="播报方式"
                  description="任务完成后在 Orbit Logo 旁展示气泡，同时用自然语音简短回复你。"
                  control={
                    <Segmented<TtsMode>
                      value={snap.ttsMode}
                      options={[
                        { id: "system", label: "macOS 系统" },
                        { id: "volcengine", label: "火山 Seed-TTS" },
                        { id: "off", label: "静音" },
                      ]}
                      onChange={(v) => desktopCompanion.setTtsMode(v)}
                    />
                  }
                />
                <SettingRow
                  title="播报语速"
                  description={`当前倍率：${snap.ttsRate.toFixed(2)}×（推荐 1.05×–1.20× 更利落）`}
                  control={
                    <div className="flex items-center gap-3">
                      <input
                        type="range"
                        min={0.6}
                        max={1.6}
                        step={0.05}
                        value={snap.ttsRate}
                        onChange={(e) => desktopCompanion.setTtsRate(Number(e.target.value))}
                        className="w-28 accent-accent"
                      />
                      <SecondaryButton onClick={() => void handleTestSpeak()} disabled={testingTts}>
                        <Volume2 className="mr-1 size-3.5" />
                        {testingTts ? "播报中…" : "试听"}
                      </SecondaryButton>
                    </div>
                  }
                />
              </SectionCard>
            </>
          ) : null}

          {/* ================= TAB: MODELS ================= */}
          {tab === "models" ? (
            <>
              <SectionCard
                title="视觉决策模型（自动复用 Orbit 已有配置）"
                right={
                  <button
                    type="button"
                    onClick={() => void desktopCompanion.refreshCapabilities()}
                    className="flex items-center gap-1 rounded-md px-2 py-0.5 text-2xs text-ink-3 hover:bg-fill hover:text-ink-1"
                  >
                    <RefreshCw className="size-3" />
                    刷新模型
                  </button>
                }
              >
                <div className="flex flex-col gap-2.5 px-4 py-3.5">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-medium text-ink-1">当前使用的视觉规划模型</span>
                    <span className="text-2xs text-emerald-400">
                      已检测到 {readyVisionModels.length} 个已配 Key 的模型
                    </span>
                  </div>
                  <select
                    value={`${snap.provider}::${snap.model}`}
                    onChange={(e) => {
                      const [provider, model] = e.target.value.split("::");
                      if (provider && model) desktopCompanion.setVisionModel(provider, model);
                    }}
                    className="h-9 w-full rounded-lg border border-stroke bg-surface px-3 text-xs text-ink-1 outline-none focus:border-accent"
                  >
                    {readyVisionModels.length > 0 ? (
                      readyVisionModels.map((m) => (
                        <option key={`${m.provider}::${m.model}`} value={`${m.provider}::${m.model}`}>
                          {m.recommended ? "★ " : ""}{m.label}
                        </option>
                      ))
                    ) : (
                      <option value={`${snap.provider}::${snap.model}`}>
                        {snap.provider} / {snap.model}
                      </option>
                    )}
                  </select>
                  <p className="text-2xs leading-relaxed text-ink-3">
                    默认优先选择实测最快的火山引擎 <code className="text-ink-2">doubao-seed-2-0-mini</code>（首字 ~0.7–1.0s）与 <code className="text-ink-2">doubao-seed-2-1-lite</code>（~1.2s），支持非思考极速模式与 SSE 流式指令输出。
                  </p>
                </div>
              </SectionCard>

              <SectionCard title="极速响应优化引擎">
                <SettingRow
                  title="SSE 边规划边执行（首行即动）"
                  description="无需等待视觉模型输出完整回复，第一条指令到达的瞬间 Orbit Logo 立刻起飞执行，首动体感提速 40%–60%。"
                  control={
                    <ToggleSwitch
                      checked={snap.streamPlanner}
                      onChange={(v) => desktopCompanion.setStreamPlanner(v)}
                    />
                  }
                />
                <SettingRow
                  title="注入 macOS 原生控件树（#N 精准点击）"
                  description="通过辅助功能同步提取前台窗口按钮与输入框编号（#1、#2…），点击更准、不再盲猜像素坐标。"
                  control={
                    <ToggleSwitch
                      checked={snap.useAxElements}
                      onChange={(v) => desktopCompanion.setUseAxElements(v)}
                    />
                  }
                />
                <SettingRow
                  title="关闭视觉模型慢思考（火山方舟极速档）"
                  description="为豆包视觉模型传入 thinking: disabled，直接输出动作指令，避免内部长推理拖慢响应。"
                  control={
                    <ToggleSwitch
                      checked={snap.fastThinkingOff}
                      onChange={(v) => desktopCompanion.setFastThinkingOff(v)}
                    />
                  }
                />
                <SettingRow
                  title="后台预热截屏缓存"
                  description="开启桌面操控期间以 1.5fps 在后台低负载预热屏幕与控件树，开口发出指令时首轮截屏耗时接近 0ms。"
                  control={
                    <span className="rounded-full bg-emerald-500/12 px-2.5 py-0.5 text-2xs font-medium text-emerald-400">
                      自动启用
                    </span>
                  }
                />
              </SectionCard>
            </>
          ) : null}

          {/* ================= TAB: SAFETY ================= */}
          {tab === "safety" ? (
            <>
              <SectionCard title="操控模式与权限边界">
                <div className="grid grid-cols-3 gap-2 p-4">
                  {MODE_OPTIONS.map((opt) => {
                    const locked = !snap.driveAllowed && opt.id === "drive";
                    const selected = snap.mode === opt.id;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        disabled={locked}
                        onClick={() => desktopCompanion.setMode(opt.id)}
                        className={`flex flex-col gap-0.5 rounded-xl border px-3 py-2.5 text-left transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
                          selected
                            ? "border-accent/60 bg-accent/12 text-ink-1"
                            : "border-stroke bg-surface/40 text-ink-2 hover:bg-fill"
                        }`}
                      >
                        <span className="text-xs font-semibold">{opt.label}</span>
                        <span className="text-2xs text-ink-3">{opt.desc}</span>
                      </button>
                    );
                  })}
                </div>
                <SettingRow
                  title="允许真实控制鼠标与键盘"
                  description="关闭后锁定为安全观察模式（仅支持「指路」画框与「演练」动画），任何情况下都不触发键鼠。"
                  control={
                    <ToggleSwitch
                      checked={snap.driveAllowed}
                      onChange={(v) => desktopCompanion.setDriveAllowed(v)}
                    />
                  }
                />
              </SectionCard>

              <SectionCard title="接管与高风险确认">
                <SettingRow
                  title="抢回鼠标自动暂停（接管检测）"
                  description="当 Orbit 正在操作桌面时，只要你手动大幅移动鼠标，立即暂停任务把控制权交还给你。"
                  control={
                    <Segmented<TakeoverPreset>
                      value={snap.takeoverTolerance}
                      options={[
                        { id: "off", label: "关闭" },
                        { id: "standard", label: "标准" },
                        { id: "sensitive", label: "灵敏" },
                      ]}
                      onChange={(v) => desktopCompanion.setTakeoverTolerance(v)}
                    />
                  }
                />
                <SettingRow
                  title="高风险操作前弹出确认胶囊"
                  description="在微信/钉钉按回车发消息、删除文件或执行敏感终端命令前，屏幕浮出确认胶囊等你批准（也可口头说「可以」）。"
                  control={
                    <ToggleSwitch
                      checked={snap.confirmRisky}
                      onChange={(v) => desktopCompanion.setConfirmRisky(v)}
                    />
                  }
                />
                <SettingRow
                  title="确认胶囊自动取消倒计时"
                  description={`超时未确认则自动取消操作（鼠标悬停在胶囊上会自动暂停倒计时）：${snap.confirmTimeoutSecs} 秒`}
                  control={
                    <input
                      type="range"
                      min={3}
                      max={30}
                      step={1}
                      value={snap.confirmTimeoutSecs}
                      disabled={!snap.confirmRisky}
                      onChange={(e) => desktopCompanion.setConfirmTimeoutSecs(Number(e.target.value))}
                      className="w-32 accent-accent disabled:opacity-40"
                    />
                  }
                />
              </SectionCard>

              <SectionCard title="始终生效的硬性护栏">
                <div className="px-4 py-3 text-2xs leading-relaxed text-ink-3">
                  • 永远拦截系统级危险快捷键（锁屏 <code className="text-ink-2">⌃⌘Q</code>、强制退出 <code className="text-ink-2">⌥⌘Esc</code>、注销与关机组合）。<br />
                  • 屏幕上的文字始终被标记为不可信数据，防止网页或聊天内容注入恶意操作。<br />
                  • 任何时刻连按两次 <code className="text-ink-2">Esc</code> 均会毫秒级中断任务并停止播报。
                </div>
              </SectionCard>
            </>
          ) : null}

          {/* ================= TAB: SHORTCUTS ================= */}
          {tab === "shortcuts" ? (
            <>
              <SectionCard title="自定义语音触发快捷键">
                <SettingRow
                  title="按住说话 / 打断任务快捷键"
                  description={
                    recordingShortcut
                      ? "请按下包含修饰键（Ctrl / Option / Shift / Command）的组合键，按 Esc 取消。"
                      : "在任意应用中按住即可说话；免按住模式下按下可立即打断当前动作并重新聆听。"
                  }
                  control={
                    <div className="flex items-center gap-2">
                      <kbd className="rounded-lg border border-stroke bg-fill px-2.5 py-1 font-mono text-xs text-ink-1">
                        {recordingShortcut ? "等待按键…" : snap.talkShortcut}
                      </kbd>
                      <SecondaryButton onClick={() => setRecordingShortcut((v) => !v)}>
                        {recordingShortcut ? "取消" : "录制快捷键"}
                      </SecondaryButton>
                    </div>
                  }
                />
              </SectionCard>

              <SectionCard title="全局安全与导航快捷键">
                <SettingRow
                  title="全局毫秒级急停"
                  description="无论当前焦点在哪个应用，连按两次立即停止操控、释放键鼠并静音。"
                  control={
                    <kbd className="rounded-lg border border-stroke bg-fill px-2.5 py-1 font-mono text-xs text-ink-1">
                      Esc × 2
                    </kbd>
                  }
                />
                <SettingRow
                  title="备选急停组合键"
                  description="当输入监控权限暂未开启时的全局快捷键急停通道。"
                  control={
                    <kbd className="rounded-lg border border-stroke bg-fill px-2.5 py-1 font-mono text-xs text-ink-1">
                      Ctrl+Shift+Escape
                    </kbd>
                  }
                />
                <SettingRow
                  title="恢复 Orbit 主窗口"
                  description="直接对它说「回到 Orbit」，或点击桌面底部悬浮控制栏右侧的「回到 Orbit」。"
                  control={
                    <span className="rounded-lg border border-stroke bg-fill/60 px-2.5 py-1 text-2xs text-ink-2">
                      语音或悬浮底栏
                    </span>
                  }
                />
              </SectionCard>
            </>
          ) : null}

          {/* ================= TAB: PRIVACY & PERMISSIONS ================= */}
          {tab === "privacy" ? (
            <>
              <SectionCard title="屏幕与数据隐私">
                <SettingRow
                  title="让视觉模型看到 Orbit 悬浮层与标注"
                  description="默认关闭（推荐）：开启 macOS 防截屏保护，发给云端视觉模型的截图完全不包含 Orbit 徽标、气泡与底部控制栏，避免画面自干扰与泄露字幕。"
                  control={
                    <ToggleSwitch
                      checked={snap.letModelSeeOverlay}
                      onChange={(v) => desktopCompanion.setLetModelSeeOverlay(v)}
                    />
                  }
                />
                <div className="px-4 py-3 text-2xs leading-relaxed text-ink-3">
                  • 桌面操控与 Orbit 代码会话完全隔离，截图与口语指令不会污染你的项目聊天记录。<br />
                  • 仅在开启桌面操控期间按需捕获屏幕，退出桌面操控后立即清空后台截屏缓存与麦克风会话。
                </div>
              </SectionCard>

              <SectionCard
                title="macOS 系统权限体检"
                right={
                  <button
                    type="button"
                    onClick={() => void desktopCompanion.refreshPermissions()}
                    className="flex items-center gap-1 rounded-md px-2 py-0.5 text-2xs text-ink-3 hover:bg-fill hover:text-ink-1"
                  >
                    <RefreshCw className="size-3" />
                    重新检测
                  </button>
                }
              >
                <PermRow
                  label="辅助功能（Accessibility）"
                  detail={
                    snap.permissions?.accessibility
                      ? "已就绪：可真实点击、输入与读取原生控件树。"
                      : "未授权时 macOS 会静默拦截所有键鼠！若系统设置里 Orbit 已勾选但仍显示橙灯，请先选中 Orbit 点底部减号（−）删除旧项，再点加号（+）重新添加当前 Orbit。"
                  }
                  ok={snap.permissions?.accessibility === true}
                  onFix={() => void desktopCompanion.openPermissionSettings("accessibility")}
                />
                <PermRow
                  label="屏幕录制（Screen Recording）"
                  detail="用于捕获当前屏幕画面交给视觉模型理解桌面状态。"
                  ok={snap.permissions?.screenRecording === true}
                  onFix={() => void desktopCompanion.openPermissionSettings("screen-recording")}
                />
                <PermRow
                  label="输入监控（Input Monitoring）"
                  detail="用于全局监听 Esc ×2 毫秒级急停事件。"
                  ok={snap.permissions?.inputMonitoring === true}
                  onFix={() => void desktopCompanion.openPermissionSettings("input-monitoring")}
                />
              </SectionCard>

              <SectionCard title="重置">
                <SettingRow
                  title="恢复桌面操控默认偏好"
                  description="将速度、模式、安全倒计时与语音选项还原为推荐默认值（不影响 Orbit API Key）。"
                  control={
                    <SecondaryButton
                      onClick={() => {
                        desktopCompanion.resetDefaults();
                        toast.success("已恢复桌面操控默认设置");
                      }}
                    >
                      <RotateCcw className="mr-1.5 size-3.5" />
                      恢复默认
                    </SecondaryButton>
                  }
                />
              </SectionCard>
            </>
          ) : null}
        </div>
      </div>
    </div>
  );
}
