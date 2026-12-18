/**
 * Standalone Desktop Companion Controller.
 *
 * Completely independent from Orbit's project Pi sessions and the Voice
 * page: drives the native macOS transparent NSPanel Orbit Logo overlay,
 * EnergyVAD hands-free continuous voice + early transcription + Volcengine
 * Seed-ASR 2.0 real-time WebSocket streaming + push-to-talk, and the native
 * Rust desktop-agent SSE vision-action loop.
 */

import { Channel, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { register, unregister } from "@tauri-apps/plugin-global-shortcut";
import { readLocalState, writeLocalState } from "@/lib/local-state";
import { invoke } from "@/lib/native";
import { persistState } from "@/lib/persistent";
import {
  EnergyVad,
  cleanTranscript,
  concatInt16,
  encodeWavBase64,
  float32ToInt16,
  hasLoudSpeech,
  int16ToBase64,
  normalizedMicLevel,
} from "./vad";

export type DesktopMode = "drive" | "guide" | "dry-run";
export type CursorSpeedPreset = "slow" | "normal" | "fast";
export type ActionSpeedPreset = "careful" | "normal" | "fast";
export type TakeoverPreset = "off" | "standard" | "sensitive";
export type TtsMode = "system" | "volcengine" | "off";
export type SttLanguage = "auto" | "zh" | "en";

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

interface DesktopAgentCapabilities {
  visionModels: VisionModelOption[];
  defaultProvider: string;
  defaultModel: string;
  sttOptions: SttProviderOption[];
  defaultStt: string;
}

interface CompanionPermissions {
  accessibility: boolean;
  inputMonitoring: boolean;
  escapeWatching: boolean;
  screenRecording: boolean;
  cuaDriverReady: boolean;
}

interface MicrophoneOption {
  deviceId: string;
  label: string;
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

interface PersistedPrefs {
  prefsVersion?: number;
  mode: DesktopMode;
  liveMode: boolean;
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
  ttsRate: number;
  sttMode: string;
  sttLanguage: SttLanguage;
  earlyTranscribe: boolean;
  microphoneId: string;
  talkShortcut: string;
  provider: string;
  model: string;
  useAxElements: boolean;
  streamPlanner: boolean;
  fastThinkingOff: boolean;
}

interface DesktopCompanionSnapshot extends PersistedPrefs {
  active: boolean;
  running: boolean;
  transcribing: boolean;
  micOpen: boolean;
  micLevel: number;
  livePartial: string;
  microphones: MicrophoneOption[];
  capabilities: DesktopAgentCapabilities | null;
  permissions: CompanionPermissions | null;
  lastTranscript: string;
  lastReply: string;
  error: string | null;
  steps: DesktopStepRecord[];
}

interface StreamEventPayload {
  kind?: string;
  text?: string;
  definite?: boolean;
  message?: string;
}

const CAPTURE_WORKLET_URL = new URL("../voice/model/capture.worklet.js", import.meta.url).href;
const PREFS_KEY = "pi-gui.desktopCompanionPrefs";
const DEFAULT_TALK_SHORTCUT = "Ctrl+Shift+Space";
const KILL_SHORTCUT = "Ctrl+Shift+Escape";
const OVERLAY_ACTION_EVENT = "orbit:desktop-overlay-action";
const AGENT_EVENT = "orbit:desktop-agent-event";

const DEFAULT_PREFS: PersistedPrefs = {
  prefsVersion: 2,
  mode: "drive",
  liveMode: false,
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
  ttsRate: 1.05,
  sttMode: "ark-audio",
  sttLanguage: "auto",
  earlyTranscribe: true,
  microphoneId: "",
  talkShortcut: DEFAULT_TALK_SHORTCUT,
  provider: "volcengine",
  model: "doubao-seed-2-0-mini-260428",
  useAxElements: true,
  streamPlanner: true,
  fastThinkingOff: true,
};

function isMacDesktop(): boolean {
  return isTauri() && typeof navigator !== "undefined" && /mac/i.test(navigator.platform || navigator.userAgent);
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

    const rawProvider = pickStr(parsed.provider, DEFAULT_PREFS.provider);
    let rawModel = pickStr(parsed.model, DEFAULT_PREFS.model);
    const savedVer = typeof parsed.prefsVersion === "number" ? parsed.prefsVersion : 1;
    // Migrate v1 defaults (slow doubao-seed-2-1-turbo & noisy always-on liveMode) once to v2 fast + PTT defaults
    if (rawProvider === "volcengine" && rawModel === "doubao-seed-2-1-turbo-260628") {
      rawModel = DEFAULT_PREFS.model;
    }
    const resolvedLiveMode = savedVer < 2 ? false : pickBool(parsed.liveMode, DEFAULT_PREFS.liveMode);

    return {
      prefsVersion: 2,
      mode: pickEnum(parsed.mode, ["drive", "guide", "dry-run"] as const, DEFAULT_PREFS.mode),
      liveMode: resolvedLiveMode,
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
      ttsMode: pickEnum(parsed.ttsMode, ["system", "volcengine", "off"] as const, DEFAULT_PREFS.ttsMode),
      ttsRate: pickNum(parsed.ttsRate, 0.6, 1.6, DEFAULT_PREFS.ttsRate),
      sttMode: pickStr(parsed.sttMode, DEFAULT_PREFS.sttMode),
      sttLanguage: pickEnum(parsed.sttLanguage, ["auto", "zh", "en"] as const, DEFAULT_PREFS.sttLanguage),
      earlyTranscribe: pickBool(parsed.earlyTranscribe, DEFAULT_PREFS.earlyTranscribe),
      microphoneId: pickStr(parsed.microphoneId, DEFAULT_PREFS.microphoneId),
      talkShortcut: pickStr(parsed.talkShortcut, DEFAULT_PREFS.talkShortcut) || DEFAULT_TALK_SHORTCUT,
      provider: rawProvider,
      model: rawModel,
      useAxElements: pickBool(parsed.useAxElements, DEFAULT_PREFS.useAxElements),
      streamPlanner: pickBool(parsed.streamPlanner, DEFAULT_PREFS.streamPlanner),
      fastThinkingOff: pickBool(parsed.fastThinkingOff, DEFAULT_PREFS.fastThinkingOff),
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
    transcribing: false,
    micOpen: false,
    micLevel: 0,
    livePartial: "",
    microphones: [],
    capabilities: null,
    permissions: null,
    lastTranscript: "",
    lastReply: "",
    error: null,
    steps: [],
  };

  private listeners = new Set<() => void>();
  private installed = false;
  private cleanups: Array<() => void> = [];
  private registeredTalkShortcut: string | null = null;

  // Audio capture state
  private stream: MediaStream | null = null;
  private ctx: AudioContext | null = null;
  private worklet: AudioWorkletNode | null = null;
  private vad = new EnergyVad({ hangoverMs: 420, earlyPauseMs: 240, startMs: 80 });
  private pttHeld = false;
  private pttChunks: Int16Array[] = [];
  private pttSamples = 0;
  private lastLevelPushAt = 0;
  private muteUntil = 0;
  private stepSeq = 0;

  // Volcengine Seed-ASR 2.0 real-time WebSocket stream state
  private volcStreamActive = false;
  private volcStreamOpening = false;
  private volcStreamPending: Int16Array[] = [];
  private volcStreamSamples = 0;
  private volcStreamLatest = "";

  // Speculative Early Transcription state (for Ark Audio / Qwen / Gemini / Local Whisper)
  private earlySeq = 0;
  private earlyJob: {
    seq: number;
    pcmLen: number;
    promise: Promise<string>;
  } | null = null;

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
    this.set(patch);
    const persisted: PersistedPrefs = {
      prefsVersion: 2,
      mode: this.snap.mode,
      liveMode: this.snap.liveMode,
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
      ttsRate: this.snap.ttsRate,
      sttMode: this.snap.sttMode,
      sttLanguage: this.snap.sttLanguage,
      earlyTranscribe: this.snap.earlyTranscribe,
      microphoneId: this.snap.microphoneId,
      talkShortcut: this.snap.talkShortcut,
      provider: this.snap.provider,
      model: this.snap.model,
      useAxElements: this.snap.useAxElements,
      streamPlanner: this.snap.streamPlanner,
      fastThinkingOff: this.snap.fastThinkingOff,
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
    if (!this.snap.driveAllowed && this.snap.mode === "drive") {
      return "guide";
    }
    return this.snap.mode;
  }

  private pushStep(step: Omit<DesktopStepRecord, "id" | "at">) {
    const next: DesktopStepRecord = {
      ...step,
      id: `step-${++this.stepSeq}`,
      at: Date.now(),
    };
    this.set({ steps: [next, ...this.snap.steps].slice(0, 40) });
  }

  // ------------------------------------------------------------------ lifecycle

  install(): () => void {
    if (!isTauri() || this.installed) return () => undefined;
    this.installed = true;

    void this.refreshCapabilities();
    void this.refreshPermissions();
    void this.refreshMicrophones();
    void this.syncOverlayPrefs();

    // Listen to native NSPanel overlay actions (Stop / Mic / Mode / Return / Takeover)
    void listen<string>(OVERLAY_ACTION_EVENT, (event) => {
      const action = String(event.payload ?? "");
      if (action === "toggle-mic") {
        void this.toggleMic();
      } else if (action === "cycle-mode") {
        const order: DesktopMode[] = this.snap.driveAllowed
          ? ["drive", "guide", "dry-run"]
          : ["guide", "dry-run"];
        const next = order[(order.indexOf(this.effectiveMode()) + 1) % order.length];
        this.savePrefs({ mode: next });
        void invoke("desktop_agent_overlay_update", { mode: next }).catch(() => undefined);
      } else if (action === "return-to-orbit") {
        void this.stopMic();
        this.set({ active: false, running: false, micOpen: false, micLevel: 0, livePartial: "" });
      } else if (action === "stop" || action === "takeover-pause") {
        this.set({ running: false });
      }
    }).then((unlisten) => this.cleanups.push(unlisten)).catch(() => undefined);

    // Listen to Rust desktop-agent execution progress events
    void listen<{
      kind: string;
      text: string;
      detail?: string;
      mode?: DesktopMode;
      turn?: number;
      elapsedMs: number;
    }>(AGENT_EVENT, (event) => {
      const p = event.payload;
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
        if (this.snap.ttsMode !== "off") {
          const factor = 140 / Math.max(0.6, this.snap.ttsRate);
          this.muteUntil = Date.now() + Math.min(4_500, 800 + p.text.length * factor);
        }
      } else if (p.kind === "done") {
        this.set({ running: false, lastReply: p.text, error: null });
        if (this.snap.ttsMode !== "off") {
          const factor = 140 / Math.max(0.6, this.snap.ttsRate);
          this.muteUntil = Date.now() + Math.min(4_500, 800 + p.text.length * factor);
        }
      } else if (p.kind === "error") {
        this.set({ running: false, error: p.text });
      } else if (p.kind === "stopped") {
        this.set({ running: false });
      }
    }).then((unlisten) => this.cleanups.push(unlisten)).catch(() => undefined);

    // Delay global shortcut registration past initial startup so we never collide
    // with `installQuickComposerShortcut`'s synchronous `isRegistered` call in
    // `tauri-plugin-global-shortcut` (which holds `PluginStore` lock).
    const shortcutTimer = window.setTimeout(() => {
      if (this.installed) void this.installGlobalShortcuts();
    }, 2_000);
    this.cleanups.push(() => window.clearTimeout(shortcutTimer));

    return () => {
      this.dispose();
    };
  }

  private async installGlobalShortcuts() {
    if (!isTauri() || !this.installed) return;
    try {
      await register(this.snap.talkShortcut, (event) => {
        if (event.state === "Pressed") void this.handleTalkHotkey(true);
        else if (event.state === "Released") void this.handleTalkHotkey(false);
      });
      this.registeredTalkShortcut = this.snap.talkShortcut;
    } catch {
      // Another app or instance already owns this key; overlay buttons still work
    }
    if (!this.installed) return;
    try {
      await register(KILL_SHORTCUT, (event) => {
        if (event.state === "Pressed") void this.stopTask();
      });
      this.cleanups.push(() => {
        void unregister(KILL_SHORTCUT).catch(() => undefined);
      });
    } catch {
      // ignore
    }
  }

  dispose() {
    this.installed = false;
    void this.stopMic();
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
      this.set({
        capabilities: caps,
        provider: currentValid ? this.snap.provider : caps.defaultProvider,
        model: currentValid ? this.snap.model : caps.defaultModel,
        sttMode: currentSttReady ? this.snap.sttMode : caps.defaultStt,
      });
    } catch {
      // ignore on non-desktop
    }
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

  async refreshMicrophones() {
    if (typeof navigator === "undefined" || !navigator.mediaDevices?.enumerateDevices) return;
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      let idx = 1;
      const mics: MicrophoneOption[] = devices
        .filter((d) => d.kind === "audioinput")
        .map((d) => ({
          deviceId: d.deviceId,
          label: d.label.trim() || (d.deviceId === "default" ? "系统默认麦克风" : `麦克风 ${idx++}`),
        }));
      this.set({ microphones: mics });
    } catch {
      // ignore
    }
  }

  async openPermissionSettings(kind: "accessibility" | "input-monitoring" | "screen-recording") {
    if (!isTauri()) return;
    await invoke("companion_open_permission_settings", { kind }).catch(() => undefined);
  }

  // ---- preference setters (all persisted durably) ----

  setMode(mode: DesktopMode) {
    const resolved = !this.snap.driveAllowed && mode === "drive" ? "guide" : mode;
    this.savePrefs({ mode: resolved });
    if (this.snap.active) {
      void invoke("desktop_agent_overlay_update", { mode: resolved }).catch(() => undefined);
    }
  }

  setLiveMode(liveMode: boolean) {
    this.savePrefs({ liveMode });
    if (this.snap.active) {
      if (liveMode) {
        void this.startMic();
      } else if (!this.pttHeld) {
        void this.stopMic();
      }
      void invoke("desktop_agent_overlay_update", {
        micOpen: liveMode ? this.snap.micOpen : false,
        liveMode,
      }).catch(() => undefined);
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
    const nextMode = !driveAllowed && this.snap.mode === "drive" ? "guide" : this.snap.mode;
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
    this.savePrefs({ ttsMode });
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

  async setMicrophoneId(microphoneId: string) {
    this.savePrefs({ microphoneId });
    if (this.snap.micOpen) {
      await this.stopMic();
      await this.startMic();
    }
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
      // Restore previous shortcut cleanly if new one conflicted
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
  }

  clearSteps() {
    this.set({ steps: [] });
  }

  // ------------------------------------------------------------------ session start / exit / demo

  async start(opts?: { minimizeMain?: boolean }) {
    if (!isTauri()) return;
    this.set({ error: null });
    const minimizeMain = opts?.minimizeMain ?? this.snap.minimizeOnStart;
    const mode = this.effectiveMode();
    try {
      await this.syncOverlayPrefs();
      void invoke("companion_escape_watch", { enabled: true }).catch(() => undefined);
      await invoke("desktop_agent_start", {
        minimizeMain,
        mode,
        liveMode: this.snap.liveMode,
      });
      this.set({ active: true });
      if (this.snap.liveMode) {
        await this.startMic();
      }
    } catch (cause) {
      this.set({
        active: false,
        error: cause instanceof Error ? cause.message : String(cause),
      });
    }
  }

  async exit(restoreMain = true) {
    await this.stopMic();
    this.set({ active: false, running: false, micOpen: false, micLevel: 0, livePartial: "" });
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
          ttsRate: this.snap.ttsRate,
          confirmRisky: this.snap.confirmRisky,
          confirmTimeoutSecs: this.snap.confirmTimeoutSecs,
          actionSpeed: this.snap.actionSpeed,
          useAxElements: this.snap.useAxElements,
          streamPlanner: this.snap.streamPlanner,
          fastThinkingOff: this.snap.fastThinkingOff,
        },
      });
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
      const res = await invoke<{ ok: boolean; latencyMs: number; transport: string }>("speech_test", {
        sttMode: this.snap.sttMode,
      });
      return res;
    } catch (cause) {
      return { ok: false, error: cause instanceof Error ? cause.message : String(cause) };
    }
  }

  async testSpeak(): Promise<{ ok: boolean; error?: string }> {
    if (!isTauri()) return { ok: false, error: "仅桌面端支持" };
    const mode = this.snap.ttsMode === "off" ? "system" : this.snap.ttsMode;
    try {
      const res = await invoke<{ mode?: string; audioBase64?: string; mime?: string }>("speech_speak", {
        text: "你好，我是 Orbit 桌面助手，随时听候指令。",
        modeOverride: mode,
        rate: this.snap.ttsRate,
      });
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

  // ------------------------------------------------------------------ Seed-ASR 2.0 WebSocket stream

  private shouldUseVolcStream(): boolean {
    if (this.snap.sttMode !== "volcengine-speech") return false;
    const opt = this.snap.capabilities?.sttOptions.find((s) => s.id === "volcengine-speech");
    return opt?.ready === true;
  }

  private async beginVolcStream() {
    if (this.volcStreamActive || this.volcStreamOpening || !isTauri()) return;
    this.volcStreamOpening = true;
    this.volcStreamPending = [];
    this.volcStreamSamples = 0;
    this.volcStreamLatest = "";
    const channel = new Channel<StreamEventPayload>();
    channel.onmessage = (payload) => {
      const kind = payload?.kind ?? "";
      const text = (payload?.text ?? "").trim();
      if ((kind === "partial" || kind === "final") && text) {
        this.volcStreamLatest = text;
        this.set({ livePartial: text });
        void invoke("desktop_agent_overlay_update", {
          transcript: text,
          state: "listening",
          label: "正在听…",
        }).catch(() => undefined);
      } else if (kind === "closed" || kind === "error") {
        this.volcStreamActive = false;
      }
    };
    try {
      await invoke("speech_stream_start", { onEvent: channel });
      this.volcStreamActive = true;
      // Flush any audio buffered while WebSocket handshake completed
      this.flushVolcAudioBuffer(true);
    } catch {
      this.volcStreamActive = false;
      this.volcStreamPending = [];
      this.volcStreamSamples = 0;
    } finally {
      this.volcStreamOpening = false;
    }
  }

  private pushVolcAudioChunk(pcm: Int16Array) {
    if (!this.volcStreamActive && !this.volcStreamOpening) return;
    this.volcStreamPending.push(pcm);
    this.volcStreamSamples += pcm.length;
    if (this.volcStreamActive && this.volcStreamSamples >= 1_600) {
      this.flushVolcAudioBuffer(false);
    }
  }

  private flushVolcAudioBuffer(force: boolean) {
    if (!this.volcStreamActive || this.volcStreamSamples === 0) return;
    if (!force && this.volcStreamSamples < 1_600) return;
    const merged = concatInt16(this.volcStreamPending, this.volcStreamSamples);
    this.volcStreamPending = [];
    this.volcStreamSamples = 0;
    void invoke("speech_stream_audio", { audioBase64: int16ToBase64(merged) }).catch(() => {
      this.volcStreamActive = false;
    });
  }

  private async cancelVolcStream() {
    const wasOpen = this.volcStreamActive || this.volcStreamOpening;
    this.volcStreamActive = false;
    this.volcStreamOpening = false;
    this.volcStreamPending = [];
    this.volcStreamSamples = 0;
    this.volcStreamLatest = "";
    this.set({ livePartial: "" });
    if (wasOpen && isTauri()) {
      await invoke("speech_stream_cancel").catch(() => undefined);
    }
  }

  private async finishVolcStreamAndRun(fallbackPcm: Int16Array) {
    if (this.snap.transcribing) return;
    this.set({ transcribing: true });
    this.flushVolcAudioBuffer(true);
    const wasActive = this.volcStreamActive;
    this.volcStreamActive = false;
    this.volcStreamOpening = false;
    this.volcStreamPending = [];
    this.volcStreamSamples = 0;

    let text = "";
    if (wasActive && isTauri()) {
      try {
        const res = await invoke<{ text?: string }>("speech_stream_finish");
        text = (res?.text ?? this.volcStreamLatest ?? "").trim();
      } catch {
        text = this.volcStreamLatest.trim();
      }
    }
    const cleaned = cleanTranscript(text);
    this.volcStreamLatest = "";
    this.set({ transcribing: false, livePartial: "" });

    if (cleaned) {
      this.set({ lastTranscript: cleaned });
      void invoke("desktop_agent_overlay_update", { transcript: cleaned }).catch(() => undefined);
      await this.runText(cleaned);
      return;
    }

    // Stream unavailable or empty -> clean WAV fallback
    if (fallbackPcm.length >= 3_200) {
      await this.transcribeAndRun(fallbackPcm);
    } else {
      void invoke("desktop_agent_overlay_update", {
        state: this.snap.micOpen ? "listening" : "idle",
        label: this.snap.micOpen ? "正在听 · 直接说话即可" : "",
      }).catch(() => undefined);
    }
  }

  // ------------------------------------------------------------------ microphone + VAD / PTT

  async toggleMic() {
    if (this.snap.micOpen) {
      await this.stopMic();
    } else {
      await this.startMic();
    }
  }

  private async handleTalkHotkey(pressed: boolean) {
    if (!isTauri()) return;
    if (pressed) {
      void invoke("speech_stop_speak").catch(() => undefined);
      this.muteUntil = 0;

      if (!this.snap.active) {
        await this.start({ minimizeMain: false });
      }
      if (this.snap.liveMode && this.snap.micOpen) {
        if (this.snap.running) await this.stopTask();
        return;
      }
      this.pttHeld = true;
      this.pttChunks = [];
      this.pttSamples = 0;
      await this.startMic();
      if (this.shouldUseVolcStream()) {
        void this.beginVolcStream();
      }
      void invoke("desktop_agent_overlay_update", {
        state: "listening",
        label: "正在听… 松手执行",
        micOpen: true,
        liveMode: this.snap.liveMode,
      }).catch(() => undefined);
    } else if (this.pttHeld) {
      this.pttHeld = false;
      const pcm = concatInt16(this.pttChunks, this.pttSamples);
      this.pttChunks = [];
      this.pttSamples = 0;
      const useStream = this.volcStreamActive || this.volcStreamOpening;
      if (!this.snap.liveMode) {
        await this.stopMic(!useStream);
      }
      if (useStream) {
        void this.finishVolcStreamAndRun(pcm);
      } else if (pcm.length >= 2_400) {
        void this.transcribeAndRun(pcm);
      } else {
        void invoke("desktop_agent_overlay_update", {
          state: this.snap.liveMode ? "listening" : "idle",
          label: "",
        }).catch(() => undefined);
      }
    }
  }

  async startMic() {
    if (this.stream) {
      this.set({ micOpen: true });
      void invoke("desktop_agent_overlay_update", {
        micOpen: true,
        liveMode: this.snap.liveMode,
        state: this.snap.running ? undefined : "listening",
        label: this.snap.running ? undefined : (this.snap.liveMode ? "正在听 · 直接说话即可" : "正在听…"),
      }).catch(() => undefined);
      return;
    }
    try {
      const audioConstraint: MediaTrackConstraints = {
        channelCount: 1,
        sampleRate: 16_000,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      };
      if (this.snap.microphoneId) {
        audioConstraint.deviceId = { ideal: this.snap.microphoneId };
      }
      const stream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraint });
      // Refresh device labels now that mic permission is granted
      void this.refreshMicrophones();

      const ctx = new AudioContext({ sampleRate: 16_000 });
      await ctx.audioWorklet.addModule(CAPTURE_WORKLET_URL);
      const source = ctx.createMediaStreamSource(stream);
      const node = new AudioWorkletNode(ctx, "orbit-capture");
      this.vad.reset();

      node.port.onmessage = (event: MessageEvent<Float32Array>) => {
        const floats = event.data;
        if (!(floats instanceof Float32Array) || floats.length === 0) return;
        const pcm = float32ToInt16(floats);
        const level = normalizedMicLevel(pcm);

        const now = Date.now();
        if (now - this.lastLevelPushAt >= 45) {
          this.lastLevelPushAt = now;
          this.set({ micLevel: level });
          if (this.snap.active) {
            void invoke("desktop_agent_overlay_update", { micLevel: level }).catch(() => undefined);
          }
        }

        if (this.pttHeld) {
          this.pttChunks.push(pcm);
          this.pttSamples += pcm.length;
          if (this.volcStreamActive || this.volcStreamOpening) {
            this.pushVolcAudioChunk(pcm);
          }
          return;
        }

        // Only run automatic VAD when Desktop Companion overlay is active in Live mode
        if (!this.snap.active || !this.snap.liveMode || now < this.muteUntil) return;

        const events = this.vad.feed(pcm);
        if (this.vad.isSpeaking && (this.volcStreamActive || this.volcStreamOpening)) {
          this.pushVolcAudioChunk(pcm);
        }

        for (const ev of events) {
          if (ev.kind === "start") {
            this.earlySeq += 1;
            this.earlyJob = null;
            void invoke("speech_stop_speak").catch(() => undefined);
            if (this.shouldUseVolcStream()) {
              void this.beginVolcStream();
            }
            void invoke("desktop_agent_overlay_update", {
              state: "listening",
              label: "正在听…",
            }).catch(() => undefined);
          } else if (
            ev.kind === "early" &&
            ev.pcm &&
            this.snap.earlyTranscribe &&
            !this.volcStreamActive &&
            !this.volcStreamOpening &&
            !this.snap.transcribing
          ) {
            this.startEarlyTranscription(ev.pcm);
          } else if (ev.kind === "end" && ev.pcm && ev.pcm.length >= 3_200) {
            if (this.volcStreamActive || this.volcStreamOpening) {
              void this.finishVolcStreamAndRun(ev.pcm);
            } else {
              void this.transcribeAndRun(ev.pcm);
            }
          }
        }
      };

      source.connect(node);
      const silent = ctx.createGain();
      silent.gain.value = 0;
      node.connect(silent);
      silent.connect(ctx.destination);

      this.stream = stream;
      this.ctx = ctx;
      this.worklet = node;
      this.set({ micOpen: true, error: null });
      if (this.snap.active) {
        void invoke("desktop_agent_overlay_update", {
          micOpen: true,
          liveMode: this.snap.liveMode,
          state: "listening",
          label: this.snap.liveMode ? "正在听 · 直接说话即可" : "正在听…",
        }).catch(() => undefined);
      }
    } catch (cause) {
      const msg = cause instanceof Error ? cause.message : String(cause);
      this.set({ micOpen: false, error: `无法打开麦克风：${msg}` });
      if (this.snap.active) {
        void invoke("desktop_agent_overlay_update", {
          state: "error",
          label: "麦克风不可用",
          say: `无法打开麦克风：${msg}`,
          micOpen: false,
          liveMode: this.snap.liveMode,
        }).catch(() => undefined);
      }
    }
  }

  async stopMic(cancelStream = true) {
    this.pttHeld = false;
    this.pttChunks = [];
    this.pttSamples = 0;
    this.earlySeq += 1;
    this.earlyJob = null;
    this.vad.reset();
    if (cancelStream) {
      await this.cancelVolcStream();
    }
    try {
      this.worklet?.disconnect();
    } catch { /* ignore */ }
    this.worklet = null;
    if (this.stream) {
      for (const track of this.stream.getTracks()) track.stop();
      this.stream = null;
    }
    if (this.ctx) {
      await this.ctx.close().catch(() => undefined);
      this.ctx = null;
    }
    this.set({ micOpen: false, micLevel: 0, livePartial: "" });
    if (this.snap.active && isTauri()) {
      void invoke("desktop_agent_overlay_update", {
        micOpen: false,
        liveMode: this.snap.liveMode,
        micLevel: 0,
      }).catch(() => undefined);
    }
  }

  private startEarlyTranscription(pcm: Int16Array) {
    if (!isTauri() || !hasLoudSpeech(pcm)) return;
    const seq = ++this.earlySeq;
    const audioBase64 = encodeWavBase64(pcm, 16_000);
    const sttMode = this.snap.sttMode;
    const promise = invoke<{ text?: string }>("transcribe_audio", {
      audioBase64,
      mimeType: "audio/wav",
      sttMode,
    })
      .then((res) => cleanTranscript(res?.text ?? ""))
      .catch(() => "");
    this.earlyJob = { seq, pcmLen: pcm.length, promise };
  }

  private async transcribeAndRun(pcm: Int16Array) {
    if (this.snap.transcribing) return;
    if (!hasLoudSpeech(pcm)) {
      this.earlyJob = null;
      void invoke("desktop_agent_overlay_update", {
        state: this.snap.micOpen ? "listening" : "idle",
        label: this.snap.micOpen ? (this.snap.liveMode ? "正在听 · 直接说话即可" : "按住快捷键说话") : "",
      }).catch(() => undefined);
      return;
    }
    this.set({ transcribing: true });
    void invoke("desktop_agent_overlay_update", {
      state: "thinking",
      label: "识别语音中…",
    }).catch(() => undefined);

    const early = this.earlyJob;
    this.earlyJob = null;

    try {
      let text = "";
      // Reuse speculative Early Transcription if speaker didn't add more speech after the pause
      if (early && early.seq === this.earlySeq && pcm.length - early.pcmLen <= 6_400) {
        text = cleanTranscript(await early.promise);
      }
      if (!text) {
        const audioBase64 = encodeWavBase64(pcm, 16_000);
        const res = await invoke<{ text?: string }>("transcribe_audio", {
          audioBase64,
          mimeType: "audio/wav",
          sttMode: this.snap.sttMode,
        });
        text = cleanTranscript(res?.text ?? "");
      }
      this.set({ transcribing: false });
      if (!text) {
        void invoke("desktop_agent_overlay_update", {
          state: this.snap.micOpen ? "listening" : "idle",
          label: this.snap.micOpen ? (this.snap.liveMode ? "正在听 · 直接说话即可" : "按住快捷键说话") : "",
        }).catch(() => undefined);
        return;
      }
      // Avoid stray room noise restarting an in-progress task; still allow instant stop/confirm words!
      if (this.snap.running && !/^(停|停止|停下|别动|取消|可以|允许|确认|行|好|回到|stop|cancel|yes|ok)/i.test(text)) {
        return;
      }
      this.set({ lastTranscript: text });
      void invoke("desktop_agent_overlay_update", { transcript: text }).catch(() => undefined);
      await this.runText(text);
    } catch (cause) {
      const msg = cause instanceof Error ? cause.message : String(cause);
      this.set({ transcribing: false, error: msg });
      void invoke("desktop_agent_overlay_update", {
        state: "error",
        label: "语音识别失败",
        say: msg,
      }).catch(() => undefined);
    }
  }
}

export const desktopCompanion = new DesktopCompanionController();

export function installDesktopCompanion(): () => void {
  if (!isMacDesktop() && !isTauri()) return () => undefined;
  return desktopCompanion.install();
}
