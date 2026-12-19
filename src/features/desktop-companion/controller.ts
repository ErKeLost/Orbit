/**
 * Standalone Desktop Companion Controller (Freefall v0.3.0+ Parity).
 *
 * Completely independent from Orbit's project Pi sessions and the Voice page:
 * - Zero WKWebView audio capture (no `getUserMedia`, no `AudioContext.resume()`,
 *   no App Nap throttling, no 22Hz IPC mic-level storm!).
 * - All microphone capture, 24kHz CoreAudio playback, EnergyVAD + 320ms pre-roll
 *   + 250ms speculative Early-STT, and persistent multimodal Live WebSocket
 *   (Gemini Live / Gemini Full-Duplex / OpenAI Realtime / Qwen Omni Realtime)
 *   run natively in Rust (`desktop_audio`, `desktop_capture`, `desktop_live`).
 * - Enforces explicit mutual exclusion with Orbit's Pi `voiceCall`.
 * - Single authoritative owner of `CycleMode`, `TalkShortcut`, and StrictMode-safe
 *   event listener lifetimes.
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
export type DeciderMode = "auto" | "jev" | "gemini-decision" | "local";
export type CursorSpeedPreset = "slow" | "normal" | "fast";
export type ActionSpeedPreset = "careful" | "normal" | "fast";
export type TakeoverPreset = "off" | "standard" | "sensitive";
export type TtsMode = "system" | "volcengine" | "elevenlabs" | "rime" | "off";
export type SttLanguage = "auto" | "zh" | "en";

interface VoiceOption {
  id: string;
  label: string;
  description?: string;
}

interface DeciderBackendOption {
  id: string;
  label: string;
  model: string;
  ready: boolean;
  detail: string;
}

interface DeciderCapabilities {
  activeMode: string;
  jevReady: boolean;
  jevModel: string;
  geminiReady: boolean;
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
  request: string;
  target: string;
  steps: Array<{ action: string; role?: string; label?: string; word?: number }>;
  createdAt: number;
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
  provider: string;
  model: string;
  useAxElements: boolean;
  streamPlanner: boolean;
  fastThinkingOff: boolean;
  captureScope: CaptureScope;
  targetAppPid: number | null;
  targetAppName: string;
  deciderMode: DeciderMode;
  headphoneBargeIn: boolean;
}

interface DesktopCompanionSnapshot extends PersistedPrefs {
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
  capabilities: DesktopAgentCapabilities | null;
  permissions: CompanionPermissions | null;
  lastTranscript: string;
  lastReply: string;
  error: string | null;
  steps: DesktopStepRecord[];
}

const PREFS_KEY = "pi-gui.desktopCompanionPrefs";
const DEFAULT_TALK_SHORTCUT = "Ctrl+Shift+Space";
const KILL_SHORTCUT = "Ctrl+Shift+Escape";
const OVERLAY_ACTION_EVENT = "orbit:desktop-overlay-action";
const AGENT_EVENT = "orbit:desktop-agent-event";
const LIVE_EVENT = "orbit:desktop-live-event";
const COMPANION_KILL_EVENT = "orbit:companion-kill";
const COMPANION_TAKEOVER_EVENT = "orbit:companion-takeover";

const DEFAULT_PREFS: PersistedPrefs = {
  prefsVersion: 6,
  mode: "drive",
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
  takeoverTolerance: "standard",
  driveAllowed: true,
  confirmRisky: true,
  confirmTimeoutSecs: 10,
  ttsMode: "system",
  ttsVoice: "",
  ttsRate: 1.05,
  sttMode: "elevenlabs-scribe",
  sttLanguage: "auto",
  earlyTranscribe: true,
  talkShortcut: DEFAULT_TALK_SHORTCUT,
  provider: "github-copilot",
  model: "claude-haiku-5.5",
  useAxElements: true,
  streamPlanner: true,
  fastThinkingOff: true,
  captureScope: "screen",
  targetAppPid: null,
  targetAppName: "",
  deciderMode: "auto",
  headphoneBargeIn: false,
};

function liveVoiceEngineKey(spec: string): string {
  const low = spec.toLowerCase();
  if (low.startsWith("gemini")) return "gemini";
  if (low.startsWith("rime")) return "rime-prism";
  if (low.startsWith("elevenlabs")) return "elevenlabs";
  if (low.startsWith("openai")) return "openai";
  return "";
}

function isDesktopCompanionPlatform(): boolean {
  return (
    isTauri() &&
    typeof navigator !== "undefined" &&
    /mac|win/i.test(navigator.platform || navigator.userAgent)
  );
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
    // Never route Desktop Companion through `dcloud`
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
      // Upgrade stale/experimental legacy Live defaults so Google Duplex / ElevenLabs Live is auto-selected
      rawLiveProvider = "";
    }

    const legacyLive = savedVer < 2 ? false : pickBool(parsed.liveMode, DEFAULT_PREFS.liveMode);
    const voiceEngine = pickEnum<VoiceEngineMode>(
      parsed.voiceEngine,
      ["ptt", "live-vad", "realtime-live"] as const,
      legacyLive ? "live-vad" : DEFAULT_PREFS.voiceEngine,
    );

    return {
      prefsVersion: 6,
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
      takeoverTolerance: pickEnum(
        parsed.takeoverTolerance,
        ["off", "standard", "sensitive"] as const,
        DEFAULT_PREFS.takeoverTolerance,
      ),
      driveAllowed: pickBool(parsed.driveAllowed, DEFAULT_PREFS.driveAllowed),
      confirmRisky: pickBool(parsed.confirmRisky, DEFAULT_PREFS.confirmRisky),
      confirmTimeoutSecs: pickNum(parsed.confirmTimeoutSecs, 3, 30, DEFAULT_PREFS.confirmTimeoutSecs),
      ttsMode: pickEnum(
        parsed.ttsMode,
        ["system", "volcengine", "elevenlabs", "rime", "off"] as const,
        DEFAULT_PREFS.ttsMode,
      ),
      ttsVoice: pickStr(parsed.ttsVoice, DEFAULT_PREFS.ttsVoice),
      ttsRate: pickNum(parsed.ttsRate, 0.6, 1.6, DEFAULT_PREFS.ttsRate),
      sttMode: pickStr(parsed.sttMode, DEFAULT_PREFS.sttMode),
      sttLanguage: pickEnum(parsed.sttLanguage, ["auto", "zh", "en"] as const, DEFAULT_PREFS.sttLanguage),
      earlyTranscribe: pickBool(parsed.earlyTranscribe, DEFAULT_PREFS.earlyTranscribe),
      talkShortcut: pickStr(parsed.talkShortcut, DEFAULT_PREFS.talkShortcut) || DEFAULT_TALK_SHORTCUT,
      provider: rawProvider,
      model: rawModel,
      useAxElements: pickBool(parsed.useAxElements, DEFAULT_PREFS.useAxElements),
      streamPlanner: pickBool(parsed.streamPlanner, DEFAULT_PREFS.streamPlanner),
      fastThinkingOff: pickBool(parsed.fastThinkingOff, DEFAULT_PREFS.fastThinkingOff),
      captureScope: pickEnum(parsed.captureScope, ["screen", "app"] as const, DEFAULT_PREFS.captureScope),
      targetAppPid: null,
      targetAppName: pickStr(parsed.targetAppName, DEFAULT_PREFS.targetAppName),
      deciderMode: pickEnum(
        parsed.deciderMode,
        ["auto", "jev", "gemini-decision", "local"] as const,
        DEFAULT_PREFS.deciderMode,
      ),
      headphoneBargeIn: pickBool(parsed.headphoneBargeIn, DEFAULT_PREFS.headphoneBargeIn),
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
      prefsVersion: 6,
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
      provider: this.snap.provider,
      model: this.snap.model,
      useAxElements: this.snap.useAxElements,
      streamPlanner: this.snap.streamPlanner,
      fastThinkingOff: this.snap.fastThinkingOff,
      captureScope: this.snap.captureScope,
      targetAppPid: null,
      targetAppName: this.snap.targetAppName,
      deciderMode: this.snap.deciderMode,
      headphoneBargeIn: this.snap.headphoneBargeIn,
    };
    const serialized = JSON.stringify(persisted);
    writeLocalState(PREFS_KEY, serialized);
    persistState(PREFS_KEY, serialized);
    if (syncOverlay) {
      void this.syncOverlayPrefs();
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
        takeoverTolerancePx: takeoverTolerancePx(this.snap.takeoverTolerance),
      },
    }).catch(() => undefined);
  }

  private effectiveMode(): DesktopMode {
    if (!this.snap.driveAllowed && (this.snap.mode === "drive" || this.snap.mode === "background")) {
      return "guide";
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
    this.set({ steps: [next, ...this.snap.steps].slice(0, 50) });
  }

  // ------------------------------------------------------------------ lifecycle

  install(): () => void {
    if (!isTauri() || this.installed) return () => undefined;
    this.installed = true;
    const myEpoch = ++this.installEpoch;
    let disposed = false;

    const addListen = <T,>(
      eventName: string,
      handler: (payload: T) => void,
    ) => {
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
    void this.syncOverlayPrefs();

    // 1. Native NSPanel overlay actions (Stop / Mic / Mode / Return / Takeover)
    addListen<string>(OVERLAY_ACTION_EVENT, (raw) => {
      const action = String(raw ?? "");
      if (action === "toggle-mic") {
        void this.toggleMic();
      } else if (action === "cycle-mode") {
        // Single authoritative owner of CycleMode (respects driveAllowed & persists prefs)
        const order: DesktopMode[] = this.snap.driveAllowed
          ? ["drive", "background", "guide", "dry-run"]
          : ["guide", "dry-run"];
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
      } else if (action === "stop" || action === "takeover-pause") {
        this.set({ running: false });
      }
    });

    // 2. Rust desktop-agent execution progress events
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
      } else if (p.kind === "error") {
        this.set({ running: false, error: p.text });
      } else if (p.kind === "stopped") {
        this.set({ running: false });
      }
    });

    // 3. Native Multimodal Live & CoreAudio voice events
    addListen<LiveStatusEventPayload>(LIVE_EVENT, (p) => {
      if (!p) return;
      if (p.kind === "state") {
        const provider = p.provider ?? this.snap.liveActiveProvider;
        const opt = this.snap.capabilities?.liveOptions.find((o) => o.id === provider);
        this.set({
          liveConnected: p.active,
          micOpen: p.active,
          liveActiveProvider: p.active ? provider ?? null : null,
          liveFullDuplex: p.active ? Boolean(opt?.fullDuplex) : false,
        });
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

    // 4. Hardware Esc×2 killswitch & human takeover events from killswitch::UserInputTap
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
    const talkKey = this.snap.talkShortcut;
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
      // Another app or instance already owns this key; overlay buttons still work
    }
    if (!this.installed || epoch !== this.installEpoch) return;
    try {
      await register(KILL_SHORTCUT, (event) => {
        if (event.state === "Pressed") void this.stopTask();
      });
      if (!this.installed || epoch !== this.installEpoch) {
        void unregister(KILL_SHORTCUT).catch(() => undefined);
        return;
      }
      this.cleanups.push(() => {
        void unregister(KILL_SHORTCUT).catch(() => undefined);
      });
    } catch {
      // ignore
    }
  }

  dispose() {
    this.installed = false;
    this.installEpoch += 1;
    this.pttHeld = false;
    this.pttEpoch += 1;
    void this.stopAllAudio();
    if (this.registeredTalkShortcut) {
      const prev = this.registeredTalkShortcut;
      this.registeredTalkShortcut = null;
      void unregister(prev).catch(() => undefined);
    }
    for (const cleanup of this.cleanups.splice(0)) {
      try {
        cleanup();
      } catch {
        // ignore
      }
    }
  }

  // ------------------------------------------------------------------ config & permissions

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
    } catch {
      // ignore on non-desktop
    }
  }

  async refreshVoiceCatalogs(liveSpec = this.snap.liveProvider, ttsMode = this.snap.ttsMode) {
    if (!isTauri()) return;
    const liveKey = liveVoiceEngineKey(liveSpec);
    const ttsKey = ttsMode === "elevenlabs" || ttsMode === "rime" || ttsMode === "volcengine" ? ttsMode : "";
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
    const nextLiveVoice =
      liveVoices.some((v) => v.id === this.snap.liveVoice)
        ? this.snap.liveVoice
        : liveVoices[0]?.id ?? "";
    const nextTtsVoice =
      ttsVoices.some((v) => v.id === this.snap.ttsVoice)
        ? this.snap.ttsVoice
        : ttsVoices[0]?.id ?? "";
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

  // ---- preference setters (all persisted durably) ----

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

  async refreshMemory() {
    if (!isTauri()) return;
    const [notesRes, routinesRes] = await Promise.all([
      invoke<{ apps?: AppNoteEntry[] }>("desktop_app_notes_list").catch(() => ({ apps: [] })),
      invoke<{ routines?: SavedRoutine[] }>("desktop_routines_list").catch(() => ({ routines: [] })),
    ]);
    this.set({
      appNotes: notesRes?.apps ?? [],
      routines: routinesRes?.routines ?? [],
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
    const resolved = !this.snap.driveAllowed && (mode === "drive" || mode === "background") ? "guide" : mode;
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
    // Selecting a Realtime Live provider must actually switch voiceEngine to `realtime-live`,
    // otherwise the user thinks they are talking to Rime/Gemini/ElevenLabs Live while Orbit keeps
    // running `live-vad` + system robotic TTS!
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

  setTakeoverTolerance(takeoverTolerance: TakeoverPreset) {
    this.savePrefs({ takeoverTolerance }, true);
  }

  setDriveAllowed(driveAllowed: boolean) {
    const nextMode =
      !driveAllowed && (this.snap.mode === "drive" || this.snap.mode === "background")
        ? "guide"
        : this.snap.mode;
    this.savePrefs({ driveAllowed, mode: nextMode });
    if (this.snap.active) {
      void invoke("desktop_agent_overlay_update", { mode: nextMode }).catch(() => undefined);
    }
  }

  setConfirmRisky(confirmRisky: boolean) {
    this.savePrefs({ confirmRisky });
  }

  setConfirmTimeoutSecs(confirmTimeoutSecs: number) {
    this.savePrefs({ confirmTimeoutSecs: Math.min(30, Math.max(3, Math.round(confirmTimeoutSecs))) });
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

  async setTalkShortcut(shortcut: string): Promise<{ ok: boolean; error?: string }> {
    const clean = shortcut.trim();
    if (!clean) return { ok: false, error: "快捷键不能为空" };
    if (!isTauri()) {
      this.savePrefs({ talkShortcut: clean });
      return { ok: true };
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
      return { ok: true };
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

  resetDefaults() {
    this.savePrefs({ ...DEFAULT_PREFS }, true);
    void this.setTalkShortcut(DEFAULT_PREFS.talkShortcut);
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

  async stopTask() {
    this.set({ running: false });
    if (!isTauri()) return;
    await invoke("desktop_agent_stop").catch(() => undefined);
  }

  async runText(text: string) {
    const trimmed = text.trim();
    if (!trimmed || !isTauri()) return;
    this.set({ lastTranscript: trimmed, livePartial: "", error: null, active: true });
    try {
      await this.syncOverlayPrefs();
      await invoke("desktop_agent_run", {
        request: {
          text: trimmed,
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
    await this.ensureVoiceCallReleased();
    this.set({ error: null });
    try {
      await invoke("desktop_native_voice_start", {
        config: this.nativeVoiceConfig("live-vad"),
      });
      this.set({ micOpen: true, liveConnected: false });
    } catch (cause) {
      const msg = cause instanceof Error ? cause.message : String(cause);
      this.set({ micOpen: false, error: `无法打开原生麦克风：${msg}` });
    }
  }

  private async startNativePtt() {
    if (!isTauri()) return;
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
    // PTT click-to-talk toggle from Quick-Ask button or bottom dock pill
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

      // In Realtime Live or hands-free VAD mode, pressing the hotkey acts as instant barge-in / stop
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
        if (epoch !== this.pttEpoch || !this.pttHeld) return;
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
