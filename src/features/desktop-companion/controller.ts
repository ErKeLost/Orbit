/**
 * Standalone Desktop Companion Controller (100% Freefall 67d3757 Parity).
 *
 * Completely independent from Orbit's project Pi sessions and the Voice page:
 * - Zero WKWebView audio capture (no `getUserMedia`, no `AudioContext.resume()`,
 *   no App Nap throttling, no 22Hz IPC mic-level storm!).
 * - All microphone capture, 24kHz CoreAudio/WinMM playback, EnergyVAD + 320ms pre-roll
 *   + 250ms speculative Early-STT, and persistent multimodal Live WebSocket
 *   (Gemini Live / Gemini Full-Duplex / OpenAI Realtime / Qwen Omni Realtime / ElevenLabs / Rime)
 *   run natively in Rust (`desktop_audio`, `desktop_capture`, `desktop_live`).
 * - Enforces explicit mutual exclusion with Orbit's Pi `voiceCall`.
 * - Enforces First-Frame Disclosure Consent before transmitting screen/audio to any new external company.
 * - Single authoritative owner of `CycleMode`, 3 global shortcuts (`Talk`, `CommandBox`, `Stop`),
 *   live macOS menu-bar disclosure status, and StrictMode-safe event listener lifetimes.
 */

import { isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { register, unregister } from "@tauri-apps/plugin-global-shortcut";
import { voiceCall } from "@/features/voice/model/call";
import { readLocalState, writeLocalState } from "@/lib/local-state";
import { invoke } from "@/lib/native";
import { persistState } from "@/lib/persistent";

export type DesktopMode = "drive" | "background" | "guide" | "dry-run";
export type VoiceEngineMode = "ptt" | "live-vad" | "realtime-live";
export type CaptureScope = "screen" | "app";
export type DeciderMode =
  | "auto"
  | "openai-decision"
  | "jev"
  | "jev-openrouter"
  | "gemini-decision"
  | "nemotron"
  | "structured"
  | "local";
export type CursorSpeedPreset = "slow" | "normal" | "fast";
export type ActionSpeedPreset = "careful" | "normal" | "fast";
export type TakeoverPreset = "off" | "standard" | "sensitive";
export type TtsMode = "system" | "openai" | "volcengine" | "elevenlabs" | "rime" | "off";
export type SttLanguage = "auto" | "zh" | "en";

interface VoiceOption {
  id: string;
  label: string;
  description?: string;
}

interface DeciderBackendOption {
  id: string;
  label: string;
  ready: boolean;
  detail: string;
}

interface DeciderCapabilities {
  hasJev: boolean;
  jevModel: string;
  hasGeminiDecision: boolean;
  hasOpenaiDecision: boolean;
  hasOpenrouter: boolean;
  defaultMode: string;
  options: DeciderBackendOption[];
}

interface RunningDesktopApp {
  name: string;
  bundleId: string;
  pid: number;
}

interface AppNoteEntry {
  app: string;
  lines: string[];
}

interface SavedRoutine {
  id: string;
  name?: string;
  request: string;
  target: string;
  steps: Array<{ action: string; role?: string; label?: string; word?: number }>;
  createdAt: number;
}

interface MemoryEntry {
  text: string;
  at: number;
}

interface UserMemoryDoc {
  version: number;
  enabled: boolean;
  tasks: MemoryEntry[];
  preferences: MemoryEntry[];
}

export interface ActionClockRecord {
  turn: number;
  index: number;
  command: string;
  verdict: string;
  seeMs: number;
  sendMs: number;
  thinkMs: number;
  actMs: number;
  appMs: number;
  checkMs: number;
  confirmWaitMs: number;
  error?: string;
}

export interface TaskHistoryRecord {
  id: string;
  request: string;
  targetApp: string;
  mode: string;
  status: string;
  summary: string;
  provider: string;
  model: string;
  turns: number;
  startedAtMs: number;
  durationMs: number;
  actions: ActionClockRecord[];
}

interface ConsentStatus {
  accepted: boolean;
  recipients: string[];
  missingRecipients: string[];
  acceptedRecipients: string[];
  acceptedAt: number;
}

interface AudioInputDevice {
  id: string;
  name: string;
  isDefault: boolean;
}

interface LocalSpeechModelInfo {
  id: string;
  label: string;
  sizeMb: number;
  languages: string;
  installed: boolean;
  path: string;
  downloadUrl: string;
}

interface DesktopMcpStatus {
  running: boolean;
  port: number;
  url: string;
  token: string;
  tools: string[];
  configSnippet: string;
}

interface ShortcutValidationResult {
  ok: boolean;
  error?: string;
  warning?: string;
}

interface VisionModelOption {
  provider: string;
  model: string;
  label: string;
  hasKey: boolean;
  recommended: boolean;
}

interface SttProviderOption {
  id: string;
  label: string;
  ready: boolean;
  detail: string;
}

interface LiveProviderOption {
  id: string;
  label: string;
  ready: boolean;
  fullDuplex: boolean;
  detail: string;
}

interface DesktopAgentCapabilities {
  visionModels: VisionModelOption[];
  defaultProvider: string;
  defaultModel: string;
  sttOptions: SttProviderOption[];
  defaultStt: string;
  liveOptions: LiveProviderOption[];
  defaultLive: string;
  decider?: DeciderCapabilities;
}

interface CompanionPermissions {
  platform?: string;
  accessibility: boolean;
  inputMonitoring: boolean;
  escapeWatchActive?: boolean;
  screenRecording: boolean;
  microphone: boolean;
}

interface DesktopStepRecord {
  id: string;
  kind: string;
  text: string;
  detail?: string;
  turn?: number;
  elapsedMs: number;
  at: number;
}

interface LiveStatusEventPayload {
  kind: string;
  active: boolean;
  provider?: string;
  role?: string;
  text?: string;
  finalFlag?: boolean;
  detail?: string;
}

interface PersistedPrefs {
  prefsVersion?: number;
  mode: DesktopMode;
  voiceEngine: VoiceEngineMode;
  liveMode: boolean;
  liveProvider: string;
  liveVoice: string;
  liveSpeak: boolean;
  minimizeOnStart: boolean;
  showBuddy: boolean;
  followPointer: boolean;
  cursorSpeed: CursorSpeedPreset;
  actionSpeed: ActionSpeedPreset;
  drawingEnabled: boolean;
  letModelSeeOverlay: boolean;
  letModelSeeDrawings: boolean;
  takeoverTolerance: TakeoverPreset;
  driveAllowed: boolean;
  confirmRisky: boolean;
  confirmTimeoutSecs: number;
  ttsMode: TtsMode;
  ttsVoice: string;
  ttsRate: number;
  sttMode: string;
  sttLanguage: SttLanguage;
  earlyTranscribe: boolean;
  talkShortcut: string;
  commandBoxShortcut: string;
  stopShortcut: string;
  provider: string;
  model: string;
  useAxElements: boolean;
  streamPlanner: boolean;
  fastThinkingOff: boolean;
  captureScope: CaptureScope;
  targetAppPid: number | null;
  targetAppName: string;
  excludeBundleIds: string[];
  selectedInputDevice: string | null;
  deciderMode: DeciderMode;
  headphoneBargeIn: boolean;
  onboardingStep: number;
  onboardingCompleted: boolean;
}

export interface DesktopCompanionSnapshot extends PersistedPrefs {
  active: boolean;
  running: boolean;
  micOpen: boolean;
  liveConnected: boolean;
  liveActiveProvider: string | null;
  liveFullDuplex: boolean;
  livePartial: string;
  liveVoices: VoiceOption[];
  ttsVoices: VoiceOption[];
  runningApps: RunningDesktopApp[];
  appNotes: AppNoteEntry[];
  routines: SavedRoutine[];
  userMemory: UserMemoryDoc;
  historyTasks: TaskHistoryRecord[];
  consentStatus: ConsentStatus | null;
  consentModalOpen: boolean;
  commandBoxOpen: boolean;
  inputDevices: AudioInputDevice[];
  localSpeechModels: LocalSpeechModelInfo[];
  installingSpeechModelId: string | null;
  mcpStatus: DesktopMcpStatus | null;
  capabilities: DesktopAgentCapabilities | null;
  permissions: CompanionPermissions | null;
  lastTranscript: string;
  lastReply: string;
  error: string | null;
  steps: DesktopStepRecord[];
}

const PREFS_KEY = "pi-gui.desktopCompanionPrefs";
const DEFAULT_TALK_SHORTCUT = "Ctrl+Shift+Space";
const DEFAULT_COMMAND_BOX_SHORTCUT = "CommandOrControl+Shift+Space";
const DEFAULT_KILL_SHORTCUT = "Ctrl+Shift+Escape";

const OVERLAY_ACTION_EVENT = "orbit:desktop-overlay-action";
const AGENT_EVENT = "orbit:desktop-agent-event";
const LIVE_EVENT = "orbit:desktop-live-event";
const COMMAND_BOX_EVENT = "orbit:desktop-command-box-toggle";
const COMPANION_KILL_EVENT = "orbit:companion-kill";
const COMPANION_TAKEOVER_EVENT = "orbit:companion-takeover";

const VALID_DECIDER_MODES: readonly DeciderMode[] = [
  "auto",
  "openai-decision",
  "jev",
  "jev-openrouter",
  "gemini-decision",
  "nemotron",
  "structured",
  "local",
] as const;

const VALID_TTS_MODES: readonly TtsMode[] = [
  "system",
  "openai",
  "volcengine",
  "elevenlabs",
  "rime",
  "off",
] as const;

const DEFAULT_PREFS: PersistedPrefs = {
  prefsVersion: 7,
  mode: "background",
  voiceEngine: "ptt",
  liveMode: false,
  liveProvider: "gemini-duplex:gemini-live-duplex-1",
  liveVoice: "",
  liveSpeak: true,
  minimizeOnStart: true,
  showBuddy: true,
  followPointer: true,
  cursorSpeed: "normal",
  actionSpeed: "normal",
  drawingEnabled: true,
  letModelSeeOverlay: false,
  letModelSeeDrawings: true,
  takeoverTolerance: "standard",
  driveAllowed: false,
  confirmRisky: true,
  confirmTimeoutSecs: 10,
  ttsMode: "system",
  ttsVoice: "",
  ttsRate: 1.05,
  sttMode: "elevenlabs-scribe",
  sttLanguage: "auto",
  earlyTranscribe: true,
  talkShortcut: DEFAULT_TALK_SHORTCUT,
  commandBoxShortcut: DEFAULT_COMMAND_BOX_SHORTCUT,
  stopShortcut: "",
  provider: "github-copilot",
  model: "claude-haiku-5.5",
  useAxElements: true,
  streamPlanner: true,
  fastThinkingOff: true,
  captureScope: "screen",
  targetAppPid: null,
  targetAppName: "",
  excludeBundleIds: [],
  selectedInputDevice: null,
  deciderMode: "auto",
  headphoneBargeIn: false,
  onboardingStep: 0,
  onboardingCompleted: false,
};

/**
 * Normalize a Tauri shortcut string into canonical sorted-modifier form (`cmd+shift+space`)
 * for system-shortcut conflict validation (1:1 Freefall HotkeyRecorder 35+ conflict guard).
 */
function normalizeShortcutSignature(raw: string): {
  mods: Set<string>;
  key: string;
  canonical: string;
} {
  const parts = raw
    .split("+")
    .map((p) => p.trim().toLowerCase())
    .filter(Boolean);
  const mods = new Set<string>();
  let key = "";
  for (const part of parts) {
    if (
      part === "super" ||
      part === "meta" ||
      part === "cmd" ||
      part === "command" ||
      part === "commandorcontrol" ||
      part === "cmdorctrl"
    ) {
      mods.add("cmd");
    } else if (part === "ctrl" || part === "control") {
      mods.add("ctrl");
    } else if (part === "alt" || part === "option" || part === "opt") {
      mods.add("alt");
    } else if (part === "shift") {
      mods.add("shift");
    } else {
      key = part === "`" ? "backquote" : part === "," ? "comma" : part === "." ? "period" : part;
    }
  }
  const ordered = ["ctrl", "alt", "shift", "cmd"].filter((m) => mods.has(m));
  return {
    mods,
    key,
    canonical: [...ordered, key].filter(Boolean).join("+"),
  };
}

/** 38 reserved macOS / OS system shortcuts blocked from global registration (Freefall parity). */
const RESERVED_SYSTEM_SHORTCUTS: Record<string, string> = {
  "cmd+c": "复制（Copy）",
  "cmd+v": "粘贴（Paste）",
  "cmd+x": "剪切（Cut）",
  "cmd+a": "全选（Select All）",
  "cmd+z": "撤销（Undo）",
  "shift+cmd+z": "重做（Redo）",
  "cmd+y": "重做 / 历史记录",
  "cmd+q": "退出当前应用（Quit）",
  "cmd+w": "关闭当前窗口（Close）",
  "alt+cmd+w": "关闭所有窗口",
  "cmd+h": "隐藏当前应用（Hide）",
  "alt+cmd+h": "隐藏其他应用",
  "cmd+m": "最小化窗口（Minimize）",
  "cmd+n": "新建窗口（New）",
  "cmd+o": "打开文件（Open）",
  "cmd+p": "打印（Print）",
  "cmd+s": "保存文件（Save）",
  "cmd+t": "新建标签页（New Tab）",
  "shift+cmd+t": "恢复关闭的标签页",
  "cmd+f": "查找（Find）",
  "cmd+g": "查找下一个",
  "cmd+r": "刷新（Reload）",
  "cmd+l": "聚焦地址栏",
  "cmd+k": "命令面板 / 链接",
  "cmd+i": "斜体 / 显示简介",
  "cmd+b": "加粗",
  "cmd+u": "下划线",
  "cmd+tab": "切换应用（App Switcher）",
  "shift+cmd+tab": "反向切换应用",
  "cmd+space": "Spotlight 聚焦搜索",
  "alt+cmd+space": "Finder 搜索窗口",
  "cmd+backquote": "切换同应用窗口",
  "cmd+comma": "应用偏好设置",
  "cmd+period": "系统取消操作",
  "shift+cmd+3": "系统全屏截图",
  "shift+cmd+4": "系统区域截图",
  "shift+cmd+5": "系统截屏与录屏工具",
  "shift+cmd+q": "注销当前账户",
  "alt+cmd+escape": "强制退出应用（Force Quit）",
  "ctrl+cmd+q": "锁定屏幕（Lock Screen）",
  "ctrl+cmd+f": "切换全屏模式",
  "ctrl+cmd+space": "表情与符号选择器",
  "alt+f4": "关闭窗口（Windows）",
  "alt+tab": "切换窗口（Windows/Linux）",
  "ctrl+alt+delete": "系统安全选项",
};

export function validateGlobalShortcut(shortcut: string): ShortcutValidationResult {
  const trimmed = shortcut.trim();
  if (!trimmed) {
    return { ok: false, error: "快捷键不能为空" };
  }
  const sig = normalizeShortcutSignature(trimmed);
  if (!sig.key) {
    return { ok: false, error: "需要包含至少一个主键（字母、数字、空格或功能键）" };
  }
  if (sig.mods.size === 0) {
    return { ok: false, error: "全局快捷键必须包含修饰键（Ctrl / Option / Shift / Command）" };
  }
  const conflict = RESERVED_SYSTEM_SHORTCUTS[sig.canonical];
  if (conflict) {
    return {
      ok: false,
      error: `与系统保留快捷键「${conflict}」冲突，请换用其他组合（如加入 Shift 或 Option）`,
    };
  }
  if (sig.canonical === "ctrl+space") {
    return {
      ok: true,
      warning: "提示：Ctrl+Space 常与系统输入法切换快捷键冲突；若按键无反应，建议改用 Ctrl+Shift+Space。",
    };
  }
  return { ok: true };
}

function liveVoiceEngineKey(spec: string): string {
  const low = spec.toLowerCase();
  if (low.startsWith("gemini")) return "gemini";
  if (low.startsWith("rime")) return "rime-prism";
  if (low.startsWith("elevenlabs")) return "elevenlabs";
  if (low.startsWith("openai")) return "openai";
  return "";
}

function isDesktopCompanionPlatform(): boolean {
  if (!isTauri() || typeof navigator === "undefined") return false;
  const ua = `${navigator.platform || ""} ${navigator.userAgent || ""}`;
  if (/android|iphone|ipad|ipod/i.test(ua)) return false;
  return /mac|win|linux/i.test(ua);
}

function cursorSpeedValue(preset: CursorSpeedPreset): number {
  if (preset === "slow") return 0.68;
  if (preset === "fast") return 1.65;
  return 1.0;
}

function takeoverTolerancePx(preset: TakeoverPreset): number {
  if (preset === "off") return 0;
  if (preset === "sensitive") return 42;
  return 90;
}

function loadPersistedPrefs(): PersistedPrefs {
  try {
    const raw = readLocalState(PREFS_KEY);
    if (!raw) return { ...DEFAULT_PREFS };
    const parsed = JSON.parse(raw) as Partial<PersistedPrefs>;
    const pickBool = (v: unknown, fallback: boolean) => (typeof v === "boolean" ? v : fallback);
    const pickNum = (v: unknown, min: number, max: number, fallback: number) =>
      typeof v === "number" && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : fallback;
    const pickStr = (v: unknown, fallback: string) => (typeof v === "string" ? v : fallback);
    const pickEnum = <T extends string>(v: unknown, valid: readonly T[], fallback: T): T =>
      typeof v === "string" && (valid as readonly string[]).includes(v) ? (v as T) : fallback;

    let rawProvider = pickStr(parsed.provider, DEFAULT_PREFS.provider);
    let rawModel = pickStr(parsed.model, DEFAULT_PREFS.model);
    const savedVer = typeof parsed.prefsVersion === "number" ? parsed.prefsVersion : 1;
    if (rawProvider.toLowerCase() === "dcloud") {
      rawProvider = DEFAULT_PREFS.provider;
      rawModel = DEFAULT_PREFS.model;
    }
    if (rawProvider === "volcengine" && rawModel === "doubao-seed-2-1-turbo-260628") {
      rawModel = "doubao-seed-2-0-mini-260428";
    }
    let rawLiveProvider = pickStr(parsed.liveProvider, DEFAULT_PREFS.liveProvider);
    if (
      savedVer < 4 &&
      (rawLiveProvider.startsWith("qwen-realtime:") ||
        rawLiveProvider === "openai-realtime:gpt-4o-realtime-preview")
    ) {
      rawLiveProvider = "";
    }

    const legacyLive = savedVer < 2 ? false : pickBool(parsed.liveMode, DEFAULT_PREFS.liveMode);
    const voiceEngine = pickEnum<VoiceEngineMode>(
      parsed.voiceEngine,
      ["ptt", "live-vad", "realtime-live"] as const,
      legacyLive ? "live-vad" : DEFAULT_PREFS.voiceEngine,
    );

    const excludeBundleIds = Array.isArray(parsed.excludeBundleIds)
      ? parsed.excludeBundleIds.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
      : [];

    return {
      prefsVersion: 7,
      mode: pickEnum(parsed.mode, ["drive", "background", "guide", "dry-run"] as const, DEFAULT_PREFS.mode),
      voiceEngine,
      liveMode: voiceEngine !== "ptt",
      liveProvider: rawLiveProvider,
      liveVoice: pickStr(parsed.liveVoice, DEFAULT_PREFS.liveVoice),
      liveSpeak: savedVer < 4 ? true : pickBool(parsed.liveSpeak, DEFAULT_PREFS.liveSpeak),
      minimizeOnStart: pickBool(parsed.minimizeOnStart, DEFAULT_PREFS.minimizeOnStart),
      showBuddy: pickBool(parsed.showBuddy, DEFAULT_PREFS.showBuddy),
      followPointer: pickBool(parsed.followPointer, DEFAULT_PREFS.followPointer),
      cursorSpeed: pickEnum(parsed.cursorSpeed, ["slow", "normal", "fast"] as const, DEFAULT_PREFS.cursorSpeed),
      actionSpeed: pickEnum(parsed.actionSpeed, ["careful", "normal", "fast"] as const, DEFAULT_PREFS.actionSpeed),
      drawingEnabled: pickBool(parsed.drawingEnabled, DEFAULT_PREFS.drawingEnabled),
      letModelSeeOverlay: pickBool(parsed.letModelSeeOverlay, DEFAULT_PREFS.letModelSeeOverlay),
      letModelSeeDrawings: pickBool(parsed.letModelSeeDrawings, DEFAULT_PREFS.letModelSeeDrawings),
      takeoverTolerance: pickEnum(
        parsed.takeoverTolerance,
        ["off", "standard", "sensitive"] as const,
        DEFAULT_PREFS.takeoverTolerance,
      ),
      driveAllowed: pickBool(parsed.driveAllowed, savedVer < 7 ? true : DEFAULT_PREFS.driveAllowed),
      confirmRisky: pickBool(parsed.confirmRisky, DEFAULT_PREFS.confirmRisky),
      confirmTimeoutSecs: pickNum(parsed.confirmTimeoutSecs, 3, 30, DEFAULT_PREFS.confirmTimeoutSecs),
      ttsMode: pickEnum(parsed.ttsMode, VALID_TTS_MODES, DEFAULT_PREFS.ttsMode),
      ttsVoice: pickStr(parsed.ttsVoice, DEFAULT_PREFS.ttsVoice),
      ttsRate: pickNum(parsed.ttsRate, 0.6, 1.6, DEFAULT_PREFS.ttsRate),
      sttMode: pickStr(parsed.sttMode, DEFAULT_PREFS.sttMode),
      sttLanguage: pickEnum(parsed.sttLanguage, ["auto", "zh", "en"] as const, DEFAULT_PREFS.sttLanguage),
      earlyTranscribe: pickBool(parsed.earlyTranscribe, DEFAULT_PREFS.earlyTranscribe),
      talkShortcut: pickStr(parsed.talkShortcut, DEFAULT_PREFS.talkShortcut) || DEFAULT_TALK_SHORTCUT,
      commandBoxShortcut:
        pickStr(parsed.commandBoxShortcut, DEFAULT_PREFS.commandBoxShortcut) ||
        DEFAULT_COMMAND_BOX_SHORTCUT,
      stopShortcut: pickStr(parsed.stopShortcut, DEFAULT_PREFS.stopShortcut),
      provider: rawProvider,
      model: rawModel,
      useAxElements: pickBool(parsed.useAxElements, DEFAULT_PREFS.useAxElements),
      streamPlanner: pickBool(parsed.streamPlanner, DEFAULT_PREFS.streamPlanner),
      fastThinkingOff: pickBool(parsed.fastThinkingOff, DEFAULT_PREFS.fastThinkingOff),
      captureScope: pickEnum(parsed.captureScope, ["screen", "app"] as const, DEFAULT_PREFS.captureScope),
      targetAppPid: null,
      targetAppName: pickStr(parsed.targetAppName, DEFAULT_PREFS.targetAppName),
      excludeBundleIds,
      selectedInputDevice:
        typeof parsed.selectedInputDevice === "string" && parsed.selectedInputDevice.trim()
          ? parsed.selectedInputDevice
          : null,
      deciderMode: pickEnum(parsed.deciderMode, VALID_DECIDER_MODES, DEFAULT_PREFS.deciderMode),
      headphoneBargeIn: pickBool(parsed.headphoneBargeIn, DEFAULT_PREFS.headphoneBargeIn),
      onboardingStep: pickNum(parsed.onboardingStep, 0, 4, DEFAULT_PREFS.onboardingStep),
      onboardingCompleted: pickBool(parsed.onboardingCompleted, savedVer < 7 ? true : false),
    };
  } catch {
    return { ...DEFAULT_PREFS };
  }
}

class DesktopCompanionController {
  private snap: DesktopCompanionSnapshot = {
    ...loadPersistedPrefs(),
    active: false,
    running: false,
    micOpen: false,
    liveConnected: false,
    liveActiveProvider: null,
    liveFullDuplex: false,
    livePartial: "",
    liveVoices: [],
    ttsVoices: [],
    runningApps: [],
    appNotes: [],
    routines: [],
    userMemory: { version: 1, enabled: true, tasks: [], preferences: [] },
    historyTasks: [],
    consentStatus: null,
    consentModalOpen: false,
    commandBoxOpen: false,
    inputDevices: [],
    localSpeechModels: [],
    installingSpeechModelId: null,
    mcpStatus: null,
    capabilities: null,
    permissions: null,
    lastTranscript: "",
    lastReply: "",
    error: null,
    steps: [],
  };

  private listeners = new Set<() => void>();
  private installed = false;
  private installEpoch = 0;
  private cleanups: Array<() => void> = [];
  private registeredTalkShortcut: string | null = null;
  private registeredCommandBoxShortcut: string | null = null;
  private registeredStopShortcut: string | null = null;
  private pendingConsentAction: (() => Promise<void> | void) | null = null;
  private pttHeld = false;
  private pttEpoch = 0;
  private stepSeq = 0;

  getSnapshot = (): DesktopCompanionSnapshot => this.snap;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private set(patch: Partial<DesktopCompanionSnapshot>) {
    this.snap = { ...this.snap, ...patch };
    for (const listener of this.listeners) {
      try {
        listener();
      } catch {
        // ignore subscriber errors
      }
    }
  }

  private savePrefs(patch: Partial<PersistedPrefs>, syncOverlay = false) {
    const mergedVoice = patch.voiceEngine ?? this.snap.voiceEngine;
    const normalizedPatch: Partial<PersistedPrefs> = {
      ...patch,
      liveMode: mergedVoice !== "ptt",
    };
    this.set(normalizedPatch);
    const persisted: PersistedPrefs = {
      prefsVersion: 7,
      mode: this.snap.mode,
      voiceEngine: this.snap.voiceEngine,
      liveMode: this.snap.liveMode,
      liveProvider: this.snap.liveProvider,
      liveVoice: this.snap.liveVoice,
      liveSpeak: this.snap.liveSpeak,
      minimizeOnStart: this.snap.minimizeOnStart,
      showBuddy: this.snap.showBuddy,
      followPointer: this.snap.followPointer,
      cursorSpeed: this.snap.cursorSpeed,
      actionSpeed: this.snap.actionSpeed,
      drawingEnabled: this.snap.drawingEnabled,
      letModelSeeOverlay: this.snap.letModelSeeOverlay,
      letModelSeeDrawings: this.snap.letModelSeeDrawings,
      takeoverTolerance: this.snap.takeoverTolerance,
      driveAllowed: this.snap.driveAllowed,
      confirmRisky: this.snap.confirmRisky,
      confirmTimeoutSecs: this.snap.confirmTimeoutSecs,
      ttsMode: this.snap.ttsMode,
      ttsVoice: this.snap.ttsVoice,
      ttsRate: this.snap.ttsRate,
      sttMode: this.snap.sttMode,
      sttLanguage: this.snap.sttLanguage,
      earlyTranscribe: this.snap.earlyTranscribe,
      talkShortcut: this.snap.talkShortcut,
      commandBoxShortcut: this.snap.commandBoxShortcut,
      stopShortcut: this.snap.stopShortcut,
      provider: this.snap.provider,
      model: this.snap.model,
      useAxElements: this.snap.useAxElements,
      streamPlanner: this.snap.streamPlanner,
      fastThinkingOff: this.snap.fastThinkingOff,
      captureScope: this.snap.captureScope,
      targetAppPid: null,
      targetAppName: this.snap.targetAppName,
      excludeBundleIds: this.snap.excludeBundleIds,
      selectedInputDevice: this.snap.selectedInputDevice,
      deciderMode: this.snap.deciderMode,
      headphoneBargeIn: this.snap.headphoneBargeIn,
      onboardingStep: this.snap.onboardingStep,
      onboardingCompleted: this.snap.onboardingCompleted,
    };
    const serialized = JSON.stringify(persisted);
    writeLocalState(PREFS_KEY, serialized);
    persistState(PREFS_KEY, serialized);
    if (syncOverlay) {
      void this.syncOverlayPrefs();
    }
    if (
      "provider" in patch ||
      "liveProvider" in patch ||
      "deciderMode" in patch ||
      "sttMode" in patch ||
      "voiceEngine" in patch ||
      "captureScope" in patch ||
      "targetAppName" in patch
    ) {
      void this.refreshConsent().then(() => this.syncDisclosureBanner());
    }
  }

  private async syncOverlayPrefs() {
    if (!isTauri()) return;
    await invoke("desktop_agent_apply_prefs", {
      prefs: {
        showBuddy: this.snap.showBuddy,
        followPointer: this.snap.followPointer,
        cursorSpeed: cursorSpeedValue(this.snap.cursorSpeed),
        drawingEnabled: this.snap.drawingEnabled,
        letModelSeeOverlay: this.snap.letModelSeeOverlay,
        letModelSeeDrawings: this.snap.letModelSeeDrawings,
        takeoverTolerancePx: takeoverTolerancePx(this.snap.takeoverTolerance),
      },
    }).catch(() => undefined);
  }

  private computeDisclosureLabel(): string {
    if (!this.snap.active) return "";
    const recipients = (this.snap.consentStatus?.recipients ?? []).filter(
      (r) => r !== "Local (this computer)",
    );
    const dest = recipients.length > 0 ? recipients.join(" / ") : "Local";
    if (this.snap.captureScope === "app" && this.snap.targetAppName) {
      return `Private: ${this.snap.targetAppName} → ${dest}`;
    }
    if (this.snap.voiceEngine === "realtime-live" && this.snap.liveConnected) {
      return `Screen+Mic → ${dest}`;
    }
    return `Screen → ${dest}`;
  }

  private syncDisclosureBanner() {
    if (!isTauri()) return;
    const text = this.computeDisclosureLabel();
    void invoke("desktop_overlay_set_disclosure", { text }).catch(() => undefined);
  }

  /**
   * Freefall mode lock: `drive` full-screen mouse/keyboard takeover requires explicit `driveAllowed`,
   * whereas `background`, `guide`, and `dry-run` stay always usable.
   */
  private effectiveMode(): DesktopMode {
    if (!this.snap.driveAllowed && this.snap.mode === "drive") {
      return "background";
    }
    return this.snap.mode;
  }

  private nativeVoiceConfig(kind: "live-vad" | "ptt") {
    return {
      kind,
      sttMode: this.snap.sttMode,
      earlyTranscribe: this.snap.earlyTranscribe,
      provider: this.snap.provider,
      model: this.snap.model,
      mode: this.effectiveMode(),
      speakReplies: this.snap.ttsMode !== "off",
      ttsMode: this.snap.ttsMode,
      ttsVoice: this.snap.ttsVoice || undefined,
      ttsRate: this.snap.ttsRate,
      confirmRisky: this.snap.confirmRisky,
      confirmTimeoutSecs: this.snap.confirmTimeoutSecs,
      actionSpeed: this.snap.actionSpeed,
      useAxElements: this.snap.useAxElements,
      fastThinkingOff: this.snap.fastThinkingOff,
      headphoneBargeIn: this.snap.headphoneBargeIn,
      deciderMode: this.snap.deciderMode,
      captureScope: this.snap.captureScope,
      targetAppPid: this.snap.targetAppPid ?? undefined,
      targetAppName: this.snap.targetAppName || undefined,
    };
  }

  private async ensureVoiceCallReleased() {
    if (voiceCall.getSnapshot().state !== "off") {
      await voiceCall.stop().catch(() => undefined);
    }
  }

  private pushStep(step: Omit<DesktopStepRecord, "id" | "at">) {
    const next: DesktopStepRecord = {
      ...step,
      id: `step-${++this.stepSeq}`,
      at: Date.now(),
    };
    this.set({ steps: [next, ...this.snap.steps].slice(0, 60) });
  }

  // ------------------------------------------------------------------ Consent Gate

  async refreshConsent(): Promise<ConsentStatus | null> {
    if (!isTauri()) return null;
    try {
      const status = await invoke<ConsentStatus>("desktop_consent_status", {
        plannerProvider: this.snap.provider,
        liveProvider:
          this.snap.voiceEngine === "realtime-live" ? this.snap.liveProvider || null : null,
        deciderMode: this.snap.deciderMode,
        sttProvider: this.snap.voiceEngine !== "realtime-live" ? this.snap.sttMode || null : null,
      });
      this.set({ consentStatus: status });
      return status;
    } catch {
      return null;
    }
  }

  private async ensureConsent(onApproved: () => Promise<void> | void): Promise<boolean> {
    if (!isTauri()) return true;
    const status = await this.refreshConsent();
    if (!status || status.accepted) {
      return true;
    }
    this.pendingConsentAction = onApproved;
    this.set({ consentModalOpen: true });
    return false;
  }

  async acceptConsent() {
    if (!isTauri()) {
      this.set({ consentModalOpen: false });
      return;
    }
    const recipients = this.snap.consentStatus?.recipients ?? [];
    try {
      await invoke("desktop_consent_accept", { recipients });
      await this.refreshConsent();
      this.set({ consentModalOpen: false });
      this.syncDisclosureBanner();
      const pending = this.pendingConsentAction;
      this.pendingConsentAction = null;
      if (pending) {
        await pending();
      }
    } catch (cause) {
      this.set({ error: cause instanceof Error ? cause.message : String(cause) });
    }
  }

  declineConsent() {
    this.pendingConsentAction = null;
    this.set({ consentModalOpen: false });
  }

  async resetConsent() {
    if (!isTauri()) return;
    await invoke("desktop_consent_reset").catch(() => undefined);
    await this.refreshConsent();
  }

  // ------------------------------------------------------------------ lifecycle

  install(): () => void {
    if (!isTauri() || this.installed) return () => undefined;
    this.installed = true;
    const myEpoch = ++this.installEpoch;
    let disposed = false;

    const addListen = <T,>(eventName: string, handler: (payload: T) => void) => {
      void listen<T>(eventName, (event) => {
        if (disposed || myEpoch !== this.installEpoch) return;
        handler(event.payload);
      })
        .then((unlisten) => {
          if (disposed || myEpoch !== this.installEpoch) {
            unlisten();
          } else {
            this.cleanups.push(unlisten);
          }
        })
        .catch(() => undefined);
    };

    void this.refreshCapabilities();
    void this.refreshPermissions();
    void this.refreshRunningApps();
    void this.refreshMemory();
    void this.refreshInputDevices();
    void this.refreshLocalSpeechModels();
    void this.refreshMcpStatus();
    void this.refreshConsent();
    void this.syncOverlayPrefs();
    if (this.snap.excludeBundleIds.length > 0) {
      void invoke("desktop_agent_set_exclude_apps", {
        bundleIds: this.snap.excludeBundleIds,
      }).catch(() => undefined);
    }
    if (this.snap.selectedInputDevice) {
      void invoke("desktop_audio_set_input_device", {
        deviceId: this.snap.selectedInputDevice,
      }).catch(() => undefined);
    }

    // 1. Native overlay actions
    addListen<string>(OVERLAY_ACTION_EVENT, (raw) => {
      const action = String(raw ?? "");
      if (action === "toggle-mic") {
        void this.toggleMic();
      } else if (action === "cycle-mode") {
        const order: DesktopMode[] = this.snap.driveAllowed
          ? ["drive", "background", "guide", "dry-run"]
          : ["background", "guide", "dry-run"];
        const next = order[(order.indexOf(this.effectiveMode()) + 1) % order.length];
        this.savePrefs({ mode: next });
        const modeLabel =
          next === "drive" ? "操控" : next === "background" ? "后台" : next === "guide" ? "指路" : "演练";
        void invoke("desktop_agent_overlay_update", {
          mode: next,
          say: `已切换到${modeLabel}模式`,
        }).catch(() => undefined);
      } else if (action === "return-to-orbit") {
        void this.stopAllAudio();
        this.set({
          active: false,
          running: false,
          micOpen: false,
          liveConnected: false,
          liveActiveProvider: null,
          liveFullDuplex: false,
          livePartial: "",
        });
        this.syncDisclosureBanner();
      } else if (action === "stop" || action === "takeover-pause") {
        this.set({ running: false });
      }
    });

    // 2. Floating Command Box toggle event (from Rust `desktop_command_box_toggle`)
    addListen<unknown>(COMMAND_BOX_EVENT, () => {
      this.set({ commandBoxOpen: !this.snap.commandBoxOpen });
    });

    // 3. Rust desktop-agent execution progress events
    addListen<{
      kind: string;
      text: string;
      detail?: string;
      mode?: DesktopMode;
      turn?: number;
      elapsedMs: number;
    }>(AGENT_EVENT, (p) => {
      if (!p) return;
      this.pushStep({
        kind: p.kind,
        text: p.text,
        detail: p.detail,
        turn: p.turn,
        elapsedMs: p.elapsedMs ?? 0,
      });
      if (p.kind === "started") {
        this.set({ running: true, error: null });
      } else if (p.kind === "say") {
        this.set({ lastReply: p.text });
      } else if (p.kind === "done") {
        this.set({ running: false, lastReply: p.text, error: null });
        void this.refreshHistory();
        void this.refreshUserMemory();
      } else if (p.kind === "error") {
        this.set({ running: false, error: p.text });
        void this.refreshHistory();
      } else if (p.kind === "stopped") {
        this.set({ running: false });
        void this.refreshHistory();
      }
    });

    // 4. Native Multimodal Live & CoreAudio voice events
    addListen<LiveStatusEventPayload>(LIVE_EVENT, (p) => {
      if (!p) return;
      if (p.kind === "state") {
        const provider = p.provider ?? this.snap.liveActiveProvider;
        const opt = this.snap.capabilities?.liveOptions.find((o) => o.id === provider);
        this.set({
          liveConnected: p.active,
          micOpen: p.active,
          liveActiveProvider: p.active ? (provider ?? null) : null,
          liveFullDuplex: p.active ? Boolean(opt?.fullDuplex) : false,
        });
        this.syncDisclosureBanner();
        if (p.detail) {
          this.pushStep({
            kind: p.active ? "started" : "stopped",
            text: p.active ? `Live 已连接 (${provider ?? ""})` : "Live 已断开",
            detail: p.detail,
            elapsedMs: 0,
          });
        }
      } else if (p.kind === "transcript" && p.text) {
        if (p.role === "user") {
          this.set({
            lastTranscript: p.text,
            livePartial: p.finalFlag ? "" : p.text,
          });
          if (p.finalFlag) {
            this.pushStep({
              kind: "step",
              text: `你说：${p.text}`,
              detail: p.provider ?? "语音",
              elapsedMs: 0,
            });
          }
        } else if (p.role === "agent") {
          this.set({ lastReply: p.text });
          if (p.finalFlag) {
            this.pushStep({
              kind: "say",
              text: p.text,
              detail: p.provider ?? "Live",
              elapsedMs: 0,
            });
          }
        }
      } else if (p.kind === "tool" && p.text) {
        this.pushStep({
          kind: "step",
          text: p.text,
          detail: p.detail ?? "Live 工具",
          elapsedMs: 0,
        });
      } else if (p.kind === "mic_stall" || p.kind === "error") {
        const msg = p.detail ?? p.text ?? "原生语音通道异常";
        this.set({ error: msg });
        this.pushStep({
          kind: "error",
          text: msg,
          detail: p.kind,
          elapsedMs: 0,
        });
      }
    });

    // 5. Hardware Esc×2 killswitch & human takeover events
    addListen<unknown>(COMPANION_KILL_EVENT, () => {
      this.pttHeld = false;
      this.pttEpoch += 1;
      void this.stopAllAudio();
      this.set({
        running: false,
        micOpen: false,
        liveConnected: false,
        liveActiveProvider: null,
        liveFullDuplex: false,
      });
      this.syncDisclosureBanner();
      this.pushStep({
        kind: "stopped",
        text: "Esc ×2 毫秒级急停",
        detail: "硬件事件拦截",
        elapsedMs: 0,
      });
    });

    addListen<{ reason?: string }>(COMPANION_TAKEOVER_EVENT, (payload) => {
      this.set({ running: false });
      this.pushStep({
        kind: "stopped",
        text: "你已接管键鼠，Orbit 自动暂停",
        detail: payload?.reason ?? "接管保护",
        elapsedMs: 0,
      });
    });

    // Delay global shortcut registration past initial startup so we never collide
    // with `installQuickComposerShortcut`'s synchronous `isRegistered` call.
    const shortcutTimer = window.setTimeout(() => {
      if (!disposed && this.installed && myEpoch === this.installEpoch) {
        void this.installGlobalShortcuts(myEpoch);
      }
    }, 2_000);
    this.cleanups.push(() => window.clearTimeout(shortcutTimer));

    return () => {
      disposed = true;
      this.dispose();
    };
  }

  private async installGlobalShortcuts(epoch: number) {
    if (!isTauri() || !this.installed || epoch !== this.installEpoch) return;
    // 1. Talk / Barge-in shortcut
    const talkKey = this.snap.talkShortcut;
    if (talkKey) {
      try {
        await register(talkKey, (event) => {
          if (event.state === "Pressed") void this.handleTalkHotkey(true);
          else if (event.state === "Released") void this.handleTalkHotkey(false);
        });
        if (!this.installed || epoch !== this.installEpoch) {
          void unregister(talkKey).catch(() => undefined);
          return;
        }
        this.registeredTalkShortcut = talkKey;
      } catch {
        // ignore conflict
      }
    }

    // 2. Floating Command Box shortcut (Freefall Cmd+Shift+Space parity)
    if (!this.installed || epoch !== this.installEpoch) return;
    const boxKey = this.snap.commandBoxShortcut;
    if (boxKey && boxKey !== talkKey) {
      try {
        await register(boxKey, (event) => {
          if (event.state === "Pressed") {
            void invoke("desktop_command_box_toggle").catch(() => {
              this.set({ commandBoxOpen: !this.snap.commandBoxOpen });
            });
          }
        });
        if (!this.installed || epoch !== this.installEpoch) {
          void unregister(boxKey).catch(() => undefined);
          return;
        }
        this.registeredCommandBoxShortcut = boxKey;
      } catch {
        // ignore conflict
      }
    }

    // 3. Built-in Kill shortcut + optional custom Stop shortcut
    if (!this.installed || epoch !== this.installEpoch) return;
    try {
      await register(DEFAULT_KILL_SHORTCUT, (event) => {
        if (event.state === "Pressed") void this.stopTask();
      });
      if (!this.installed || epoch !== this.installEpoch) {
        void unregister(DEFAULT_KILL_SHORTCUT).catch(() => undefined);
        return;
      }
      this.cleanups.push(() => {
        void unregister(DEFAULT_KILL_SHORTCUT).catch(() => undefined);
      });
    } catch {
      // ignore
    }

    if (!this.installed || epoch !== this.installEpoch) return;
    const stopKey = this.snap.stopShortcut;
    if (stopKey && stopKey !== DEFAULT_KILL_SHORTCUT && stopKey !== talkKey && stopKey !== boxKey) {
      try {
        await register(stopKey, (event) => {
          if (event.state === "Pressed") void this.stopTask();
        });
        if (!this.installed || epoch !== this.installEpoch) {
          void unregister(stopKey).catch(() => undefined);
          return;
        }
        this.registeredStopShortcut = stopKey;
      } catch {
        // ignore
      }
    }
  }

  dispose() {
    this.installed = false;
    this.installEpoch += 1;
    this.pttHeld = false;
    this.pttEpoch += 1;
    void this.stopAllAudio();
    for (const prev of [
      this.registeredTalkShortcut,
      this.registeredCommandBoxShortcut,
      this.registeredStopShortcut,
    ]) {
      if (prev) void unregister(prev).catch(() => undefined);
    }
    this.registeredTalkShortcut = null;
    this.registeredCommandBoxShortcut = null;
    this.registeredStopShortcut = null;
    for (const cleanup of this.cleanups.splice(0)) {
      try {
        cleanup();
      } catch {
        // ignore
      }
    }
  }

  // ------------------------------------------------------------------ config, devices & models

  async refreshCapabilities() {
    if (!isTauri()) return;
    try {
      const caps = await invoke<DesktopAgentCapabilities>("desktop_agent_capabilities");
      const currentValid = caps.visionModels.some(
        (m) => m.provider === this.snap.provider && m.model === this.snap.model && m.hasKey,
      );
      const currentSttReady = caps.sttOptions.some((s) => s.id === this.snap.sttMode && s.ready);
      const liveOptions = caps.liveOptions ?? [];
      const currentLiveReady = liveOptions.some(
        (l) => l.id === this.snap.liveProvider && l.ready,
      );
      const resolvedLive = currentLiveReady
        ? this.snap.liveProvider
        : caps.defaultLive || liveOptions.find((l) => l.ready)?.id || liveOptions[0]?.id || "";
      this.set({
        capabilities: caps,
        provider: currentValid ? this.snap.provider : caps.defaultProvider,
        model: currentValid ? this.snap.model : caps.defaultModel,
        sttMode: currentSttReady ? this.snap.sttMode : caps.defaultStt,
        liveProvider: resolvedLive,
      });
      void this.refreshVoiceCatalogs(resolvedLive, this.snap.ttsMode);
      void this.refreshConsent();
    } catch {
      // ignore on non-desktop
    }
  }

  async refreshVoiceCatalogs(liveSpec = this.snap.liveProvider, ttsMode = this.snap.ttsMode) {
    if (!isTauri()) return;
    const liveKey = liveVoiceEngineKey(liveSpec);
    const ttsKey =
      ttsMode === "elevenlabs" || ttsMode === "rime" || ttsMode === "volcengine" || ttsMode === "openai"
        ? ttsMode
        : "";
    const [liveRes, ttsRes] = await Promise.all([
      liveKey
        ? invoke<{ voices?: VoiceOption[] }>("speech_list_voices", { engine: liveKey }).catch(() => ({
            voices: [],
          }))
        : Promise.resolve({ voices: [] }),
      ttsKey
        ? invoke<{ voices?: VoiceOption[] }>("speech_list_voices", { engine: ttsKey }).catch(() => ({
            voices: [],
          }))
        : Promise.resolve({ voices: [] }),
    ]);
    const liveVoices = liveRes?.voices ?? [];
    const ttsVoices = ttsRes?.voices ?? [];
    const nextLiveVoice = liveVoices.some((v) => v.id === this.snap.liveVoice)
      ? this.snap.liveVoice
      : (liveVoices[0]?.id ?? "");
    const nextTtsVoice = ttsVoices.some((v) => v.id === this.snap.ttsVoice)
      ? this.snap.ttsVoice
      : (ttsVoices[0]?.id ?? "");
    this.set({
      liveVoices,
      ttsVoices,
      liveVoice: nextLiveVoice,
      ttsVoice: nextTtsVoice,
    });
  }

  async refreshPermissions() {
    if (!isTauri()) return;
    try {
      const perms = await invoke<CompanionPermissions>("companion_permissions_status");
      this.set({ permissions: perms });
    } catch {
      // ignore
    }
  }

  async openPermissionSettings(
    kind: "accessibility" | "input-monitoring" | "screen-recording" | "microphone",
  ) {
    if (!isTauri()) return;
    await invoke("companion_open_permission_settings", { kind }).catch(() => undefined);
  }

  async refreshInputDevices() {
    if (!isTauri()) return;
    try {
      const res = await invoke<{ devices?: AudioInputDevice[]; selected?: string | null }>(
        "desktop_audio_list_input_devices",
      );
      this.set({
        inputDevices: Array.isArray(res?.devices) ? res.devices : [],
        selectedInputDevice: res?.selected ?? this.snap.selectedInputDevice,
      });
    } catch {
      // ignore
    }
  }

  async setInputDevice(deviceId: string | null) {
    const clean = deviceId && deviceId !== "default" ? deviceId : null;
    this.savePrefs({ selectedInputDevice: clean });
    if (!isTauri()) return;
    await invoke("desktop_audio_set_input_device", { deviceId: clean }).catch(() => undefined);
    await this.refreshInputDevices();
  }

  async refreshLocalSpeechModels() {
    if (!isTauri()) return;
    try {
      const res = await invoke<{ models?: LocalSpeechModelInfo[] }>("desktop_speech_models_list");
      this.set({ localSpeechModels: Array.isArray(res?.models) ? res.models : [] });
    } catch {
      // ignore
    }
  }

  async installLocalSpeechModel(id: string): Promise<{ ok: boolean; error?: string }> {
    if (!isTauri()) return { ok: false, error: "仅桌面端支持" };
    this.set({ installingSpeechModelId: id });
    try {
      await invoke("desktop_speech_model_install", { id });
      await this.refreshLocalSpeechModels();
      return { ok: true };
    } catch (cause) {
      return { ok: false, error: cause instanceof Error ? cause.message : String(cause) };
    } finally {
      this.set({ installingSpeechModelId: null });
    }
  }

  async removeLocalSpeechModel(id: string): Promise<{ ok: boolean; error?: string }> {
    if (!isTauri()) return { ok: false, error: "仅桌面端支持" };
    try {
      await invoke("desktop_speech_model_remove", { id });
      await this.refreshLocalSpeechModels();
      return { ok: true };
    } catch (cause) {
      return { ok: false, error: cause instanceof Error ? cause.message : String(cause) };
    }
  }

  async refreshMcpStatus() {
    if (!isTauri()) return;
    try {
      const status = await invoke<DesktopMcpStatus>("desktop_mcp_status");
      this.set({ mcpStatus: status });
    } catch {
      // ignore
    }
  }

  async startMcpServer(port?: number): Promise<{ ok: boolean; error?: string }> {
    if (!isTauri()) return { ok: false, error: "仅桌面端支持" };
    try {
      const status = await invoke<DesktopMcpStatus>("desktop_mcp_start", {
        port: port ?? undefined,
      });
      this.set({ mcpStatus: status });
      return { ok: true };
    } catch (cause) {
      return { ok: false, error: cause instanceof Error ? cause.message : String(cause) };
    }
  }

  async stopMcpServer(): Promise<{ ok: boolean; error?: string }> {
    if (!isTauri()) return { ok: false, error: "仅桌面端支持" };
    try {
      const status = await invoke<DesktopMcpStatus>("desktop_mcp_stop");
      this.set({ mcpStatus: status });
      return { ok: true };
    } catch (cause) {
      return { ok: false, error: cause instanceof Error ? cause.message : String(cause) };
    }
  }

  async getDiagnosticReport(): Promise<{ ok: boolean; report?: string; error?: string }> {
    if (!isTauri()) return { ok: false, error: "仅桌面端支持" };
    try {
      const report = await invoke<string>("desktop_diagnostic_report");
      return { ok: true, report };
    } catch (cause) {
      return { ok: false, error: cause instanceof Error ? cause.message : String(cause) };
    }
  }

  // ---- memory, routines & history ----

  async refreshRunningApps() {
    if (!isTauri()) return;
    try {
      const apps = await invoke<RunningDesktopApp[]>("desktop_list_running_apps");
      const list = Array.isArray(apps) ? apps : [];
      const matched =
        (this.snap.targetAppPid ? list.find((a) => a.pid === this.snap.targetAppPid) : undefined) ??
        (this.snap.targetAppName
          ? list.find((a) => a.name.toLowerCase() === this.snap.targetAppName.toLowerCase())
          : undefined);
      this.set({
        runningApps: list,
        targetAppPid: matched ? matched.pid : null,
        targetAppName: matched ? matched.name : this.snap.targetAppName,
      });
    } catch {
      // ignore
    }
  }

  async refreshUserMemory() {
    if (!isTauri()) return;
    try {
      const mem = await invoke<UserMemoryDoc>("desktop_memory_get");
      if (mem && typeof mem.enabled === "boolean") {
        this.set({ userMemory: mem });
      }
    } catch {
      // ignore
    }
  }

  async setUserMemoryEnabled(enabled: boolean) {
    if (!isTauri()) return;
    try {
      const mem = await invoke<UserMemoryDoc>("desktop_memory_set_enabled", { enabled });
      this.set({ userMemory: mem });
    } catch {
      // ignore
    }
  }

  async clearUserMemory() {
    if (!isTauri()) return;
    try {
      const mem = await invoke<UserMemoryDoc>("desktop_memory_clear");
      this.set({ userMemory: mem });
    } catch {
      // ignore
    }
  }

  async refreshHistory() {
    if (!isTauri()) return;
    try {
      const res = await invoke<{ tasks?: TaskHistoryRecord[] }>("desktop_history_list");
      this.set({ historyTasks: Array.isArray(res?.tasks) ? res.tasks : [] });
    } catch {
      // ignore
    }
  }

  async clearHistory() {
    if (!isTauri()) return;
    await invoke("desktop_history_clear").catch(() => undefined);
    this.set({ historyTasks: [] });
  }

  async exportHistoryTsv(taskId: string): Promise<{ ok: boolean; tsv?: string; error?: string }> {
    if (!isTauri()) return { ok: false, error: "仅桌面端支持" };
    try {
      const tsv = await invoke<string>("desktop_history_export_tsv", { taskId });
      return { ok: true, tsv };
    } catch (cause) {
      return { ok: false, error: cause instanceof Error ? cause.message : String(cause) };
    }
  }

  async refreshMemory() {
    if (!isTauri()) return;
    const [notesRes, routinesRes, memRes, histRes] = await Promise.all([
      invoke<{ apps?: AppNoteEntry[] }>("desktop_app_notes_list").catch(() => ({ apps: [] })),
      invoke<{ routines?: SavedRoutine[] }>("desktop_routines_list").catch(() => ({ routines: [] })),
      invoke<UserMemoryDoc>("desktop_memory_get").catch(() => null),
      invoke<{ tasks?: TaskHistoryRecord[] }>("desktop_history_list").catch(() => ({ tasks: [] })),
    ]);
    this.set({
      appNotes: notesRes?.apps ?? [],
      routines: routinesRes?.routines ?? [],
      userMemory: memRes ?? this.snap.userMemory,
      historyTasks: histRes?.tasks ?? [],
    });
  }

  async addAppNote(appName: string, line: string): Promise<{ ok: boolean; error?: string }> {
    if (!isTauri()) return { ok: false, error: "仅桌面端支持" };
    try {
      await invoke("desktop_app_notes_add", { appName, line });
      await this.refreshMemory();
      return { ok: true };
    } catch (cause) {
      return { ok: false, error: cause instanceof Error ? cause.message : String(cause) };
    }
  }

  async removeAppNote(appName: string, line?: string) {
    if (!isTauri()) return;
    await invoke("desktop_app_notes_remove", { appName, line: line ?? null }).catch(() => undefined);
    await this.refreshMemory();
  }

  async deleteRoutine(id: string) {
    if (!isTauri()) return;
    await invoke("desktop_routines_delete", { id }).catch(() => undefined);
    await this.refreshMemory();
  }

  /** Replay a saved routine directly via `desktop_routines_replay` (1:1 Freefall parity — NOT `runText`). */
  async replayRoutine(id: string, modeOverride?: DesktopMode) {
    if (!isTauri()) return;
    const mode = modeOverride ?? this.effectiveMode();
    if (mode !== "dry-run") {
      const ok = await this.ensureConsent(() => this.replayRoutine(id, modeOverride));
      if (!ok) return;
    }
    this.set({ error: null, active: true, running: true });
    try {
      await this.syncOverlayPrefs();
      const res = await invoke<{ summary?: string }>("desktop_routines_replay", {
        id,
        mode,
        confirmRisky: this.snap.confirmRisky,
      });
      this.set({
        running: false,
        lastReply: res?.summary ?? this.snap.lastReply,
      });
      void this.refreshHistory();
      void this.refreshMemory();
    } catch (cause) {
      this.set({
        running: false,
        error: cause instanceof Error ? cause.message : String(cause),
      });
    }
  }

  // ---- preference setters ----

  setCommandBoxOpen(open: boolean) {
    this.set({ commandBoxOpen: open });
  }

  setOnboardingStep(step: number) {
    this.savePrefs({ onboardingStep: Math.max(0, Math.min(4, Math.round(step))) });
  }

  setOnboardingCompleted(completed: boolean) {
    this.savePrefs({
      onboardingCompleted: completed,
      onboardingStep: completed ? 4 : 0,
    });
  }

  setExcludeBundleIds(bundleIds: string[]) {
    const clean = Array.from(
      new Set(bundleIds.map((b) => b.trim().toLowerCase()).filter(Boolean)),
    );
    this.savePrefs({ excludeBundleIds: clean });
    if (isTauri()) {
      void invoke("desktop_agent_set_exclude_apps", { bundleIds: clean }).catch(() => undefined);
    }
  }

  setCaptureScope(captureScope: CaptureScope) {
    this.savePrefs({ captureScope });
    if (captureScope === "app") {
      void this.refreshRunningApps();
    }
  }

  setTargetApp(pid: number | null, name: string) {
    this.savePrefs({ targetAppPid: pid, targetAppName: name });
  }

  setDeciderMode(deciderMode: DeciderMode) {
    this.savePrefs({ deciderMode });
  }

  setHeadphoneBargeIn(headphoneBargeIn: boolean) {
    this.savePrefs({ headphoneBargeIn });
    if (this.snap.active && this.snap.voiceEngine === "realtime-live" && this.snap.liveConnected) {
      void this.startRealtimeLive();
    } else if (this.snap.active && this.snap.voiceEngine === "live-vad" && this.snap.micOpen) {
      void this.startNativeLiveVad();
    }
  }

  setMode(mode: DesktopMode) {
    const resolved = !this.snap.driveAllowed && mode === "drive" ? "background" : mode;
    this.savePrefs({ mode: resolved });
    if (this.snap.active) {
      void invoke("desktop_agent_overlay_update", { mode: resolved }).catch(() => undefined);
    }
  }

  async setVoiceEngine(voiceEngine: VoiceEngineMode) {
    this.savePrefs({ voiceEngine, liveMode: voiceEngine !== "ptt" });
    if (!this.snap.active) return;
    await this.stopAllAudio();
    if (voiceEngine === "realtime-live") {
      await this.startRealtimeLive();
    } else if (voiceEngine === "live-vad") {
      await this.startNativeLiveVad();
    } else {
      void invoke("desktop_agent_overlay_update", {
        micOpen: false,
        liveMode: false,
        state: "idle",
        label: `按住 ${this.snap.talkShortcut} 说话`,
      }).catch(() => undefined);
    }
  }

  async setLiveProvider(liveProvider: string) {
    const prevKey = liveVoiceEngineKey(this.snap.liveProvider);
    const nextKey = liveVoiceEngineKey(liveProvider);
    const liveVoice = prevKey === nextKey ? this.snap.liveVoice : "";
    this.savePrefs({ liveProvider, liveVoice, voiceEngine: "realtime-live", liveMode: true });
    await this.refreshVoiceCatalogs(liveProvider, this.snap.ttsMode);
    if (this.snap.active) {
      await this.stopAllAudio();
      await this.startRealtimeLive();
    }
  }

  setLiveVoice(liveVoice: string) {
    this.savePrefs({ liveVoice });
    if (this.snap.active && this.snap.voiceEngine === "realtime-live" && this.snap.liveConnected) {
      void this.startRealtimeLive();
    }
  }

  setLiveSpeak(liveSpeak: boolean) {
    this.savePrefs({ liveSpeak });
    if (this.snap.active && this.snap.voiceEngine === "realtime-live" && this.snap.liveConnected) {
      void this.startRealtimeLive();
    }
  }

  setMinimizeOnStart(minimizeOnStart: boolean) {
    this.savePrefs({ minimizeOnStart });
  }

  setShowBuddy(showBuddy: boolean) {
    this.savePrefs({ showBuddy }, true);
  }

  setFollowPointer(followPointer: boolean) {
    this.savePrefs({ followPointer }, true);
  }

  setCursorSpeed(cursorSpeed: CursorSpeedPreset) {
    this.savePrefs({ cursorSpeed }, true);
  }

  setActionSpeed(actionSpeed: ActionSpeedPreset) {
    this.savePrefs({ actionSpeed });
  }

  setDrawingEnabled(drawingEnabled: boolean) {
    this.savePrefs({ drawingEnabled }, true);
  }

  setLetModelSeeOverlay(letModelSeeOverlay: boolean) {
    this.savePrefs({ letModelSeeOverlay }, true);
  }

  setLetModelSeeDrawings(letModelSeeDrawings: boolean) {
    this.savePrefs({ letModelSeeDrawings }, true);
  }

  setTakeoverTolerance(takeoverTolerance: TakeoverPreset) {
    this.savePrefs({ takeoverTolerance }, true);
  }

  setDriveAllowed(driveAllowed: boolean) {
    const nextMode = !driveAllowed && this.snap.mode === "drive" ? "background" : this.snap.mode;
    this.savePrefs({ driveAllowed, mode: nextMode });
    if (this.snap.active) {
      void invoke("desktop_agent_overlay_update", { mode: nextMode }).catch(() => undefined);
    }
  }

  setConfirmRisky(confirmRisky: boolean) {
    this.savePrefs({ confirmRisky });
  }

  setConfirmTimeoutSecs(confirmTimeoutSecs: number) {
    this.savePrefs({
      confirmTimeoutSecs: Math.min(30, Math.max(3, Math.round(confirmTimeoutSecs))),
    });
  }

  setTtsMode(ttsMode: TtsMode) {
    const ttsVoice = ttsMode === this.snap.ttsMode ? this.snap.ttsVoice : "";
    this.savePrefs({ ttsMode, ttsVoice });
    void this.refreshVoiceCatalogs(this.snap.liveProvider, ttsMode);
  }

  setTtsVoice(ttsVoice: string) {
    this.savePrefs({ ttsVoice });
  }

  setTtsRate(ttsRate: number) {
    this.savePrefs({ ttsRate: Math.round(Math.min(1.6, Math.max(0.6, ttsRate)) * 20) / 20 });
  }

  setVisionModel(provider: string, model: string) {
    this.savePrefs({ provider, model });
  }

  setSttMode(sttMode: string) {
    this.savePrefs({ sttMode });
  }

  setSttLanguage(sttLanguage: SttLanguage) {
    this.savePrefs({ sttLanguage });
    if (isTauri()) {
      void invoke("save_speech_config", { patch: { language: sttLanguage } }).catch(() => undefined);
    }
  }

  setEarlyTranscribe(earlyTranscribe: boolean) {
    this.savePrefs({ earlyTranscribe });
  }

  setUseAxElements(useAxElements: boolean) {
    this.savePrefs({ useAxElements });
  }

  setStreamPlanner(streamPlanner: boolean) {
    this.savePrefs({ streamPlanner });
  }

  setFastThinkingOff(fastThinkingOff: boolean) {
    this.savePrefs({ fastThinkingOff });
  }

  async setTalkShortcut(shortcut: string): Promise<ShortcutValidationResult> {
    const check = validateGlobalShortcut(shortcut);
    if (!check.ok) return check;
    const clean = shortcut.trim();
    if (!isTauri()) {
      this.savePrefs({ talkShortcut: clean });
      return check;
    }
    const previous = this.registeredTalkShortcut;
    if (previous && previous !== clean) {
      await unregister(previous).catch(() => undefined);
      this.registeredTalkShortcut = null;
    }
    try {
      await register(clean, (event) => {
        if (event.state === "Pressed") void this.handleTalkHotkey(true);
        else if (event.state === "Released") void this.handleTalkHotkey(false);
      });
      this.registeredTalkShortcut = clean;
      this.savePrefs({ talkShortcut: clean });
      return check;
    } catch (cause) {
      if (previous) {
        await register(previous, (event) => {
          if (event.state === "Pressed") void this.handleTalkHotkey(true);
          else if (event.state === "Released") void this.handleTalkHotkey(false);
        }).catch(() => undefined);
        this.registeredTalkShortcut = previous;
      }
      return {
        ok: false,
        error: cause instanceof Error ? cause.message : "系统拒绝注册该快捷键，请换一个组合",
      };
    }
  }

  async setCommandBoxShortcut(shortcut: string): Promise<ShortcutValidationResult> {
    const check = validateGlobalShortcut(shortcut);
    if (!check.ok) return check;
    const clean = shortcut.trim();
    if (!isTauri()) {
      this.savePrefs({ commandBoxShortcut: clean });
      return check;
    }
    const previous = this.registeredCommandBoxShortcut;
    if (previous && previous !== clean) {
      await unregister(previous).catch(() => undefined);
      this.registeredCommandBoxShortcut = null;
    }
    try {
      await register(clean, (event) => {
        if (event.state === "Pressed") {
          void invoke("desktop_command_box_toggle").catch(() => {
            this.set({ commandBoxOpen: !this.snap.commandBoxOpen });
          });
        }
      });
      this.registeredCommandBoxShortcut = clean;
      this.savePrefs({ commandBoxShortcut: clean });
      return check;
    } catch (cause) {
      if (previous) {
        await register(previous, (event) => {
          if (event.state === "Pressed") {
            void invoke("desktop_command_box_toggle").catch(() => {
              this.set({ commandBoxOpen: !this.snap.commandBoxOpen });
            });
          }
        }).catch(() => undefined);
        this.registeredCommandBoxShortcut = previous;
      }
      return {
        ok: false,
        error: cause instanceof Error ? cause.message : "系统拒绝注册浮窗指令快捷键，请换一个组合",
      };
    }
  }

  async setStopShortcut(shortcut: string): Promise<ShortcutValidationResult> {
    const clean = shortcut.trim();
    if (!clean) {
      if (this.registeredStopShortcut && isTauri()) {
        await unregister(this.registeredStopShortcut).catch(() => undefined);
        this.registeredStopShortcut = null;
      }
      this.savePrefs({ stopShortcut: "" });
      return { ok: true };
    }
    const check = validateGlobalShortcut(clean);
    if (!check.ok) return check;
    if (!isTauri()) {
      this.savePrefs({ stopShortcut: clean });
      return check;
    }
    const previous = this.registeredStopShortcut;
    if (previous && previous !== clean) {
      await unregister(previous).catch(() => undefined);
      this.registeredStopShortcut = null;
    }
    try {
      await register(clean, (event) => {
        if (event.state === "Pressed") void this.stopTask();
      });
      this.registeredStopShortcut = clean;
      this.savePrefs({ stopShortcut: clean });
      return check;
    } catch (cause) {
      if (previous) {
        await register(previous, (event) => {
          if (event.state === "Pressed") void this.stopTask();
        }).catch(() => undefined);
        this.registeredStopShortcut = previous;
      }
      return {
        ok: false,
        error: cause instanceof Error ? cause.message : "系统拒绝注册急停快捷键，请换一个组合",
      };
    }
  }

  resetDefaults() {
    this.savePrefs(
      {
        ...DEFAULT_PREFS,
        onboardingCompleted: this.snap.onboardingCompleted,
        onboardingStep: this.snap.onboardingStep,
      },
      true,
    );
    void this.setTalkShortcut(DEFAULT_PREFS.talkShortcut);
    void this.setCommandBoxShortcut(DEFAULT_PREFS.commandBoxShortcut);
    void this.setStopShortcut("");
  }

  /** Apply the optimal Freefall-parity fast combo based on currently authenticated local providers. */
  applyRecommendedFastPreset() {
    const caps = this.snap.capabilities;
    const provider = caps?.defaultProvider || DEFAULT_PREFS.provider;
    const model = caps?.defaultModel || DEFAULT_PREFS.model;
    const liveProvider =
      caps?.defaultLive ||
      caps?.liveOptions.find((l) => l.ready)?.id ||
      DEFAULT_PREFS.liveProvider;
    const sttMode = caps?.defaultStt || DEFAULT_PREFS.sttMode;
    const hasElevenLabs = caps?.liveOptions.some((l) => l.id.startsWith("elevenlabs") && l.ready);
    const ttsMode: TtsMode = hasElevenLabs ? "elevenlabs" : "system";
    this.savePrefs(
      {
        voiceEngine: "realtime-live",
        liveProvider,
        liveVoice: "",
        liveSpeak: true,
        provider,
        model,
        sttMode,
        ttsMode,
        ttsVoice: "",
        actionSpeed: "fast",
        cursorSpeed: "fast",
        useAxElements: true,
        streamPlanner: true,
        fastThinkingOff: true,
      },
      true,
    );
    void this.refreshVoiceCatalogs(liveProvider, ttsMode).then(() => {
      if (this.snap.active) {
        void this.startRealtimeLive();
      }
    });
  }

  clearSteps() {
    this.set({ steps: [] });
  }

  // ------------------------------------------------------------------ session start / exit / demo

  async start(opts?: { minimizeMain?: boolean; openMic?: boolean }) {
    if (!isTauri()) return;
    const ok = await this.ensureConsent(() => this.start(opts));
    if (!ok) return;

    this.set({ error: null });
    const minimizeMain = opts?.minimizeMain ?? this.snap.minimizeOnStart;
    const mode = this.effectiveMode();
    try {
      await this.ensureVoiceCallReleased();
      await this.syncOverlayPrefs();
      void invoke("companion_escape_watch", { enabled: true }).catch(() => undefined);
      await invoke("desktop_agent_start", {
        minimizeMain,
        mode,
        liveMode: this.snap.voiceEngine !== "ptt",
        deciderMode: this.snap.deciderMode,
        captureScope: this.snap.captureScope,
        targetAppPid: this.snap.targetAppPid ?? undefined,
        targetAppName: this.snap.targetAppName || undefined,
      });
      this.set({ active: true });
      this.syncDisclosureBanner();
      if (this.snap.voiceEngine === "realtime-live") {
        await this.startRealtimeLive();
      } else if (this.snap.voiceEngine === "live-vad") {
        await this.startNativeLiveVad();
      } else if (opts?.openMic) {
        await this.startNativePtt();
      }
    } catch (cause) {
      this.set({
        active: false,
        error: cause instanceof Error ? cause.message : String(cause),
      });
      this.syncDisclosureBanner();
    }
  }

  async exit(restoreMain = true) {
    await this.stopAllAudio();
    this.set({
      active: false,
      running: false,
      micOpen: false,
      liveConnected: false,
      liveActiveProvider: null,
      liveFullDuplex: false,
      livePartial: "",
    });
    this.syncDisclosureBanner();
    if (!isTauri()) return;
    await invoke("desktop_agent_exit", { restoreMain }).catch(() => undefined);
  }

  async demo() {
    if (!isTauri()) return;
    this.set({ error: null, active: true });
    await this.syncOverlayPrefs();
    await invoke("desktop_agent_demo", { minimizeMain: false }).catch((cause) => {
      this.set({ error: cause instanceof Error ? cause.message : String(cause) });
    });
  }

  /**
   * Freefall Onboarding Step 1 "First Look": runs offline `fake:demo` Dry-run with ZERO API keys
   * and ZERO external screen transmission.
   */
  async runOfflineFirstLook() {
    if (!isTauri()) return;
    this.set({
      lastTranscript: "离线初体验（fake:demo 演练模式）",
      livePartial: "",
      error: null,
      active: true,
    });
    try {
      await this.syncOverlayPrefs();
      await invoke("desktop_agent_run", {
        request: {
          text: "离线初体验：展示一次演练路径与答案卡片",
          provider: "fake",
          model: "demo",
          mode: "dry-run",
          speakReplies: false,
          confirmRisky: true,
          confirmTimeoutSecs: this.snap.confirmTimeoutSecs,
          actionSpeed: "normal",
          useAxElements: false,
          streamPlanner: false,
          fastThinkingOff: true,
          deciderMode: "local",
          captureScope: "screen",
        },
      });
      void this.refreshHistory();
    } catch (cause) {
      this.set({
        running: false,
        error: cause instanceof Error ? cause.message : String(cause),
      });
    }
  }

  async stopTask() {
    this.set({ running: false });
    if (!isTauri()) return;
    await invoke("desktop_agent_stop").catch(() => undefined);
  }

  async runText(text: string, opts?: { modeOverride?: DesktopMode; skipConsent?: boolean }) {
    const trimmed = text.trim();
    if (!trimmed || !isTauri()) return;
    const mode = opts?.modeOverride ?? this.effectiveMode();
    if (!opts?.skipConsent && this.snap.provider !== "fake") {
      const ok = await this.ensureConsent(() => this.runText(trimmed, opts));
      if (!ok) return;
    }
    this.set({ lastTranscript: trimmed, livePartial: "", error: null, active: true });
    this.syncDisclosureBanner();
    try {
      await this.syncOverlayPrefs();
      await invoke("desktop_agent_run", {
        request: {
          text: trimmed,
          provider: this.snap.provider,
          model: this.snap.model,
          mode,
          speakReplies: this.snap.ttsMode !== "off",
          ttsMode: this.snap.ttsMode,
          ttsVoice: this.snap.ttsVoice || undefined,
          ttsRate: this.snap.ttsRate,
          confirmRisky: this.snap.confirmRisky,
          confirmTimeoutSecs: this.snap.confirmTimeoutSecs,
          actionSpeed: this.snap.actionSpeed,
          useAxElements: this.snap.useAxElements,
          streamPlanner: this.snap.streamPlanner,
          fastThinkingOff: this.snap.fastThinkingOff,
          deciderMode: this.snap.deciderMode,
          captureScope: this.snap.captureScope,
          targetAppPid: this.snap.targetAppPid ?? undefined,
          targetAppName: this.snap.targetAppName || undefined,
        },
      });
      void this.refreshMemory();
    } catch (cause) {
      this.set({
        running: false,
        error: cause instanceof Error ? cause.message : String(cause),
      });
    }
  }

  async testStt(): Promise<{ ok: boolean; latencyMs?: number; transport?: string; error?: string }> {
    if (!isTauri()) return { ok: false, error: "仅桌面端支持" };
    try {
      return await invoke<{ ok: boolean; latencyMs: number; transport: string }>("speech_test", {
        sttMode: this.snap.sttMode,
      });
    } catch (cause) {
      return { ok: false, error: cause instanceof Error ? cause.message : String(cause) };
    }
  }

  async testSpeak(): Promise<{ ok: boolean; error?: string }> {
    if (!isTauri()) return { ok: false, error: "仅桌面端支持" };
    const mode = this.snap.ttsMode === "off" ? "system" : this.snap.ttsMode;
    const sampleText =
      mode === "rime"
        ? "Hey! I'm Orbit, sitting right beside you. Just tell me what you'd like to do."
        : "嗨，我是 Orbit，已经在旁边看着屏幕了，想做什么直接说就行。";
    try {
      const res = await invoke<{ mode?: string; audioBase64?: string; mime?: string }>(
        "speech_speak",
        {
          text: sampleText,
          modeOverride: mode,
          voiceOverride: this.snap.ttsVoice || undefined,
          rate: this.snap.ttsRate,
        },
      );
      if (res?.mode === "audio" && res.audioBase64) {
        const audio = new Audio(`data:${res.mime || "audio/mpeg"};base64,${res.audioBase64}`);
        audio.playbackRate = this.snap.ttsRate;
        await audio.play().catch(() => undefined);
      }
      return { ok: true };
    } catch (cause) {
      return { ok: false, error: cause instanceof Error ? cause.message : String(cause) };
    }
  }

  // ------------------------------------------------------------------ Native CoreAudio + Multimodal Live

  private async startRealtimeLive() {
    if (!isTauri()) return;
    const ok = await this.ensureConsent(() => this.startRealtimeLive());
    if (!ok) return;
    await this.ensureVoiceCallReleased();
    const spec =
      this.snap.liveProvider ||
      this.snap.capabilities?.defaultLive ||
      this.snap.capabilities?.liveOptions.find((l) => l.ready)?.id ||
      "";
    if (!spec) {
      this.set({
        error: "未检测到已配置 API Key 的实时 Live 引擎（请先在 Orbit 设置中配置 Google / OpenAI / Qwen Key）",
      });
      return;
    }
    this.set({ error: null });
    try {
      const res = await invoke<{ ok?: boolean; provider?: string; fullDuplex?: boolean }>(
        "desktop_live_start",
        {
          request: {
            providerSpec: spec,
            speak: this.snap.liveSpeak,
            voice: this.snap.liveVoice || undefined,
            mode: this.effectiveMode(),
            confirmRisky: this.snap.confirmRisky,
            plannerProvider: this.snap.provider,
            plannerModel: this.snap.model,
            headphoneBargeIn: this.snap.headphoneBargeIn,
            deciderMode: this.snap.deciderMode,
            captureScope: this.snap.captureScope,
            targetAppPid: this.snap.targetAppPid ?? undefined,
            targetAppName: this.snap.targetAppName || undefined,
          },
        },
      );
      this.set({
        active: true,
        micOpen: true,
        liveConnected: true,
        liveActiveProvider: res?.provider ?? spec,
        liveFullDuplex: Boolean(res?.fullDuplex),
      });
      this.syncDisclosureBanner();
    } catch (cause) {
      const msg = cause instanceof Error ? cause.message : String(cause);
      this.set({
        micOpen: false,
        liveConnected: false,
        liveActiveProvider: null,
        liveFullDuplex: false,
        error: `实时 Live 连接失败：${msg}`,
      });
    }
  }

  private async startNativeLiveVad() {
    if (!isTauri()) return;
    const ok = await this.ensureConsent(() => this.startNativeLiveVad());
    if (!ok) return;
    await this.ensureVoiceCallReleased();
    this.set({ error: null });
    try {
      await invoke("desktop_native_voice_start", {
        config: this.nativeVoiceConfig("live-vad"),
      });
      this.set({ micOpen: true, liveConnected: false });
      this.syncDisclosureBanner();
    } catch (cause) {
      const msg = cause instanceof Error ? cause.message : String(cause);
      this.set({ micOpen: false, error: `无法打开原生麦克风：${msg}` });
    }
  }

  private async startNativePtt() {
    if (!isTauri()) return;
    const ok = await this.ensureConsent(() => this.startNativePtt());
    if (!ok) return;
    await this.ensureVoiceCallReleased();
    this.set({ error: null });
    try {
      await invoke("desktop_native_voice_start", {
        config: this.nativeVoiceConfig("ptt"),
      });
      this.set({ micOpen: true, liveConnected: false });
    } catch (cause) {
      const msg = cause instanceof Error ? cause.message : String(cause);
      this.set({ micOpen: false, error: `无法打开原生麦克风：${msg}` });
    }
  }

  private async finishNativePtt() {
    if (!isTauri()) return;
    this.set({ micOpen: false });
    try {
      await invoke("desktop_native_ptt_finish");
    } catch (cause) {
      this.set({ error: cause instanceof Error ? cause.message : String(cause) });
    }
  }

  private async stopAllAudio() {
    this.pttHeld = false;
    this.pttEpoch += 1;
    if (!isTauri()) return;
    await Promise.all([
      invoke("desktop_live_stop").catch(() => undefined),
      invoke("desktop_native_voice_stop").catch(() => undefined),
    ]);
    this.set({
      micOpen: false,
      liveConnected: false,
      liveActiveProvider: null,
      liveFullDuplex: false,
      livePartial: "",
    });
  }

  async toggleMic() {
    if (!isTauri()) return;
    if (this.snap.voiceEngine === "realtime-live") {
      if (this.snap.liveConnected || this.snap.micOpen) {
        await this.stopAllAudio();
      } else {
        await this.startRealtimeLive();
      }
      return;
    }
    if (this.snap.voiceEngine === "live-vad") {
      if (this.snap.micOpen) {
        await this.stopAllAudio();
      } else {
        await this.startNativeLiveVad();
      }
      return;
    }
    if (this.snap.micOpen) {
      await this.finishNativePtt();
    } else {
      await this.startNativePtt();
    }
  }

  private async handleTalkHotkey(pressed: boolean) {
    if (!isTauri()) return;
    if (pressed) {
      void invoke("speech_stop_speak").catch(() => undefined);

      if (this.snap.active && this.snap.voiceEngine !== "ptt" && this.snap.micOpen) {
        if (this.snap.running) await this.stopTask();
        return;
      }

      const epoch = ++this.pttEpoch;
      this.pttHeld = true;
      await this.ensureVoiceCallReleased();
      if (epoch !== this.pttEpoch || !this.pttHeld) return;

      if (!this.snap.active) {
        await this.start({ minimizeMain: false });
        if (epoch !== this.pttEpoch || !this.pttHeld || !this.snap.active) return;
      }

      if (this.snap.voiceEngine === "ptt") {
        await this.startNativePtt();
      } else if (this.snap.voiceEngine === "realtime-live") {
        await this.startRealtimeLive();
      } else {
        await this.startNativeLiveVad();
      }
    } else if (this.pttHeld) {
      this.pttHeld = false;
      this.pttEpoch += 1;
      if (this.snap.voiceEngine === "ptt") {
        await this.finishNativePtt();
      }
    }
  }
}

export const desktopCompanion = new DesktopCompanionController();

export function installDesktopCompanion(): () => void {
  if (!isDesktopCompanionPlatform()) return () => undefined;
  return desktopCompanion.install();
}
