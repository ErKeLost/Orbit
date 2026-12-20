/**
 * 独立模块：桌面操控（Orbit Desktop Companion）。
 *
 * 复用 Orbit 自身设计语言与组件词汇（`@/shared/ui/controls`、`ProviderMark`、
 * `ModelLogo`、`@/shared/ui/icons` 与 `OrbitBuddyAvatar`），无自造控件、无多余装饰。
 */

import { useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { invoke } from "@/lib/native";
import { toast } from "@/shared/ui/toast";
import {
  Card,
  Disclosure,
  Group,
  Input,
  Notice,
  PrimaryButton,
  Row,
  SecondaryButton,
  Segmented,
  Select,
  Slider,
  Toggle,
} from "@/shared/ui/controls";
import {
  AppWindow,
  Bot,
  Check,
  Clock,
  CursorMagicSelection,
  Keyboard,
  Lock,
  Play,
  RefreshCw,
  RotateCcw,
  Shield,
  SlidersHorizontal,
  Sparkles,
  Square,
  Terminal,
  Trash,
  Voice,
  type IconComponent,
} from "@/shared/ui/icons";
import { ProviderMark } from "@/components/ProviderLogo";
import { ModelLogo } from "@/components/ModelMeta";
import "@/styles/provider-page.css";
import {
  BUDDY_STATE_META,
  ORBIT_BUDDY_KEYFRAMES,
  OrbitBuddyAvatar,
  type BuddyVisualState,
} from "./OrbitBuddyAvatar";
import {
  ConsentModal,
  FloatingCommandBox,
  HistoryTabPanel,
  McpServerGroup,
  OnboardingWizardCard,
} from "./CompanionPanels";
import {
  desktopCompanion,
  validateGlobalShortcut,
  type ActionSpeedPreset,
  type CaptureScope,
  type CursorSpeedPreset,
  type DeciderMode,
  type DesktopMode,
  type SttLanguage,
  type TakeoverPreset,
  type TtsMode,
  type VoiceEngineMode,
} from "./controller";
import { Copy, Download, Mic, MicOff, Radio, Send, Volume2 } from "lucide-react";

type SettingsTab = "general" | "history" | "voice" | "models" | "safety" | "shortcuts" | "privacy";

const NAV_TABS: Array<{ id: SettingsTab; label: string; icon: IconComponent }> = [
  { id: "general", label: "常规", icon: SlidersHorizontal },
  { id: "history", label: "历史与计时", icon: Clock },
  { id: "voice", label: "语音与 Live", icon: Voice },
  { id: "models", label: "模型与 MCP", icon: Bot },
  { id: "safety", label: "安全", icon: Shield },
  { id: "shortcuts", label: "快捷键", icon: Keyboard },
  { id: "privacy", label: "隐私与权限", icon: Lock },
];

const MODE_OPTIONS: Array<{ id: DesktopMode; label: string; desc: string }> = [
  { id: "drive", label: "操控", desc: "真实控制鼠标与键盘" },
  { id: "background", label: "后台", desc: "不抢鼠标与前台焦点，静默操作后台窗口" },
  { id: "guide", label: "指路", desc: "仅标注方框、步骤编号与箭头，不点击" },
  { id: "dry-run", label: "演练", desc: "Orbit 飞往落点预览，不触发键鼠" },
];

const CAPTURE_SCOPE_OPTIONS: Array<{ value: CaptureScope; label: string }> = [
  { value: "screen", label: "整个屏幕" },
  { value: "app", label: "单应用私密" },
];

const DECIDER_MODE_OPTIONS: Array<{ value: DeciderMode; label: string; description: string }> = [
  { value: "auto", label: "自动优选（Auto）", description: "Jev → OpenAI Decisions → Gemini Decisions → 本地 11 语启发式" },
  { value: "openai-decision", label: "OpenAI Decisions (gpt-6-luna)", description: "Freefall 默认零输出 Token 裁判" },
  { value: "jev", label: "TypeSafe Jev (System One)", description: "图文毫秒级极速裁判" },
  { value: "jev-openrouter", label: "Jev via OpenRouter", description: "通过 OpenRouter 调用 typesafe/jev-1.14" },
  { value: "gemini-decision", label: "Google Gemini Decisions", description: "gemini-decision-2（仅计输入 Token）" },
  { value: "nemotron", label: "NVIDIA Nemotron 3.5", description: "自建文本极速决策服务（视觉动作自动叠加本地兜底）" },
  { value: "structured", label: "Structured Vision LLM", description: "任意视觉模型严格 JSON 裁决" },
  { value: "local", label: "仅本地 11 语启发式", description: "纯离线零上传，NFKC + 同形异字反混淆" },
];

const VOICE_ENGINE_OPTIONS: Array<{ value: VoiceEngineMode; label: string }> = [
  { value: "ptt", label: "按住说话" },
  { value: "live-vad", label: "自动收音" },
  { value: "realtime-live", label: "实时 Live" },
];

const CURSOR_SPEED_OPTIONS: Array<{ value: CursorSpeedPreset; label: string }> = [
  { value: "slow", label: "舒缓" },
  { value: "normal", label: "标准" },
  { value: "fast", label: "极速" },
];

const ACTION_SPEED_OPTIONS: Array<{ value: ActionSpeedPreset; label: string }> = [
  { value: "careful", label: "谨慎" },
  { value: "normal", label: "标准" },
  { value: "fast", label: "极速" },
];

const TAKEOVER_OPTIONS: Array<{ value: TakeoverPreset; label: string }> = [
  { value: "off", label: "关闭" },
  { value: "standard", label: "标准" },
  { value: "sensitive", label: "灵敏" },
];

const STT_LANGUAGE_OPTIONS: Array<{ value: SttLanguage; label: string }> = [
  { value: "auto", label: "自动中英" },
  { value: "zh", label: "中文" },
  { value: "en", label: "English" },
];

const TTS_MODE_OPTIONS: Array<{ value: TtsMode; label: string }> = [
  { value: "system", label: "系统原生" },
  { value: "openai", label: "OpenAI" },
  { value: "elevenlabs", label: "ElevenLabs" },
  { value: "rime", label: "Rime" },
  { value: "volcengine", label: "豆包 TTS" },
  { value: "off", label: "静音" },
];

const CODE_KEY_MAP: Record<string, string> = {
  Space: "Space",
  Escape: "Escape",
  Enter: "Enter",
  Tab: "Tab",
  Backspace: "Backspace",
  Delete: "Delete",
  Minus: "-",
  Equal: "=",
  BracketLeft: "[",
  BracketRight: "]",
  Backslash: "\\",
  Semicolon: ";",
  Quote: "'",
  Backquote: "`",
  Comma: ",",
  Period: ".",
  Slash: "/",
  ArrowUp: "Up",
  ArrowDown: "Down",
  ArrowLeft: "Left",
  ArrowRight: "Right",
};

/**
 * Formats a DOM KeyboardEvent using physical `e.code` rather than `e.key`
 * so macOS Option/Alt combos record `Alt+S` / `Alt+Space` instead of composed glyphs.
 */
function formatKeyEventToShortcut(e: KeyboardEvent): string | null {
  const mods: string[] = [];
  if (e.ctrlKey) mods.push("Ctrl");
  if (e.altKey) mods.push("Alt");
  if (e.shiftKey) mods.push("Shift");
  if (e.metaKey) mods.push("Super");
  if (mods.length === 0) return null;

  const code = e.code || "";
  if (
    code.startsWith("Control") ||
    code.startsWith("Shift") ||
    code.startsWith("Alt") ||
    code.startsWith("Meta") ||
    ["Control", "Shift", "Alt", "Meta"].includes(e.key)
  ) {
    return null;
  }

  let mainKey: string | null = null;
  if (/^Key[A-Z]$/.test(code)) mainKey = code.slice(3);
  else if (/^Digit[0-9]$/.test(code)) mainKey = code.slice(5);
  else if (/^F([1-9]|1[0-2])$/.test(code)) mainKey = code;
  else if (code in CODE_KEY_MAP) mainKey = CODE_KEY_MAP[code];
  else if (e.key === " ") mainKey = "Space";
  else if (e.key.length === 1 && /^[a-zA-Z0-9]$/.test(e.key)) mainKey = e.key.toUpperCase();
  if (!mainKey) return null;
  return [...mods, mainKey].join("+");
}

/** Map a Live provider spec (`gemini-live:...`, `elevenlabs-live:...`, `rime-prism:...`, `openai-realtime:...`, `qwen-realtime:...`) to its Orbit brand logo. */
function liveBrandMeta(id: string): { providerId: string; providerName: string; modelHint: string } {
  const lower = id.toLowerCase();
  if (lower.startsWith("gemini")) {
    return { providerId: "google", providerName: "Google", modelHint: "gemini-2.5-flash" };
  }
  if (lower.startsWith("elevenlabs")) {
    return { providerId: "elevenlabs", providerName: "ElevenLabs", modelHint: "scribe-v2" };
  }
  if (lower.startsWith("rime")) {
    return { providerId: "rime", providerName: "Rime", modelHint: "prism" };
  }
  if (lower.startsWith("openai")) {
    return { providerId: "openai", providerName: "OpenAI", modelHint: "gpt-4o" };
  }
  if (lower.startsWith("qwen")) {
    return { providerId: "qwen", providerName: "Qwen", modelHint: "qwen3-omni" };
  }
  return { providerId: "google", providerName: "Live", modelHint: id };
}

/** Map an STT engine id to its Orbit brand mark. */
function SttBrandMark({ id }: { id: string }) {
  if (id === "volcengine-speech") return <ProviderMark id="doubao" name="Doubao" />;
  if (id === "elevenlabs-scribe") return <ProviderMark id="elevenlabs" name="ElevenLabs" />;
  if (id === "ark-audio") return <ProviderMark id="volcengine" name="Volcengine" />;
  if (id === "qwen-omni") return <ProviderMark id="qwen" name="Qwen" />;
  if (id === "gemini-audio") return <ProviderMark id="google" name="Google" />;
  if (id === "openai-whisper") return <ProviderMark id="openai" name="OpenAI" />;
  if (id === "deepseek-asr") return <ProviderMark id="deepseek" name="DeepSeek" />;
  if (id === "groq-whisper") return <ProviderMark id="groq" name="Groq" />;
  return (
    <span className="grid size-[18px] shrink-0 place-items-center text-ink-2" aria-hidden="true">
      <Bot className="size-4" strokeWidth={1.75} />
    </span>
  );
}

/** Uniform physical keycap used across Shortcuts and Safety rows. */
function Keycap({ children }: { children: ReactNode }) {
  return (
    <kbd className="inline-flex h-6 items-center rounded-md border border-line bg-fill px-2 font-mono text-2xs font-medium text-ink-1">
      {children}
    </kbd>
  );
}

/** Quiet semantic readiness label without noisy glowing pills. */
function StatusMeta({ ok, okText = "已就绪", offText = "未配置" }: { ok: boolean; okText?: string; offText?: string }) {
  return (
    <span className="inline-flex shrink-0 items-center gap-1.5 text-2xs font-medium text-ink-2">
      <span className={`size-1.5 rounded-full ${ok ? "bg-positive" : "bg-ink-3/50"}`} />
      <span className={ok ? "text-ink-2" : "text-ink-3"}>{ok ? okText : offText}</span>
    </span>
  );
}

function PermissionRow({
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
    <Row
      label={
        <span className="inline-flex items-center gap-2">
          <span className={`size-1.5 shrink-0 rounded-full ${ok ? "bg-positive" : "bg-warning"}`} />
          <span>{label}</span>
        </span>
      }
      description={detail}
    >
      {ok ? (
        <span className="inline-flex items-center gap-1 text-xs font-medium text-positive">
          <Check className="size-3.5" strokeWidth={2} />
          已授权
        </span>
      ) : (
        <SecondaryButton onClick={onFix}>打开系统设置</SecondaryButton>
      )}
    </Row>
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
  const [recordingSlot, setRecordingSlot] = useState<"talk" | "commandBox" | "stop" | null>(null);
  const [noteAppDraft, setNoteAppDraft] = useState("");
  const [noteLineDraft, setNoteLineDraft] = useState("");
  const [savingNote, setSavingNote] = useState(false);
  const [confirmClearApp, setConfirmClearApp] = useState<string | null>(null);
  const [excludeAppDraft, setExcludeAppDraft] = useState("");
  const [copyingDiag, setCopyingDiag] = useState(false);

  useEffect(() => {
    void desktopCompanion.refreshCapabilities();
    void desktopCompanion.refreshPermissions();
    void desktopCompanion.refreshRunningApps();
    void desktopCompanion.refreshMemory();
    void desktopCompanion.refreshInputDevices();
    void desktopCompanion.refreshLocalSpeechModels();
    void desktopCompanion.refreshMcpStatus();
    void desktopCompanion.refreshConsent();
  }, []);

  useEffect(() => {
    if (!recordingSlot) return;
    const onKeyDown = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === "Escape" && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
        setRecordingSlot(null);
        return;
      }
      const formatted = formatKeyEventToShortcut(e);
      if (!formatted) return;
      const slot = recordingSlot;
      setRecordingSlot(null);
      const apply =
        slot === "talk"
          ? desktopCompanion.setTalkShortcut(formatted)
          : slot === "commandBox"
            ? desktopCompanion.setCommandBoxShortcut(formatted)
            : desktopCompanion.setStopShortcut(formatted);
      void apply.then((res) => {
        if (res.ok) {
          toast.success("快捷键已更新", {
            description: res.warning ? `${formatted} · ${res.warning}` : formatted,
            showTimestamp: false,
          });
        } else {
          toast.error("快捷键设置被阻止", { description: res.error, showTimestamp: false });
        }
      });
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [recordingSlot]);

  const currentMeta = BUDDY_STATE_META.find((m) => m.state === previewState) ?? BUDDY_STATE_META[0];
  const visionModels = useMemo(() => snap.capabilities?.visionModels ?? [], [snap.capabilities]);
  const readyVisionModels = useMemo(() => visionModels.filter((m) => m.hasKey), [visionModels]);
  const sttOptions = snap.capabilities?.sttOptions ?? [];
  const liveOptions = snap.capabilities?.liveOptions ?? [];
  const readyLiveCount = liveOptions.filter((l) => l.ready).length;

  const visionSelectOptions = useMemo(() => {
    const source = readyVisionModels.length > 0 ? readyVisionModels : visionModels;
    if (source.length === 0) {
      return [
        {
          value: `${snap.provider}::${snap.model}`,
          label: snap.model,
          description: snap.provider,
          icon: <ModelLogo modelId={snap.model} size={15} />,
        },
      ];
    }
    return source.map((m) => ({
      value: `${m.provider}::${m.model}`,
      label: m.label,
      description: `${m.provider}${m.recommended ? " · 推荐" : ""}${m.hasKey ? "" : " · 未配置 Key"}`,
      icon: <ModelLogo modelId={m.model} size={15} />,
      disabled: !m.hasKey,
    }));
  }, [readyVisionModels, visionModels, snap.provider, snap.model]);

  // Reflect live runtime status directly on the Command Stage Orbit Buddy emblem
  const liveBuddyState: BuddyVisualState = snap.error
    ? "error"
    : snap.running
      ? "working"
      : snap.liveConnected || snap.micOpen
        ? "listening"
        : "idle";

  const isWindows =
    snap.permissions?.platform === "windows" ||
    (snap.permissions == null &&
      typeof navigator !== "undefined" &&
      /win/i.test(navigator.platform || navigator.userAgent));
  const osLabel = isWindows ? "Windows" : "macOS";

  const missingPermCount = snap.permissions
    ? [
        snap.permissions.accessibility,
        snap.permissions.screenRecording,
        snap.permissions.inputMonitoring,
        snap.permissions.microphone,
      ].filter((ok) => !ok).length
    : 0;

  const modeLabel = MODE_OPTIONS.find((m) => m.id === snap.mode)?.label ?? "操控";
  const activeLiveBrand = snap.liveActiveProvider ? liveBrandMeta(snap.liveActiveProvider) : null;

  const statusText = !snap.active
    ? "待机"
    : snap.running
      ? "执行中"
      : snap.liveConnected
        ? snap.liveFullDuplex
          ? "Live 全双工已连接"
          : "Live 实时已连接"
        : snap.micOpen
          ? "原生收音中"
          : "悬浮伙伴已就绪";

  const handleSendText = () => {
    if (snap.running) return;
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
        description: `${res.transport ?? snap.sttMode} · ${res.latencyMs ?? 0}ms`,
        showTimestamp: false,
      });
    } else {
      toast.error("语音识别测试失败", {
        description: res.error ?? "请检查 API Key 或切换其他已就绪通道",
        showTimestamp: false,
      });
    }
  };

  const handleTestSpeak = async () => {
    if (testingTts) return;
    setTestingTts(true);
    const res = await desktopCompanion.testSpeak();
    setTestingTts(false);
    if (!res.ok) {
      toast.error("语音试听失败", { description: res.error, showTimestamp: false });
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
      toast.success("已启用火山豆包 Seed-ASR 2.0", { showTimestamp: false });
    } catch (cause) {
      toast.error("保存失败", {
        description: cause instanceof Error ? cause.message : String(cause),
        showTimestamp: false,
      });
    } finally {
      setSavingKey(false);
    }
  };

  const handleSaveAppNote = async () => {
    const appName = noteAppDraft.trim();
    const line = noteLineDraft.trim();
    if (!appName || !line || savingNote) return;
    setSavingNote(true);
    const res = await desktopCompanion.addAppNote(appName, line);
    setSavingNote(false);
    if (res.ok) {
      setNoteLineDraft("");
      toast.success("已保存应用专属笔记", { description: `${appName} · ${line}`, showTimestamp: false });
    } else {
      toast.error("保存失败", { description: res.error, showTimestamp: false });
    }
  };

  const handleCopyDiagnosticReport = async () => {
    if (copyingDiag) return;
    setCopyingDiag(true);
    try {
      const res = await desktopCompanion.getDiagnosticReport();
      if (!res.ok || !res.report) {
        toast.error("生成诊断报告失败", { description: res.error, showTimestamp: false });
        return;
      }
      await navigator.clipboard.writeText(res.report);
      toast.success("已复制脱敏诊断报告到剪贴板", {
        description: "已自动剔除密钥、Token 与本机路径隐私",
        showTimestamp: false,
      });
    } catch (cause) {
      toast.error("复制诊断报告失败", {
        description: cause instanceof Error ? cause.message : String(cause),
        showTimestamp: false,
      });
    } finally {
      setCopyingDiag(false);
    }
  };

  return (
    <div className="mx-auto flex h-full w-full max-w-[1120px] flex-col gap-5 px-6 py-5">
      <style>{ORBIT_BUDDY_KEYFRAMES}</style>
      <ConsentModal snap={snap} />
      <FloatingCommandBox snap={snap} />
      <OnboardingWizardCard snap={snap} isWindows={isWindows} />

      {/* ==================== TOP COMMAND STAGE ==================== */}
      <Card className="shrink-0">
        <div className="flex flex-wrap items-center justify-between gap-4 px-5 py-4">
          <div className="flex min-w-0 items-center gap-3.5">
            <OrbitBuddyAvatar
              state={liveBuddyState}
              size={44}
              micLevel={liveBuddyState === "listening" ? 0.55 : 0}
            />
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2.5">
                <h1 className="text-base font-semibold leading-tight text-ink-1">桌面操控</h1>
                <span className="inline-flex items-center gap-1.5 text-xs font-medium text-ink-2">
                  <span
                    className={`size-1.5 rounded-full ${
                      snap.error
                        ? "bg-negative"
                        : snap.active
                          ? "bg-positive"
                          : "bg-ink-3/50"
                    }`}
                  />
                  <span>{statusText}</span>
                </span>
                <span className="text-xs text-ink-3">·</span>
                <span className="text-xs text-ink-2">{modeLabel}模式</span>
                <span className="text-xs text-ink-3">·</span>
                <button
                  type="button"
                  onClick={() => setTab(snap.voiceEngine === "realtime-live" ? "voice" : "models")}
                  className="inline-flex max-w-[240px] items-center gap-1.5 rounded-md border border-line bg-fill px-2 py-0.5 text-2xs text-ink-2 transition-colors hover:border-line-strong hover:text-ink-1"
                  title="切换当前模型或 Live 引擎"
                >
                  {activeLiveBrand ? (
                    <>
                      <ProviderMark id={activeLiveBrand.providerId} name={activeLiveBrand.providerName} />
                      <span className="truncate font-mono">{snap.liveActiveProvider}</span>
                    </>
                  ) : (
                    <>
                      <ModelLogo modelId={snap.model} size={14} />
                      <span className="truncate font-mono">{snap.model}</span>
                    </>
                  )}
                </button>
              </div>
              <p className="mt-1 truncate text-xs text-ink-3">
                {snap.voiceEngine === "realtime-live"
                  ? "CoreAudio 与 ScreenCaptureKit 持久多模态 WebSocket，边看边听并支持随时打断"
                  : snap.voiceEngine === "live-vad"
                    ? "原生 CoreAudio 24kHz 自动收音，320ms 预卷与 250ms 提前转写"
                    : `按住 ${snap.talkShortcut} 原生说话，松手即执行，双击 Esc 随时急停`}
              </p>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <SecondaryButton
              onClick={() => desktopCompanion.setCommandBoxOpen(true)}
              title={`浮窗指令框 (${snap.commandBoxShortcut})`}
            >
              <Terminal className="size-3.5" strokeWidth={1.75} />
              浮窗指令
            </SecondaryButton>
            {snap.onboardingCompleted ? (
              <SecondaryButton onClick={() => desktopCompanion.setOnboardingCompleted(false)}>
                上手向导
              </SecondaryButton>
            ) : null}
            {snap.active ? (
              <>
                {snap.running ? (
                  <SecondaryButton danger onClick={() => void desktopCompanion.stopTask()}>
                    <Square className="size-3.5" strokeWidth={1.75} />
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
                  <Sparkles className="size-3.5" strokeWidth={1.75} />
                  试飞演示
                </SecondaryButton>
                <PrimaryButton onClick={() => void desktopCompanion.start()}>
                  <Play className="size-3.5" strokeWidth={1.75} />
                  开启桌面操控
                </PrimaryButton>
              </>
            )}
          </div>
        </div>

        {/* Integrated Quick-Command Bar + Voice Engine Segmented */}
        <div className="flex flex-wrap items-center gap-2.5 border-t border-line px-5 py-3">
          <button
            type="button"
            onClick={() =>
              void (snap.active
                ? desktopCompanion.toggleMic()
                : desktopCompanion.start({ minimizeMain: false, openMic: true }))
            }
            title={
              snap.micOpen
                ? snap.voiceEngine === "ptt"
                  ? "点击结束说话并立即执行"
                  : "关闭原生麦克风"
                : "开启原生麦克风并浮出 Orbit 伙伴"
            }
            aria-label={snap.micOpen ? "关闭麦克风" : "开启麦克风"}
            className={`grid size-7 shrink-0 place-items-center rounded-md border transition-colors ${
              snap.micOpen
                ? "border-accent bg-accent text-white"
                : "border-line bg-fill text-ink-2 hover:border-line-strong hover:text-ink-1"
            }`}
          >
            {snap.liveConnected ? (
              <Radio className="size-3.5" strokeWidth={1.75} />
            ) : snap.micOpen ? (
              <Mic className="size-3.5" strokeWidth={1.75} />
            ) : (
              <MicOff className="size-3.5" strokeWidth={1.75} />
            )}
          </button>

          <Input
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !snap.running) {
                e.preventDefault();
                handleSendText();
              }
            }}
            placeholder={
              snap.livePartial
                ? `正在识别：${snap.livePartial}`
                : snap.lastTranscript
                  ? `上一条：${snap.lastTranscript}`
                  : "输入桌面指令，如：打开计算器、往下滚、在浏览器搜索今日新闻"
            }
            className="flex-1"
          />

          <PrimaryButton onClick={handleSendText} disabled={!draft.trim() || snap.running}>
            <Send className="size-3.5" strokeWidth={1.75} />
            执行
          </PrimaryButton>

          <div className="hidden h-4 w-px bg-line sm:block" />

          <Segmented<VoiceEngineMode>
            label="语音交互方式"
            value={snap.voiceEngine}
            options={VOICE_ENGINE_OPTIONS}
            onChange={(v) => void desktopCompanion.setVoiceEngine(v)}
          />
        </div>

        {snap.error ? (
          <div className="border-t border-negative/25 bg-negative/8 px-5 py-2.5 text-xs text-negative">
            {snap.error}
          </div>
        ) : null}
      </Card>

      {/* ==================== TWO-COLUMN WORKSPACE ==================== */}
      <div className="grid min-h-0 flex-1 grid-cols-1 gap-6 md:grid-cols-[200px_minmax(0,1fr)]">
        {/* Left Navigation Rail (Orbit SettingsNav rhythm) */}
        <aside className="flex flex-col justify-between gap-4">
          <nav aria-label="桌面操控设置" className="flex flex-row gap-1 overflow-x-auto md:flex-col md:overflow-visible">
            {NAV_TABS.map((item) => {
              const NavIcon = item.icon;
              const selected = tab === item.id;
              const showBadge = item.id === "privacy" && missingPermCount > 0;
              return (
                <button
                  key={item.id}
                  type="button"
                  aria-current={selected ? "page" : undefined}
                  onClick={() => setTab(item.id)}
                  className={`flex shrink-0 items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs font-medium transition-colors ${
                    selected
                      ? "bg-selection text-ink-1"
                      : "text-ink-3 hover:bg-fill hover:text-ink-1"
                  }`}
                >
                  <NavIcon className="size-4 shrink-0 opacity-75" strokeWidth={1.75} />
                  <span className="min-w-0 flex-1 truncate">{item.label}</span>
                  {showBadge ? (
                    <span
                      className="size-1.5 shrink-0 rounded-full bg-warning"
                      title={`${missingPermCount} 项系统权限待授权`}
                    />
                  ) : null}
                </button>
              );
            })}
          </nav>

          {/* Quiet Hardware & Engine Status Footer on Desktop */}
          <Card className="hidden flex-col divide-y divide-line md:flex">
            <button
              type="button"
              onClick={() => setTab("models")}
              className="flex items-center gap-2.5 px-3 py-2.5 text-left transition-colors hover:bg-fill"
            >
              <ProviderMark id={snap.provider} name={snap.provider} />
              <div className="min-w-0 flex-1">
                <div className="text-2xs text-ink-3">视觉规划</div>
                <div className="truncate font-mono text-2xs font-medium text-ink-1">{snap.model}</div>
              </div>
            </button>
            <button
              type="button"
              onClick={() => setTab("voice")}
              className="flex items-center gap-2.5 px-3 py-2.5 text-left transition-colors hover:bg-fill"
            >
              <SttBrandMark id={snap.sttMode} />
              <div className="min-w-0 flex-1">
                <div className="text-2xs text-ink-3">语音通道</div>
                <div className="truncate font-mono text-2xs font-medium text-ink-1">
                  {snap.voiceEngine === "realtime-live"
                    ? snap.liveProvider || "未选择 Live"
                    : snap.sttMode}
                </div>
              </div>
            </button>
            <button
              type="button"
              onClick={() => setTab("privacy")}
              className="flex items-center justify-between gap-2 px-3 py-2 text-left transition-colors hover:bg-fill"
            >
              <span className="text-2xs text-ink-3">{osLabel} 权限</span>
              <span className="inline-flex items-center gap-1.5 font-mono text-2xs tabular-nums text-ink-2">
                <span
                  className={`size-1.5 rounded-full ${
                    missingPermCount === 0 && snap.permissions ? "bg-positive" : "bg-warning"
                  }`}
                />
                {snap.permissions ? `${4 - missingPermCount}/4` : "…"}
              </span>
            </button>
          </Card>
        </aside>

        {/* Right Detail Panel */}
        <div className="min-h-0 overflow-y-auto pr-1 pb-8">
          {/* ================= TAB: GENERAL ================= */}
          {tab === "general" ? (
            <div>
              <Group
                title="悬浮伙伴 7 态预览"
                description={
                  isWindows
                    ? "基于原生多显示器顶层分层窗口（UpdateLayeredWindow + WDA_EXCLUDEFROMCAPTURE）渲染，空闲零重绘，点击穿透全屏。"
                    : "基于原生多显示器透明 NSPanel 渲染，空闲时自动停止重绘，点击穿透整个屏幕。"
                }
              >
                <div className="grid grid-cols-1 divide-y divide-line sm:grid-cols-[200px_1fr] sm:divide-x sm:divide-y-0">
                  <div className="flex flex-col items-center justify-center gap-3 px-4 py-6">
                    <OrbitBuddyAvatar
                      state={previewState}
                      size={60}
                      showShadow
                      micLevel={previewState === "listening" ? 0.65 : 0}
                    />
                    <div className="text-center">
                      <div className="inline-flex items-center gap-1.5 text-xs font-medium text-ink-1">
                        <span
                          className="size-1.5 rounded-full"
                          style={{ backgroundColor: currentMeta.dotColor }}
                        />
                        <span>{currentMeta.title}</span>
                      </div>
                      <p className="mt-1 text-2xs leading-relaxed text-ink-3">{currentMeta.subtitle}</p>
                    </div>
                  </div>

                  <div className="grid grid-cols-2 gap-1.5 p-3 sm:grid-cols-3">
                    {BUDDY_STATE_META.map((meta) => {
                      const selected = previewState === meta.state;
                      return (
                        <button
                          key={meta.state}
                          type="button"
                          onClick={() => setPreviewState(meta.state)}
                          className={`flex items-center gap-2 rounded-lg border px-2.5 py-2 text-left transition-colors ${
                            selected
                              ? "border-line-strong bg-selection text-ink-1"
                              : "border-transparent bg-transparent text-ink-2 hover:bg-fill hover:text-ink-1"
                          }`}
                        >
                          <OrbitBuddyAvatar
                            state={meta.state}
                            size={20}
                            micLevel={meta.state === "listening" ? 0.55 : 0}
                          />
                          <div className="min-w-0 flex-1">
                            <div className="truncate text-xs font-medium">{meta.title}</div>
                            <div className="truncate font-mono text-[10px] text-ink-3">{meta.en}</div>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </div>
              </Group>

              <Group title="悬浮层与执行手感">
                <Row
                  label="开启桌面操控时自动收起主窗口"
                  description="主窗口最小化到程序坞，仅留原生悬浮 Orbit 徽标陪你操作桌面。"
                >
                  <Toggle
                    label="开启桌面操控时自动收起主窗口"
                    on={snap.minimizeOnStart}
                    onChange={(v) => desktopCompanion.setMinimizeOnStart(v)}
                  />
                </Row>
                <Row
                  label="显示悬浮 Orbit 伙伴"
                  description="关闭后隐藏徽标与气泡，仍保留底部控制栏和快捷键。"
                >
                  <Toggle
                    label="显示悬浮 Orbit 伙伴"
                    on={snap.showBuddy}
                    onChange={(v) => desktopCompanion.setShowBuddy(v)}
                  />
                </Row>
                <Row
                  label="空闲时跟随指针"
                  description="不执行任务时徽标停驻在指针右下方，指针静止后零重绘省电。"
                >
                  <Toggle
                    label="空闲时跟随指针"
                    on={snap.followPointer}
                    onChange={(v) => desktopCompanion.setFollowPointer(v)}
                  />
                </Row>
                <Row
                  label="屏幕标注与答案卡片"
                  description="在指路或讲解时画出方框、编号步骤、箭头与可关闭答案卡片。"
                >
                  <Toggle
                    label="屏幕标注与答案卡片"
                    on={snap.drawingEnabled}
                    onChange={(v) => desktopCompanion.setDrawingEnabled(v)}
                  />
                </Row>
                <Row
                  label="飞行与跟随速度"
                  description="控制 Orbit 飞向目标和弹簧跟随鼠标的敏捷度。"
                >
                  <Segmented<CursorSpeedPreset>
                    label="飞行与跟随速度"
                    value={snap.cursorSpeed}
                    options={CURSOR_SPEED_OPTIONS}
                    onChange={(v) => desktopCompanion.setCursorSpeed(v)}
                  />
                </Row>
                <Row
                  label="动作执行节奏"
                  description="结合 ScreenCaptureKit 像素变化确认，无需死等固定延时。"
                >
                  <Segmented<ActionSpeedPreset>
                    label="动作执行节奏"
                    value={snap.actionSpeed}
                    options={ACTION_SPEED_OPTIONS}
                    onChange={(v) => desktopCompanion.setActionSpeed(v)}
                  />
                </Row>
              </Group>

              {snap.steps.length > 0 ? (
                <Group
                  title="最近执行轨迹"
                  action={
                    <SecondaryButton onClick={() => desktopCompanion.clearSteps()}>
                      <Trash className="size-3.5" strokeWidth={1.75} />
                      清空
                    </SecondaryButton>
                  }
                >
                  <div className="max-h-60 divide-y divide-line overflow-y-auto">
                    {snap.steps.map((step) => (
                      <div
                        key={step.id}
                        className="flex items-center justify-between gap-3 px-4 py-2.5 text-xs"
                      >
                        <div className="flex min-w-0 items-center gap-2.5">
                          <span
                            className={`size-1.5 shrink-0 rounded-full ${
                              step.kind === "done"
                                ? "bg-positive"
                                : step.kind === "error"
                                  ? "bg-negative"
                                  : step.kind === "confirm"
                                    ? "bg-warning"
                                    : "bg-accent"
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
                </Group>
              ) : null}
            </div>
          ) : null}

          {/* ================= TAB: HISTORY & 6-CLOCK WATERFALL ================= */}
          {tab === "history" ? <HistoryTabPanel snap={snap} /> : null}

          {/* ================= TAB: VOICE & LIVE ================= */}
          {tab === "voice" ? (
            <div>
              <Group
                title={isWindows ? "原生 WinMM 音频采集与触发" : "原生 CoreAudio 采集与触发"}
                description={
                  isWindows
                    ? "全部音频收发运行在 Windows waveIn/waveOut 24kHz 管线，最小化主窗口仍可稳定收音与实时打断，并与 Orbit 语音通话互斥。"
                    : "全部音频收发运行在 macOS AudioQueue 24kHz 管线，免疫窗口最小化与 App Nap，并与 Orbit 语音通话互斥。"
                }
              >
                <Row
                  label="交互模式"
                  description={
                    snap.voiceEngine === "realtime-live"
                      ? "持久多模态 WebSocket，声音与画面实时并发流给模型。"
                      : snap.voiceEngine === "live-vad"
                        ? "320ms 预卷防吞字，自动过滤稳态风扇与空调底噪。"
                        : `按住 ${snap.talkShortcut} 说话，松手立刻转写执行。`
                  }
                >
                  <Segmented<VoiceEngineMode>
                    label="交互模式"
                    value={snap.voiceEngine}
                    options={VOICE_ENGINE_OPTIONS}
                    onChange={(v) => void desktopCompanion.setVoiceEngine(v)}
                  />
                </Row>
                <Row
                  label="250ms 提前转写预热"
                  description="自动收音停顿 250ms 时并发启动识别，说完直接复用结果。"
                >
                  <Toggle
                    label="250ms 提前转写预热"
                    on={snap.earlyTranscribe}
                    disabled={snap.voiceEngine === "realtime-live"}
                    onChange={(v) => desktopCompanion.setEarlyTranscribe(v)}
                  />
                </Row>
                <Row
                  label="麦克风输入设备"
                  description="直接绑定底层 CoreAudio / 系统音频设备，多麦克风或耳机切换无需改系统默认。"
                >
                  <div className="flex items-center gap-2">
                    <Select
                      label="麦克风输入设备"
                      value={snap.selectedInputDevice ?? "default"}
                      options={[
                        { value: "default", label: "系统默认麦克风" },
                        ...snap.inputDevices
                          .filter((d) => d.id !== "default")
                          .map((d) => ({
                            value: d.id,
                            label: d.name,
                            description: d.isDefault ? "系统当前默认" : d.id,
                          })),
                      ]}
                      onChange={(v) => void desktopCompanion.setInputDevice(v === "default" ? null : v)}
                      className="w-[220px]"
                    />
                    <SecondaryButton onClick={() => void desktopCompanion.refreshInputDevices()}>
                      <RefreshCw className="size-3.5" strokeWidth={1.75} />
                    </SecondaryButton>
                  </div>
                </Row>
                <Row
                  label="原生麦克风通道"
                  description={
                    snap.micOpen
                      ? "AudioQueue 24kHz 正在收音，电平直接驱动原生悬浮层 60Hz 动画。"
                      : "点击即可快速验证本机原生 CoreAudio 麦克风采集。"
                  }
                >
                  <SecondaryButton onClick={() => void desktopCompanion.toggleMic()}>
                    {snap.micOpen ? (
                      <MicOff className="size-3.5" strokeWidth={1.75} />
                    ) : (
                      <Mic className="size-3.5" strokeWidth={1.75} />
                    )}
                    {snap.micOpen ? "停止收音" : "测试原生收音"}
                  </SecondaryButton>
                </Row>
              </Group>

              <Group
                title="实时多模态 Live 引擎"
                description="复用 Orbit 已配置的 Google、ElevenLabs、Rime、OpenAI 或通义千问 Key，支持语义点击、视觉核验、局部缩放与后台长任务委托。"
                action={
                  <div className="flex items-center gap-2">
                    <SecondaryButton
                      onClick={() => {
                        desktopCompanion.applyRecommendedFastPreset();
                        toast.success("已切换为极速推荐组合", { showTimestamp: false });
                      }}
                    >
                      <Sparkles className="size-3.5" strokeWidth={1.75} />
                      一键极速推荐
                    </SecondaryButton>
                    <span className="font-mono text-2xs tabular-nums text-ink-3">
                      {readyLiveCount}/{liveOptions.length} 已就绪
                    </span>
                  </div>
                }
              >
                <div className="divide-y divide-line">
                  {liveOptions.map((opt) => {
                    const selected = snap.liveProvider === opt.id;
                    const brand = liveBrandMeta(opt.id);
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => {
                          const switchedMode = snap.voiceEngine !== "realtime-live";
                          void desktopCompanion.setLiveProvider(opt.id);
                          if (switchedMode) {
                            toast.success("已自动切换为「实时 Live」模式", {
                              description: opt.label,
                              showTimestamp: false,
                            });
                          }
                        }}
                        className={`flex w-full items-center gap-3 px-4 py-3 text-left transition-colors ${
                          selected ? "bg-selection" : "hover:bg-fill"
                        }`}
                      >
                        <ProviderMark id={brand.providerId} name={brand.providerName} />
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-2">
                            <span className="truncate text-ui font-medium text-ink-1">{opt.label}</span>
                            {opt.fullDuplex ? (
                              <span className="rounded border border-line bg-fill px-1.5 py-px font-mono text-[10px] text-ink-2">
                                全双工
                              </span>
                            ) : null}
                          </div>
                          <div className="mt-0.5 truncate text-xs text-ink-3">{opt.detail}</div>
                        </div>
                        <StatusMeta ok={opt.ready} />
                        <span className="grid size-4 shrink-0 place-items-center text-ink-1">
                          {selected ? <Check className="size-3.5" strokeWidth={2.25} /> : null}
                        </span>
                      </button>
                    );
                  })}
                </div>
                {snap.liveVoices.length > 0 ? (
                  <Row
                    label="Live 角色声线"
                    description={
                      snap.liveProvider.startsWith("rime-prism")
                        ? "Rime Prism 拥有多款超拟人角色（英语体验最佳；纯中文实时对话推荐切到 Gemini Full-Duplex 或 ElevenLabs Live）。"
                        : snap.liveProvider.startsWith("gemini")
                          ? "Gemini 原生端到端多角色声线，中英文语气自然、带情绪与停顿。"
                          : snap.liveProvider.startsWith("elevenlabs")
                            ? "已自动同步你 ElevenLabs 账号内的全部角色声线（Flash v2.5 ~75ms 中英超拟人）。"
                            : "选择实时语音对话的角色声线，切换后立即生效。"
                    }
                  >
                    <Select
                      label="Live 角色声线"
                      value={snap.liveVoice || snap.liveVoices[0]?.id || ""}
                      options={snap.liveVoices.map((v) => ({
                        value: v.id,
                        label: v.label,
                        description: v.description,
                      }))}
                      onChange={(v) => desktopCompanion.setLiveVoice(v)}
                      className="w-[260px]"
                    />
                  </Row>
                ) : null}
                <Row
                  label="Live 模式语音朗读回复"
                  description="开启后通过原生 24kHz 音频流实时发声，内置回声门控防自打断；按 Esc 或快捷键可毫秒级插话。"
                >
                  <Toggle
                    label="Live 模式语音朗读回复"
                    on={snap.liveSpeak}
                    onChange={(v) => desktopCompanion.setLiveSpeak(v)}
                  />
                </Row>
                <Row
                  label="已戴耳机（播报中直接开口打断）"
                  description="戴耳机时开启可解除扬声器回声静音门控，播报到一半也能直接开口打断并切换新指令；外放喇叭建议保持关闭。"
                >
                  <Toggle
                    label="已戴耳机（播报中直接开口打断）"
                    on={snap.headphoneBargeIn}
                    onChange={(v) => desktopCompanion.setHeadphoneBargeIn(v)}
                  />
                </Row>
              </Group>

              <Group
                title="语音识别引擎（STT）"
                description="用于按住说话与自动收音模式，自动过滤静音与背景噪音幻觉词。"
                action={
                  <SecondaryButton onClick={() => void handleTestStt()} disabled={testingStt}>
                    <RefreshCw className={`size-3.5 ${testingStt ? "animate-spin" : ""}`} strokeWidth={1.75} />
                    {testingStt ? "测速中…" : "测试连通"}
                  </SecondaryButton>
                }
              >
                <div className="divide-y divide-line">
                  {sttOptions.map((opt) => {
                    const selected = snap.sttMode === opt.id;
                    return (
                      <div key={opt.id} className={selected ? "bg-selection/70" : ""}>
                        <button
                          type="button"
                          onClick={() => desktopCompanion.setSttMode(opt.id)}
                          className="flex w-full items-center gap-3 px-4 py-3 text-left transition-colors hover:bg-fill"
                        >
                          <SttBrandMark id={opt.id} />
                          <div className="min-w-0 flex-1">
                            <div className="truncate text-ui font-medium text-ink-1">{opt.label}</div>
                            <div className="mt-0.5 truncate text-xs text-ink-3">{opt.detail}</div>
                          </div>
                          <StatusMeta ok={opt.ready} />
                          <span className="grid size-4 shrink-0 place-items-center text-ink-1">
                            {selected ? <Check className="size-3.5" strokeWidth={2.25} /> : null}
                          </span>
                        </button>

                        {opt.id === "volcengine-speech" && selected && !opt.ready ? (
                          <div className="flex items-center gap-2 border-t border-line px-4 py-2.5 pl-11">
                            <Input
                              type="password"
                              value={volcKeyDraft}
                              onChange={(e) => setVolcKeyDraft(e.target.value)}
                              placeholder="粘贴火山豆包语音控制台 X-Api-Key"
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
                <Row
                  label="识别语言偏好"
                  description="纯中文场景固定为中文可进一步减少中英混判。"
                >
                  <Segmented<SttLanguage>
                    label="识别语言偏好"
                    value={snap.sttLanguage}
                    options={STT_LANGUAGE_OPTIONS}
                    onChange={(v) => desktopCompanion.setSttLanguage(v)}
                  />
                </Row>
              </Group>

              <Group
                title="本机离线语音模型（3 级无网兜底）"
                description="与 Freefall 一致的本地语音模型管理（存放于 ~/.orbit/models/speech/），用于本地 Whisper 或断网时按住说话自动降级转写。"
                action={
                  <SecondaryButton onClick={() => void desktopCompanion.refreshLocalSpeechModels()}>
                    <RefreshCw className="size-3.5" strokeWidth={1.75} />
                    刷新状态
                  </SecondaryButton>
                }
              >
                {snap.localSpeechModels.length > 0 ? (
                  <div className="divide-y divide-line">
                    {snap.localSpeechModels.map((m) => (
                      <div key={m.id} className="flex items-center justify-between gap-3 px-4 py-2.5">
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-2">
                            <span className="truncate text-xs font-medium text-ink-1">{m.label}</span>
                            <span className="rounded border border-line bg-fill px-1.5 py-px font-mono text-[10px] text-ink-3">
                              {m.sizeMb} MB
                            </span>
                          </div>
                          <div className="mt-0.5 truncate text-2xs text-ink-3">{m.languages}</div>
                        </div>
                        <div className="flex shrink-0 items-center gap-2">
                          <StatusMeta ok={m.installed} okText="已安装" offText="未下载" />
                          {m.installed ? (
                            <SecondaryButton
                              danger
                              onClick={() => {
                                void desktopCompanion.removeLocalSpeechModel(m.id).then((r) => {
                                  if (r.ok) toast.success("已删除离线语音模型", { description: m.label, showTimestamp: false });
                                  else toast.error("删除失败", { description: r.error, showTimestamp: false });
                                });
                              }}
                            >
                              <Trash className="size-3" strokeWidth={1.75} />
                              删除
                            </SecondaryButton>
                          ) : (
                            <SecondaryButton
                              disabled={snap.installingSpeechModelId !== null}
                              onClick={() => {
                                void desktopCompanion.installLocalSpeechModel(m.id).then((r) => {
                                  if (r.ok) toast.success("离线语音模型下载完成", { description: m.label, showTimestamp: false });
                                  else toast.error("下载失败", { description: r.error, showTimestamp: false });
                                });
                              }}
                            >
                              <Download className="size-3" strokeWidth={1.75} />
                              {snap.installingSpeechModelId === m.id ? "下载中…" : "下载"}
                            </SecondaryButton>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                ) : (
                  <div className="px-4 py-3 text-xs text-ink-3">正在检测 ~/.orbit/models/speech/…</div>
                )}
              </Group>

              <Group title="语音播报（TTS）">
                <Row
                  label="播报引擎"
                  description={
                    <span className="inline-flex items-center gap-1.5">
                      {snap.ttsMode === "openai" ? (
                        <ProviderMark id="openai" name="OpenAI" />
                      ) : snap.ttsMode === "elevenlabs" ? (
                        <ProviderMark id="elevenlabs" name="ElevenLabs" />
                      ) : snap.ttsMode === "rime" ? (
                        <ProviderMark id="rime" name="Rime" />
                      ) : snap.ttsMode === "volcengine" ? (
                        <ProviderMark id="volcengine" name="Volcengine" />
                      ) : snap.ttsMode === "system" ? (
                        <AppWindow className="size-3.5 text-ink-2" strokeWidth={1.75} />
                      ) : null}
                      <span>
                        {snap.ttsMode === "openai"
                          ? `OpenAI gpt-4o-mini-tts（24kHz PCM 流式直出，复用 Orbit OpenAI Key）。`
                          : snap.ttsMode === "elevenlabs"
                            ? `ElevenLabs Flash v2.5（~75ms 首音 · 中英极佳）通过原生 ${isWindows ? "WinMM" : "CoreAudio"} 24kHz 流式直出。`
                            : snap.ttsMode === "rime"
                              ? `Rime Coda 通过原生 ${isWindows ? "WinMM" : "CoreAudio"} 24kHz PCM 流式直出，可毫秒级打断。`
                              : snap.ttsMode === "volcengine"
                                ? `火山 Seed-TTS 通过原生 ${isWindows ? "WinMM" : "CoreAudio"} 24kHz 流式直出，可毫秒级打断。`
                                : snap.ttsMode === "system"
                                  ? `使用 ${osLabel} 系统原生机械音（零网络延迟）；想要超拟人角色声线请切换到 OpenAI / ElevenLabs / Rime。`
                                  : "仅在屏幕浮层气泡中展示文字回复。"}
                      </span>
                    </span>
                  }
                >
                  <Segmented<TtsMode>
                    label="播报引擎"
                    value={snap.ttsMode}
                    options={TTS_MODE_OPTIONS}
                    onChange={(v) => desktopCompanion.setTtsMode(v)}
                  />
                </Row>
                {snap.ttsVoices.length > 0 &&
                (snap.ttsMode === "openai" ||
                  snap.ttsMode === "elevenlabs" ||
                  snap.ttsMode === "rime" ||
                  snap.ttsMode === "volcengine") ? (
                  <Row
                    label="播报角色声线"
                    description={
                      snap.ttsMode === "rime"
                        ? "已从 Rime 官方 Coda 角色库同步可选声线（英语超拟人；中文播报推荐 ElevenLabs 或豆包 TTS）。"
                        : snap.ttsMode === "elevenlabs"
                          ? "已同步 ElevenLabs 账号内可用角色，Flash v2.5 支持中英文自然拟人发声。"
                          : "选择豆包 Seed-TTS 2.0 发音角色。"
                    }
                  >
                    <Select
                      label="播报角色声线"
                      value={snap.ttsVoice || snap.ttsVoices[0]?.id || ""}
                      options={snap.ttsVoices.map((v) => ({
                        value: v.id,
                        label: v.label,
                        description: v.description,
                      }))}
                      onChange={(v) => desktopCompanion.setTtsVoice(v)}
                      className="w-[260px]"
                    />
                  </Row>
                ) : null}
                <Row
                  label="播报语速"
                  description="推荐 1.05× 到 1.20×，节奏更利落。"
                >
                  <Slider
                    label="播报语速"
                    value={snap.ttsRate}
                    display={`${snap.ttsRate.toFixed(2)}×`}
                    min={0.6}
                    max={1.6}
                    step={0.05}
                    onChange={(v) => desktopCompanion.setTtsRate(v)}
                  />
                  <SecondaryButton onClick={() => void handleTestSpeak()} disabled={testingTts}>
                    <Volume2 className="size-3.5" strokeWidth={1.75} />
                    {testingTts ? "播报中…" : "试听"}
                  </SecondaryButton>
                </Row>
              </Group>
            </div>
          ) : null}

          {/* ================= TAB: MODELS ================= */}
          {tab === "models" ? (
            <div>
              <Group
                title="视觉决策模型"
                description="自动复用 Orbit 已配置的 Provider 与 API Key；实时 Live 委托的长任务也会调用该规划器。"
                action={
                  <SecondaryButton onClick={() => void desktopCompanion.refreshCapabilities()}>
                    <RefreshCw className="size-3.5" strokeWidth={1.75} />
                    刷新模型
                  </SecondaryButton>
                }
              >
                <Row
                  label={
                    <span className="inline-flex items-center gap-2">
                      <ProviderMark id={snap.provider} name={snap.provider} />
                      <span>当前规划模型</span>
                    </span>
                  }
                  description={`已检测到 ${readyVisionModels.length} 个可用视觉模型，支持 GitHub Copilot、Google Gemini、火山豆包、OpenAI、Anthropic 全协议流式规划（已自动隔离 dcloud）。`}
                >
                  <Select
                    label="视觉规划模型"
                    value={`${snap.provider}::${snap.model}`}
                    options={visionSelectOptions}
                    width={340}
                    className="w-64 max-w-full"
                    onChange={(val) => {
                      const [provider, model] = val.split("::");
                      if (provider && model) desktopCompanion.setVisionModel(provider, model);
                    }}
                  />
                </Row>

                {readyVisionModels.length > 0 ? (
                  <div className="border-t border-line px-4 py-3">
                    <div className="mb-2 text-2xs font-medium text-ink-3">已就绪视觉模型快选</div>
                    <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                      {readyVisionModels.slice(0, 6).map((m) => {
                        const selected = m.provider === snap.provider && m.model === snap.model;
                        return (
                          <button
                            key={`${m.provider}::${m.model}`}
                            type="button"
                            onClick={() => desktopCompanion.setVisionModel(m.provider, m.model)}
                            className={`flex items-center gap-2.5 rounded-lg border px-2.5 py-2 text-left transition-colors ${
                              selected
                                ? "border-line-strong bg-selection text-ink-1"
                                : "border-line bg-transparent text-ink-2 hover:bg-fill hover:text-ink-1"
                            }`}
                          >
                            <ModelLogo modelId={m.model} size={18} />
                            <div className="min-w-0 flex-1">
                              <div className="truncate text-xs font-medium text-ink-1">{m.label}</div>
                              <div className="truncate font-mono text-[10px] text-ink-3">
                                {m.provider}
                                {m.recommended ? " · 推荐" : ""}
                              </div>
                            </div>
                            {selected ? <Check className="size-3.5 shrink-0 text-ink-1" strokeWidth={2.25} /> : null}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                ) : null}
              </Group>

              <Group
                title="快速裁判引擎（6 大 Freefall 裁判后端 + 自动优选）"
                description="与 Freefall 1:1 对齐的零输出 Token 快速裁判：负责旁人语音过滤、视觉安全风险评分、屏幕突发变化中途重规划、并行早停与 AX 语义选择。"
              >
                <Row
                  label="裁判路由策略"
                  description={
                    snap.capabilities?.decider?.hasJev
                      ? `已检测到 TypeSafe Jev（${snap.capabilities.decider.jevModel}）${snap.capabilities.decider.hasOpenaiDecision ? "、OpenAI Decisions" : ""}${snap.capabilities.decider.hasGeminiDecision ? "、Gemini Decisions" : ""}。`
                      : snap.capabilities?.decider?.hasOpenaiDecision
                        ? "已检测到 OpenAI Decisions (gpt-6-luna)，Freefall 默认零输出 Token 裁判。"
                        : snap.capabilities?.decider?.hasGeminiDecision
                          ? "已检测到 Google Gemini Decisions (gemini-decision-2)，零输出 Token 毫秒级裁决。"
                          : "当前未检测到远端裁判 Key，将使用本地 11 语 + 同形异字离线启发式裁判。"
                  }
                >
                  <Select
                    label="裁判路由策略"
                    value={snap.deciderMode}
                    options={DECIDER_MODE_OPTIONS}
                    width={320}
                    className="w-64 max-w-full"
                    onChange={(v) => desktopCompanion.setDeciderMode(v as DeciderMode)}
                  />
                </Row>
                {snap.capabilities?.decider?.options?.length ? (
                  <div className="divide-y divide-line border-t border-line">
                    {snap.capabilities.decider.options.map((opt) => (
                      <div key={opt.id} className="flex items-center justify-between gap-3 px-4 py-2.5">
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-2">
                            <span className="truncate text-xs font-medium text-ink-1">{opt.label}</span>
                            <span className="rounded border border-line bg-fill px-1.5 py-px font-mono text-[10px] text-ink-3">
                              {opt.id}
                            </span>
                          </div>
                          <div className="mt-0.5 truncate text-2xs text-ink-3">{opt.detail}</div>
                        </div>
                        <StatusMeta ok={opt.ready} />
                      </div>
                    ))}
                  </div>
                ) : null}
              </Group>

              <McpServerGroup snap={snap} />

              <Group title="视觉与执行加速">
                <Row
                  label="SSE 边规划边执行"
                  description="第一条完整指令流式到达即刻起飞执行，并自动丢弃截断尾行。"
                >
                  <Toggle
                    label="SSE 边规划边执行"
                    on={snap.streamPlanner}
                    onChange={(v) => desktopCompanion.setStreamPlanner(v)}
                  />
                </Row>
                <Row
                  label="原生控件树注入（150 控件 · 浮层优先）"
                  description="优先索引打开的菜单、弹窗与按钮，支持语义定位与精准点击。"
                >
                  <Toggle
                    label="原生控件树注入"
                    on={snap.useAxElements}
                    onChange={(v) => desktopCompanion.setUseAxElements(v)}
                  />
                </Row>
                <Row
                  label="关闭慢思考（极速档）"
                  description="为豆包、Gemini 与通义模型关闭内部长推理，直接输出动作指令。"
                >
                  <Toggle
                    label="关闭慢思考"
                    on={snap.fastThinkingOff}
                    onChange={(v) => desktopCompanion.setFastThinkingOff(v)}
                  />
                </Row>
                <Row
                  label="ScreenCaptureKit 持续帧环与硬件 JPEG"
                  description="GPU 硬件缩放至 1280px + ImageIO 编码（~6ms）+ 像素变化门控。"
                >
                  <StatusMeta ok okText="原生启用" />
                </Row>
              </Group>
            </div>
          ) : null}

          {/* ================= TAB: SAFETY ================= */}
          {tab === "safety" ? (
            <div>
              <Group title="操控模式与权限边界">
                <div className="grid grid-cols-1 gap-2 border-b border-line p-4 sm:grid-cols-2">
                  {MODE_OPTIONS.map((opt) => {
                    const locked = !snap.driveAllowed && opt.id === "drive";
                    const selected = snap.mode === opt.id;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        disabled={locked}
                        onClick={() => desktopCompanion.setMode(opt.id)}
                        className={`flex flex-col gap-1 rounded-lg border px-3 py-2.5 text-left transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
                          selected
                            ? "border-line-strong bg-selection text-ink-1"
                            : "border-line bg-transparent text-ink-2 hover:bg-fill hover:text-ink-1"
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-xs font-semibold text-ink-1">{opt.label}</span>
                          {selected ? <Check className="size-3.5 text-ink-1" strokeWidth={2.25} /> : null}
                        </div>
                        <span className="text-2xs leading-relaxed text-ink-3">{opt.desc}</span>
                      </button>
                    );
                  })}
                </div>
                <Row
                  label="允许全屏操控模式（Drive）"
                  description="默认关闭以保持安全：开启后解锁「操控」模式（直接接管全局键鼠）；关闭时仍可使用「后台」「指路」与「演练」模式。"
                >
                  <Toggle
                    label="允许全屏操控模式（Drive）"
                    on={snap.driveAllowed}
                    onChange={(v) => desktopCompanion.setDriveAllowed(v)}
                  />
                </Row>
              </Group>

              <Group title="接管与高风险确认">
                <Row
                  label="硬件级真人接管检测"
                  description="通过 CGEventTap 精准区分真人硬件输入与 Orbit 合成事件，一动即暂停。"
                >
                  <Segmented<TakeoverPreset>
                    label="硬件级真人接管检测"
                    value={snap.takeoverTolerance}
                    options={TAKEOVER_OPTIONS}
                    onChange={(v) => desktopCompanion.setTakeoverTolerance(v)}
                  />
                </Row>
                <Row
                  label="高风险操作前弹出确认胶囊"
                  description="发消息、提交、删除或关闭窗口前虚线预览目标，并附带 0.5s 防自点击稳定期。"
                >
                  <Toggle
                    label="高风险操作前弹出确认胶囊"
                    on={snap.confirmRisky}
                    onChange={(v) => desktopCompanion.setConfirmRisky(v)}
                  />
                </Row>
                <Row
                  label="确认胶囊超时自动取消"
                  description="鼠标悬停在胶囊上自动暂停倒计时，超时安全取消操作。"
                >
                  <Slider
                    label="确认胶囊超时"
                    value={snap.confirmTimeoutSecs}
                    display={`${snap.confirmTimeoutSecs}s`}
                    min={3}
                    max={30}
                    step={1}
                    disabled={!snap.confirmRisky}
                    onChange={(v) => desktopCompanion.setConfirmTimeoutSecs(v)}
                  />
                </Row>
              </Group>

              <Group title="始终生效的硬性护栏">
                <Row
                  label="系统级危险快捷键拦截"
                  description="永久拒绝锁屏、强制退出、注销与关机组合，且支持多读法终端反混淆拦截。"
                >
                  {isWindows ? (
                    <>
                      <Keycap>Ctrl+Alt+Del</Keycap>
                      <Keycap>Shift+Del</Keycap>
                    </>
                  ) : (
                    <>
                      <Keycap>⌃⌘Q</Keycap>
                      <Keycap>⌥⌘Esc</Keycap>
                    </>
                  )}
                </Row>
                <Row
                  label="关闭窗口与退出应用"
                  description="无论是否关闭普通确认开关，关闭窗口或退出整个应用始终弹窗确认。"
                >
                  {isWindows ? (
                    <>
                      <Keycap>Ctrl+W</Keycap>
                      <Keycap>Alt+F4</Keycap>
                    </>
                  ) : (
                    <>
                      <Keycap>⌘W</Keycap>
                      <Keycap>⌘Q</Keycap>
                    </>
                  )}
                </Row>
                <div className="px-4 py-2.5">
                  <Disclosure title="查看完整安全规则明细">
                    <ul className="space-y-1.5 pl-4 text-xs leading-relaxed text-ink-3 list-disc">
                      <li>终端整行追踪器（TypedLineTracker）拦截 `rm -rf`、`curl | sh`、`sudo`、`powershell -enc`、`diskpart` 与环境变量拼接绕过，超长行自动升级确认。</li>
                      <li>确认胶囊前 0.5s 拒绝点击，并核验底层输入标签（macOS CGEvent / Windows dwExtraInfo），彻底阻断 AI 自点击允许按钮。</li>
                      <li>跨进程 `acting.lock` 文件锁确保同一时刻最多只有一个代理操作桌面。</li>
                    </ul>
                  </Disclosure>
                </div>
              </Group>
            </div>
          ) : null}

          {/* ================= TAB: SHORTCUTS ================= */}
          {tab === "shortcuts" ? (
            <div>
              <Group
                title="自定义全局快捷键（3 组 · 内置 38 项系统冲突拦截）"
                description="自动阻止占用 Cmd+C/V/Q/W/Tab/Space 等系统保留快捷键；若绑定 Ctrl+Space 会提示输入法冲突。"
              >
                <Row
                  label="1. 按住说话 / 实时打断"
                  description={
                    recordingSlot === "talk"
                      ? "请按下包含修饰键（Ctrl / Option / Shift / Command）的组合键，按 Esc 取消。"
                      : "任意应用中按住说话；实时模式下按下可立即打断当前动作。"
                  }
                >
                  <Keycap>{recordingSlot === "talk" ? "等待按键…" : snap.talkShortcut}</Keycap>
                  <SecondaryButton
                    onClick={() => setRecordingSlot((v) => (v === "talk" ? null : "talk"))}
                  >
                    {recordingSlot === "talk" ? "取消" : "录制快捷键"}
                  </SecondaryButton>
                </Row>
                <Row
                  label="2. 唤起浮窗指令框（Command Box）"
                  description={
                    recordingSlot === "commandBox"
                      ? "请按下包含修饰键的组合键，按 Esc 取消。"
                      : "全局呼出轻量化指令输入框，不说话也能随时打字下达桌面任务。"
                  }
                >
                  <Keycap>
                    {recordingSlot === "commandBox" ? "等待按键…" : snap.commandBoxShortcut}
                  </Keycap>
                  <SecondaryButton
                    onClick={() =>
                      setRecordingSlot((v) => (v === "commandBox" ? null : "commandBox"))
                    }
                  >
                    {recordingSlot === "commandBox" ? "取消" : "录制快捷键"}
                  </SecondaryButton>
                </Row>
                <Row
                  label="3. 自定义急停快捷键（可选）"
                  description={
                    recordingSlot === "stop"
                      ? "请按下包含修饰键的组合键，按 Esc 取消。"
                      : "与内置 Esc × 2 及 Ctrl+Shift+Escape 并行生效的额外停止热键。"
                  }
                >
                  <Keycap>
                    {recordingSlot === "stop"
                      ? "等待按键…"
                      : snap.stopShortcut || "未设置（仅用默认急停）"}
                  </Keycap>
                  {snap.stopShortcut ? (
                    <SecondaryButton
                      onClick={() => {
                        void desktopCompanion.setStopShortcut("");
                        toast.success("已清除自定义急停快捷键", { showTimestamp: false });
                      }}
                    >
                      清除
                    </SecondaryButton>
                  ) : null}
                  <SecondaryButton
                    onClick={() => setRecordingSlot((v) => (v === "stop" ? null : "stop"))}
                  >
                    {recordingSlot === "stop" ? "取消" : "录制快捷键"}
                  </SecondaryButton>
                </Row>
                {[snap.talkShortcut, snap.commandBoxShortcut, snap.stopShortcut]
                  .map((s) => (s ? validateGlobalShortcut(s).warning : undefined))
                  .filter(Boolean)
                  .slice(0, 1)
                  .map((warn) => (
                    <Notice key={warn}>{warn}</Notice>
                  ))}
              </Group>

              <Group title="全局安全与导航快捷键">
                <Row
                  label="毫秒级硬件急停"
                  description="无论当前焦点在哪个应用，连按两次立即终止操作、释放卡住的键鼠并清空播报。"
                >
                  <Keycap>Esc × 2</Keycap>
                </Row>
                <Row
                  label="备选急停组合键"
                  description="输入监控权限暂未开启时的全局急停通道。"
                >
                  <Keycap>Ctrl+Shift+Escape</Keycap>
                </Row>
                <Row
                  label="回到 Orbit 主窗口"
                  description="口头说「回到 Orbit」，或点击桌面悬浮控制栏右侧的「回到 Orbit」。"
                >
                  <span className="inline-flex items-center gap-1.5 text-xs text-ink-3">
                    <CursorMagicSelection className="size-3.5" strokeWidth={1.75} />
                    语音或悬浮底栏
                  </span>
                </Row>
              </Group>
            </div>
          ) : null}

          {/* ================= TAB: PRIVACY & PERMISSIONS ================= */}
          {tab === "privacy" ? (
            <div>
              <Group
                title="画面隐私、单应用隔离与密码保护"
                action={
                  <SecondaryButton onClick={() => void desktopCompanion.refreshRunningApps()}>
                    <RefreshCw className="size-3.5" strokeWidth={1.75} />
                    刷新应用列表
                  </SecondaryButton>
                }
              >
                <Row
                  label="屏幕采集范围"
                  description={
                    snap.captureScope === "app"
                      ? "私密单应用模式（Fail-Closed）：仅捕获下方选定应用的窗口，目标窗口不可见时拒绝回退全屏。"
                      : "默认捕获当前显示器画面；需要隔绝聊天或私密窗口时可切到「单应用私密」。"
                  }
                >
                  <Segmented<CaptureScope>
                    label="屏幕采集范围"
                    value={snap.captureScope}
                    options={CAPTURE_SCOPE_OPTIONS}
                    onChange={(v) => desktopCompanion.setCaptureScope(v)}
                  />
                </Row>
                {snap.captureScope === "app" || snap.mode === "background" ? (
                  <Row
                    label="目标应用窗口"
                    description="单应用私密捕获与后台模式（CGEventPostToPid）优先作用于该应用。"
                  >
                    <Select
                      label="目标应用窗口"
                      value={snap.targetAppPid ? String(snap.targetAppPid) : ""}
                      options={[
                        { value: "", label: "自动跟随最近打开的应用" },
                        ...snap.runningApps.map((app) => ({
                          value: String(app.pid),
                          label: app.name,
                          description: app.bundleId ? `${app.bundleId} · PID ${app.pid}` : `PID ${app.pid}`,
                        })),
                      ]}
                      onChange={(val) => {
                        if (!val) {
                          desktopCompanion.setTargetApp(null, "");
                          return;
                        }
                        const pid = Number(val);
                        const found = snap.runningApps.find((a) => a.pid === pid);
                        desktopCompanion.setTargetApp(found ? found.pid : pid, found?.name ?? "");
                      }}
                      className="w-[260px]"
                    />
                  </Row>
                ) : null}
                <Row
                  label="让视觉模型看到屏幕标注（DrawPanel）"
                  description="默认开启（双层面板独立隔离）：模型可看到自己画出的方框/箭头/编号以校准位置，但看不到伙伴与弹窗。"
                >
                  <Toggle
                    label="让视觉模型看到屏幕标注"
                    on={snap.letModelSeeDrawings}
                    onChange={(v) => desktopCompanion.setLetModelSeeDrawings(v)}
                  />
                </Row>
                <Row
                  label="让视觉模型看到 Orbit 悬浮层（伙伴/卡片）"
                  description={
                    isWindows
                      ? "默认关闭：Win32 悬浮窗口启用 WDA_EXCLUDEFROMCAPTURE 防截屏隔离，避免画面自干扰。"
                      : "默认关闭：HUD 面板（level 1000）使用 NSWindowSharingNone 独立防截屏隔离，避免画面自干扰。"
                  }
                >
                  <Toggle
                    label="让视觉模型看到 Orbit 悬浮层"
                    on={snap.letModelSeeOverlay}
                    onChange={(v) => desktopCompanion.setLetModelSeeOverlay(v)}
                  />
                </Row>
                <Row
                  label="全屏截屏排除敏感应用（--exclude-app）"
                  description="加入列表的应用窗口会从 ScreenCaptureKit 全屏流中直接剔除（如密码管理器、聊天软件）。"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <Select
                      label="快速排除运行中的应用"
                      value=""
                      options={[
                        { value: "", label: "从运行中应用添加…" },
                        ...snap.runningApps
                          .filter(
                            (a) =>
                              a.bundleId &&
                              !snap.excludeBundleIds.includes(a.bundleId.toLowerCase()),
                          )
                          .map((a) => ({
                            value: a.bundleId,
                            label: a.name,
                            description: a.bundleId,
                          })),
                      ]}
                      onChange={(bid) => {
                        if (!bid) return;
                        desktopCompanion.setExcludeBundleIds([...snap.excludeBundleIds, bid]);
                        toast.success("已排除应用窗口", { description: bid, showTimestamp: false });
                      }}
                      className="w-[190px]"
                    />
                    <Input
                      value={excludeAppDraft}
                      onChange={(e) => setExcludeAppDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && excludeAppDraft.trim()) {
                          e.preventDefault();
                          desktopCompanion.setExcludeBundleIds([
                            ...snap.excludeBundleIds,
                            excludeAppDraft.trim(),
                          ]);
                          setExcludeAppDraft("");
                        }
                      }}
                      placeholder="输入 Bundle ID 回车"
                      className="w-44 font-mono"
                    />
                  </div>
                </Row>
                {snap.excludeBundleIds.length > 0 ? (
                  <div className="flex flex-wrap gap-1.5 border-t border-line px-4 py-2.5">
                    {snap.excludeBundleIds.map((bid) => (
                      <span
                        key={bid}
                        className="inline-flex items-center gap-1.5 rounded-md border border-line bg-fill px-2 py-0.5 font-mono text-2xs text-ink-2"
                      >
                        <span>{bid}</span>
                        <button
                          type="button"
                          onClick={() =>
                            desktopCompanion.setExcludeBundleIds(
                              snap.excludeBundleIds.filter((x) => x !== bid),
                            )
                          }
                          className="text-ink-3 hover:text-negative"
                          aria-label={`移除 ${bid}`}
                        >
                          ×
                        </button>
                      </span>
                    ))}
                  </div>
                ) : null}
                <Row
                  label="首次发帧发送披露同意状态"
                  description={
                    snap.consentStatus?.accepted
                      ? `已同意接收方：${snap.consentStatus.recipients.join("、")}`
                      : `待确认接收方：${(snap.consentStatus?.missingRecipients ?? snap.consentStatus?.recipients ?? []).join("、") || "尚未检测"}`
                  }
                >
                  <div className="flex items-center gap-2">
                    <StatusMeta
                      ok={Boolean(snap.consentStatus?.accepted)}
                      okText="已授权"
                      offText="待确认"
                    />
                    <SecondaryButton
                      onClick={() => {
                        void desktopCompanion.resetConsent();
                        toast.success("已重置发送披露同意状态", {
                          description: "下次开启或执行任务前将重新弹窗确认",
                          showTimestamp: false,
                        });
                      }}
                    >
                      重置同意
                    </SecondaryButton>
                  </div>
                </Row>
                <Notice>
                  {isWindows
                    ? "检测到焦点位于密码框（ES_PASSWORD）时，会在 JPEG 编码前自动涂黑密码区；若无法读取坐标，直接暂停发送截图（Fail-Closed）。退出桌面操控后立即释放 GDI 截屏流与 WinMM 麦克风。"
                    : "检测到焦点位于密码框（AXSecureTextField）或系统安全输入时，会在 JPEG 编码前自动涂黑密码区；若无法读取坐标，直接暂停发送截图（Fail-Closed）。退出桌面操控后立即释放截屏流与 CoreAudio 麦克风。"}
                </Notice>
              </Group>

              <Group
                title={`${osLabel} 系统权限`}
                action={
                  <SecondaryButton onClick={() => void desktopCompanion.refreshPermissions()}>
                    <RefreshCw className="size-3.5" strokeWidth={1.75} />
                    重新检测
                  </SecondaryButton>
                }
              >
                <PermissionRow
                  label={isWindows ? "原生键鼠与控件访问（SendInput / Win32）" : "辅助功能（Accessibility）"}
                  detail={
                    isWindows
                      ? "Windows 下原生 SendInput 与控件遍历开箱即用；操控管理员提权窗口时请以管理员身份运行 Orbit。"
                      : snap.permissions?.accessibility
                        ? "已就绪，可发送原生键鼠事件、检测密码框并读取控件树。"
                        : "未授权时 macOS 会静默拦截键鼠。如已勾选仍未生效，请删除旧项后重新添加当前 Orbit。"
                  }
                  ok={snap.permissions?.accessibility === true}
                  onFix={() => void desktopCompanion.openPermissionSettings("accessibility")}
                />
                <PermissionRow
                  label={isWindows ? "桌面画面捕获（Multi-Monitor GDI）" : "屏幕录制（Screen Recording）"}
                  detail={
                    isWindows
                      ? "多显示器 4fps 变化检测截屏流 + 密码框自动涂黑，免系统弹窗即可使用。"
                      : "用于 ScreenCaptureKit 低延迟捕获桌面画面。"
                  }
                  ok={snap.permissions?.screenRecording === true}
                  onFix={() => void desktopCompanion.openPermissionSettings("screen-recording")}
                />
                <PermissionRow
                  label={isWindows ? "全局低级钩子（WH_KEYBOARD_LL / WH_MOUSE_LL）" : "输入监控（Input Monitoring）"}
                  detail={
                    isWindows
                      ? "独立 Win32 消息循环线程监听 Esc ×2 毫秒级急停与真人接管，过滤 Orbit 自身事件标签。"
                      : "用于 UserInputTap 监听 Esc ×2 急停与真人接管。"
                  }
                  ok={snap.permissions?.inputMonitoring === true}
                  onFix={() => void desktopCompanion.openPermissionSettings("input-monitoring")}
                />
                <PermissionRow
                  label="麦克风（Microphone）"
                  detail={
                    isWindows
                      ? "用于 WinMM 24kHz 原生语音指令与实时多模态 Live；如无声音请检查 Windows 麦克风隐私开关。"
                      : "用于 CoreAudio 24kHz 原生语音指令与实时多模态 Live。"
                  }
                  ok={snap.permissions?.microphone === true}
                  onFix={() => void desktopCompanion.openPermissionSettings("microphone")}
                />
              </Group>

              <Group
                title="持久化用户记忆（~/.orbit/memory.json）"
                description="自动提炼你的表达偏好与最近任务上下文（注入前用不可信围栏隔离，自动剔除密钥/Token，永不覆盖安全护栏）。"
                action={
                  snap.userMemory.preferences.length > 0 || snap.userMemory.tasks.length > 0 ? (
                    <SecondaryButton
                      danger
                      onClick={() => {
                        void desktopCompanion.clearUserMemory();
                        toast.success("已清空桌面操控用户记忆", { showTimestamp: false });
                      }}
                    >
                      <Trash className="size-3.5" strokeWidth={1.75} />
                      清空记忆
                    </SecondaryButton>
                  ) : undefined
                }
              >
                <Row
                  label="启用跨会话记忆"
                  description="关闭后不再写入新记忆，也不会将已保存偏好注入规划器。"
                >
                  <Toggle
                    label="启用跨会话记忆"
                    on={snap.userMemory.enabled}
                    onChange={(v) => void desktopCompanion.setUserMemoryEnabled(v)}
                  />
                </Row>
                {snap.userMemory.preferences.length > 0 || snap.userMemory.tasks.length > 0 ? (
                  <div className="grid grid-cols-1 gap-3 border-t border-line px-4 py-3 sm:grid-cols-2">
                    <div>
                      <div className="mb-1.5 text-2xs font-medium text-ink-3">
                        已学习偏好（{snap.userMemory.preferences.length}）
                      </div>
                      {snap.userMemory.preferences.length > 0 ? (
                        <ul className="space-y-1 text-xs text-ink-2">
                          {snap.userMemory.preferences.map((p, idx) => (
                            <li key={`${p.at}-${idx}`} className="truncate">
                              · {p.text}
                            </li>
                          ))}
                        </ul>
                      ) : (
                        <div className="text-2xs text-ink-3">暂无显式偏好</div>
                      )}
                    </div>
                    <div>
                      <div className="mb-1.5 text-2xs font-medium text-ink-3">
                        最近任务记忆（{snap.userMemory.tasks.length}）
                      </div>
                      {snap.userMemory.tasks.length > 0 ? (
                        <ul className="space-y-1 text-xs text-ink-2">
                          {snap.userMemory.tasks.slice(0, 6).map((t, idx) => (
                            <li key={`${t.at}-${idx}`} className="truncate">
                              · {t.text}
                            </li>
                          ))}
                        </ul>
                      ) : (
                        <div className="text-2xs text-ink-3">暂无任务记忆</div>
                      )}
                    </div>
                  </div>
                ) : (
                  <div className="border-t border-line px-4 py-3 text-xs text-ink-3">
                    暂无持久化用户记忆；说出「记住我平时用 Safari」或完成任务后将自动安全收录。
                  </div>
                )}
              </Group>

              <Group
                title="应用专属笔记（App Notes）"
                description="为特定应用保存短偏好（如「在邮件里默认落款 Best, Sam」），仅在操作该应用时注入规划器，自动过滤提示注入标记，永不绕过安全护栏。"
              >
                <div className="flex flex-wrap items-center gap-2 px-4 py-3">
                  <Select
                    label="从运行中的应用选择"
                    value=""
                    options={[
                      { value: "", label: "运行中应用…" },
                      ...snap.runningApps.map((a) => ({
                        value: a.name,
                        label: a.name,
                        description: a.bundleId || undefined,
                      })),
                    ]}
                    onChange={(name) => {
                      if (name) setNoteAppDraft(name);
                    }}
                    className="w-36"
                  />
                  <Input
                    value={noteAppDraft}
                    onChange={(e) => setNoteAppDraft(e.target.value)}
                    placeholder="或输入应用名"
                    className="w-36"
                  />
                  <Input
                    value={noteLineDraft}
                    onChange={(e) => setNoteLineDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        void handleSaveAppNote();
                      }
                    }}
                    placeholder="输入该应用的专属偏好（单行 ≤200 字）"
                    className="min-w-[200px] flex-1"
                  />
                  <SecondaryButton
                    onClick={() => void handleSaveAppNote()}
                    disabled={!noteAppDraft.trim() || !noteLineDraft.trim() || savingNote}
                  >
                    添加笔记
                  </SecondaryButton>
                </div>
                {snap.appNotes.length > 0 ? (
                  <div className="divide-y divide-line border-t border-line">
                    {snap.appNotes.map((entry) => (
                      <div key={entry.app} className="px-4 py-2.5">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-xs font-medium text-ink-1">{entry.app}</span>
                          {confirmClearApp === entry.app ? (
                            <div className="flex items-center gap-2 text-2xs">
                              <span className="text-warning">确认清空全部？</span>
                              <button
                                type="button"
                                onClick={() => {
                                  setConfirmClearApp(null);
                                  void desktopCompanion.removeAppNote(entry.app);
                                }}
                                className="font-medium text-negative hover:underline"
                              >
                                确认删除
                              </button>
                              <button
                                type="button"
                                onClick={() => setConfirmClearApp(null)}
                                className="text-ink-3 hover:text-ink-1"
                              >
                                取消
                              </button>
                            </div>
                          ) : (
                            <button
                              type="button"
                              onClick={() => setConfirmClearApp(entry.app)}
                              className="text-2xs text-ink-3 hover:text-negative"
                            >
                              清空此应用
                            </button>
                          )}
                        </div>
                        <ul className="mt-1.5 space-y-1">
                          {entry.lines.map((line) => (
                            <li key={line} className="flex items-center justify-between gap-2 text-xs text-ink-2">
                              <span className="truncate">· {line}</span>
                              <button
                                type="button"
                                onClick={() => void desktopCompanion.removeAppNote(entry.app, line)}
                                className="shrink-0 text-2xs text-ink-3 hover:text-negative"
                              >
                                删除
                              </button>
                            </li>
                          ))}
                        </ul>
                      </div>
                    ))}
                  </div>
                ) : (
                  <div className="border-t border-line px-4 py-3 text-xs text-ink-3">
                    暂无应用笔记（存储于本机 `~/.orbit/app-notes.json`，仅当前用户可读）。
                  </div>
                )}
              </Group>

              <Group
                title="已保存安全流程（Routines · 原生极速回放）"
                description="任务验证完成后自动记录可复用的 AX 控件步骤（自动剔除密码、敏感输入与裸坐标）；点击回放直接走原生例程引擎，界面变化时无缝交接视觉规划器。"
              >
                {snap.routines.length > 0 ? (
                  <div className="divide-y divide-line">
                    {snap.routines.map((rt) => (
                      <div key={rt.id} className="flex items-center justify-between gap-3 px-4 py-2.5">
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-xs font-medium text-ink-1">
                            {rt.name || rt.request}
                          </div>
                          <div className="mt-0.5 truncate text-2xs text-ink-3">
                            {rt.target} · {rt.steps.length} 步安全控件轨迹
                          </div>
                        </div>
                        <div className="flex shrink-0 items-center gap-1.5">
                          <SecondaryButton
                            onClick={() => void desktopCompanion.replayRoutine(rt.id, "dry-run")}
                            disabled={snap.running}
                          >
                            演练
                          </SecondaryButton>
                          <SecondaryButton
                            onClick={() => void desktopCompanion.replayRoutine(rt.id)}
                            disabled={snap.running}
                          >
                            <Play className="size-3" strokeWidth={1.75} />
                            回放
                          </SecondaryButton>
                          <SecondaryButton onClick={() => void desktopCompanion.deleteRoutine(rt.id)}>
                            <Trash className="size-3" strokeWidth={1.75} />
                          </SecondaryButton>
                        </div>
                      </div>
                    ))}
                  </div>
                ) : (
                  <div className="px-4 py-3 text-xs text-ink-3">
                    暂无已保存流程；在操控/后台模式下完成可复用任务后将自动收录于 `~/.orbit/routines.json`。
                  </div>
                )}
              </Group>

              <Group title="诊断报告与重置">
                <Row
                  label="复制脱敏诊断报告"
                  description="汇总系统权限、模型/裁判状态与最近一次 6 时钟轨迹，自动剥离 API Key、Bearer Token 与个人目录名。"
                >
                  <SecondaryButton
                    onClick={() => void handleCopyDiagnosticReport()}
                    disabled={copyingDiag}
                  >
                    <Copy className="size-3.5" strokeWidth={1.75} />
                    {copyingDiag ? "生成中…" : "复制诊断报告"}
                  </SecondaryButton>
                </Row>
                <Row
                  label="恢复桌面操控默认偏好"
                  description="还原速度、模式、安全倒计时、快捷键与语音偏好，不影响 Orbit API Key。"
                >
                  <SecondaryButton
                    onClick={() => {
                      desktopCompanion.resetDefaults();
                      toast.success("已恢复桌面操控默认设置", { showTimestamp: false });
                    }}
                  >
                    <RotateCcw className="size-3.5" strokeWidth={1.75} />
                    恢复默认
                  </SecondaryButton>
                </Row>
              </Group>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
