import { useEffect, useMemo, useRef, useState } from "react";
import { Modal } from "@/shared/ui/Modal";
import {
  Card,
  Group,
  Input,
  Notice,
  PrimaryButton,
  Row,
  SecondaryButton,
  Segmented,
} from "@/shared/ui/controls";
import { toast } from "@/shared/ui/toast";
import { Check, Play, RefreshCw, Shield, Sparkles, Square, Trash } from "@/shared/ui/icons";
import {
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  Download,
  Search,
  Send,
  Terminal,
} from "lucide-react";
import {
  desktopCompanion,
  type ActionClockRecord,
  type DesktopCompanionSnapshot,
  type DesktopMode,
  type TaskHistoryRecord,
  type VoiceEngineMode,
} from "./controller";

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

// ============================================================================
// 1. First-Frame Disclosure Consent Modal (Freefall ConsentSheet parity)
// ============================================================================

export function ConsentModal({ snap }: { snap: DesktopCompanionSnapshot }) {
  if (!snap.consentModalOpen) return null;
  const recipients = snap.consentStatus?.recipients ?? [];
  const missing = snap.consentStatus?.missingRecipients ?? [];
  const isAudioShared = snap.voiceEngine === "realtime-live" || snap.sttMode !== "local-whisper";

  return (
    <Modal
      onClose={() => desktopCompanion.declineConsent()}
      title="首次画面与语音发送披露"
      description="在你明确同意前，Orbit 不会向任何外部服务发送第一帧屏幕截图或音频。"
      size="md"
    >
      <div className="space-y-4 px-4 py-4 text-xs leading-relaxed text-ink-2">
        <div className="rounded-lg border border-line bg-fill p-3 space-y-2">
          <div className="font-medium text-ink-1">本次配置将发送的内容</div>
          <ul className="list-disc space-y-1 pl-4 text-ink-2">
            <li>
              <strong>屏幕画面</strong>：
              {snap.captureScope === "app" && snap.targetAppName
                ? `仅限选定应用「${snap.targetAppName}」（单应用私密隔离）`
                : "当前活动显示器画面（密码框在编码前自动涂黑，无法定位时暂停发送）"}
            </li>
            <li>
              <strong>语音音频</strong>：
              {isAudioShared
                ? "你主动开启麦克风或按住说话时的语音片段"
                : "仅在本机离线识别，不上传外部语音服务"}
            </li>
            <li>
              <strong>安全护栏</strong>：所有操作经过本机安全规则门控；高风险动作自动弹窗确认；随时双击{" "}
              <kbd className="rounded border border-line bg-background-base px-1 font-mono text-[10px]">
                Esc
              </kbd>{" "}
              急停。
            </li>
          </ul>
        </div>

        <div className="space-y-1.5">
          <div className="font-medium text-ink-1">接收方服务商</div>
          <div className="flex flex-wrap gap-1.5">
            {recipients.map((r) => {
              const isNew = missing.includes(r);
              return (
                <span
                  key={r}
                  className={`inline-flex items-center gap-1.5 rounded-md border px-2 py-1 font-mono text-2xs ${
                    isNew
                      ? "border-accent/40 bg-accent/10 text-ink-1"
                      : "border-line bg-fill text-ink-2"
                  }`}
                >
                  <span>{r}</span>
                  {isNew ? <span className="text-[10px] text-accent">新增</span> : null}
                </span>
              );
            })}
          </div>
          {missing.length > 0 && (snap.consentStatus?.acceptedAt ?? 0) > 0 ? (
            <p className="text-2xs text-ink-3">
              你切换了模型或语音引擎，引入了此前未同意的新服务商，因此需要重新确认。
            </p>
          ) : null}
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-line pt-3">
          <SecondaryButton onClick={() => desktopCompanion.declineConsent()}>暂不发送</SecondaryButton>
          <PrimaryButton onClick={() => void desktopCompanion.acceptConsent()}>
            <Shield className="size-3.5" strokeWidth={1.75} />
            同意并继续
          </PrimaryButton>
        </div>
      </div>
    </Modal>
  );
}

// ============================================================================
// 2. Floating Command Box Modal (Freefall CommandBox parity)
// ============================================================================

export function FloatingCommandBox({ snap }: { snap: DesktopCompanionSnapshot }) {
  const [text, setText] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (snap.commandBoxOpen) {
      window.setTimeout(() => inputRef.current?.focus(), 30);
    }
  }, [snap.commandBoxOpen]);

  if (!snap.commandBoxOpen) return null;

  const recentRequests = snap.historyTasks.slice(0, 4);

  const submit = (value: string) => {
    const clean = value.trim();
    if (!clean || snap.running) return;
    setText("");
    desktopCompanion.setCommandBoxOpen(false);
    void desktopCompanion.runText(clean);
  };

  return (
    <Modal
      onClose={() => desktopCompanion.setCommandBoxOpen(false)}
      title="浮窗指令框"
      description={`当前为${snap.mode === "drive" ? "操控" : snap.mode === "background" ? "后台" : snap.mode === "guide" ? "指路" : "演练"}模式 · 快捷键 ${snap.commandBoxShortcut}`}
      size="md"
    >
      <div className="space-y-3 px-4 py-3.5">
        <div className="flex items-center gap-2">
          <Input
            ref={inputRef}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                submit(text);
              }
            }}
            placeholder="输入一句桌面指令，回车立即执行（Esc 关闭）"
            className="flex-1"
          />
          <PrimaryButton onClick={() => submit(text)} disabled={!text.trim() || snap.running}>
            <Send className="size-3.5" strokeWidth={1.75} />
            执行
          </PrimaryButton>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 text-2xs text-ink-3">
          <span>
            模型：<span className="font-mono text-ink-2">{snap.model}</span>
            {snap.captureScope === "app" && snap.targetAppName
              ? ` · 仅限 ${snap.targetAppName}`
              : ""}
          </span>
          <div className="flex items-center gap-1.5">
            {(["background", "guide", "dry-run", ...(snap.driveAllowed ? ["drive"] : [])] as DesktopMode[]).map(
              (m) => (
                <button
                  key={m}
                  type="button"
                  onClick={() => desktopCompanion.setMode(m)}
                  className={`rounded border px-1.5 py-0.5 text-[10px] transition-colors ${
                    snap.mode === m
                      ? "border-line-strong bg-selection text-ink-1"
                      : "border-line text-ink-3 hover:text-ink-1"
                  }`}
                >
                  {m === "drive" ? "操控" : m === "background" ? "后台" : m === "guide" ? "指路" : "演练"}
                </button>
              ),
            )}
          </div>
        </div>

        {recentRequests.length > 0 ? (
          <div className="border-t border-line pt-2.5">
            <div className="mb-1.5 text-2xs text-ink-3">最近指令快选</div>
            <div className="space-y-1">
              {recentRequests.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => submit(item.request)}
                  className="flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs text-ink-2 transition-colors hover:bg-fill hover:text-ink-1"
                >
                  <span className="truncate">{item.request}</span>
                  <span className="shrink-0 font-mono text-[10px] text-ink-3">{item.targetApp}</span>
                </button>
              ))}
            </div>
          </div>
        ) : null}
      </div>
    </Modal>
  );
}

// ============================================================================
// 3. 5-Step Resumable Onboarding Wizard (Freefall OnboardingWindow parity)
// ============================================================================

const ONBOARDING_STEPS = [
  "1. 离线初体验",
  "2. 隐私披露",
  "3. 系统权限",
  "4. 语音与离线模型",
  "5. 模式与实战",
];

export function OnboardingWizardCard({
  snap,
  isWindows,
}: {
  snap: DesktopCompanionSnapshot;
  isWindows: boolean;
}) {
  const step = snap.onboardingStep;

  // Live 1.5s polling of OS permissions while Step 3 ("系统权限") is active
  useEffect(() => {
    if (snap.onboardingCompleted || step !== 2) return;
    void desktopCompanion.refreshPermissions();
    const timer = window.setInterval(() => {
      void desktopCompanion.refreshPermissions();
    }, 1500);
    return () => window.clearInterval(timer);
  }, [snap.onboardingCompleted, step]);

  if (snap.onboardingCompleted) return null;

  const perms = snap.permissions;
  const allPermsReady = Boolean(
    perms?.accessibility && perms?.screenRecording && perms?.inputMonitoring && perms?.microphone,
  );

  return (
    <Card className="shrink-0 overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-5 py-3">
        <div className="flex items-center gap-2">
          <Sparkles className="size-4 text-accent" strokeWidth={1.75} />
          <span className="text-xs font-semibold text-ink-1">桌面操控 5 步快速上手向导</span>
          <span className="font-mono text-2xs text-ink-3">{step + 1}/5</span>
        </div>
        <div className="flex items-center gap-1.5">
          {ONBOARDING_STEPS.map((label, idx) => (
            <button
              key={label}
              type="button"
              onClick={() => desktopCompanion.setOnboardingStep(idx)}
              className={`rounded-md px-2 py-1 text-2xs transition-colors ${
                step === idx
                  ? "bg-selection font-medium text-ink-1"
                  : idx < step
                    ? "text-positive hover:bg-fill"
                    : "text-ink-3 hover:bg-fill hover:text-ink-1"
              }`}
            >
              {label}
            </button>
          ))}
          <button
            type="button"
            onClick={() => desktopCompanion.setOnboardingCompleted(true)}
            className="ml-2 text-2xs text-ink-3 hover:text-ink-1"
          >
            跳过
          </button>
        </div>
      </div>

      <div className="px-5 py-4 text-xs text-ink-2">
        {step === 0 ? (
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="min-w-0 flex-1 space-y-1">
              <div className="font-medium text-ink-1">零密钥、零联网离线演练（First Look）</div>
              <p className="text-ink-3">
                先在纯本机 <span className="font-mono">fake:demo</span> 演练模式下看看 Orbit 悬浮伙伴如何飞向目标、画标注和弹出答案卡片，不会上传任何屏幕画面，也不触发真实点击。
              </p>
            </div>
            <div className="flex items-center gap-2">
              <SecondaryButton
                onClick={() => void desktopCompanion.runOfflineFirstLook()}
                disabled={snap.running}
              >
                <Play className="size-3.5" strokeWidth={1.75} />
                运行离线试飞
              </SecondaryButton>
              <PrimaryButton onClick={() => desktopCompanion.setOnboardingStep(1)}>下一步</PrimaryButton>
            </div>
          </div>
        ) : null}

        {step === 1 ? (
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="min-w-0 flex-1 space-y-1.5">
              <div className="font-medium text-ink-1">画面与语音发送披露</div>
              <p className="text-ink-3">
                当前将向以下服务发送屏幕或语音（密码框自动涂黑，且支持单应用私密隔离）：
              </p>
              <div className="flex flex-wrap gap-1.5">
                {(snap.consentStatus?.recipients ?? ["Local (this computer)"]).map((r) => (
                  <span
                    key={r}
                    className="rounded border border-line bg-fill px-2 py-0.5 font-mono text-2xs text-ink-1"
                  >
                    {r}
                  </span>
                ))}
              </div>
            </div>
            <div className="flex items-center gap-2">
              <SecondaryButton onClick={() => desktopCompanion.setOnboardingStep(0)}>上一步</SecondaryButton>
              {snap.consentStatus?.accepted ? (
                <PrimaryButton onClick={() => desktopCompanion.setOnboardingStep(2)}>
                  <Check className="size-3.5" strokeWidth={2} />
                  已同意 · 下一步
                </PrimaryButton>
              ) : (
                <PrimaryButton
                  onClick={() =>
                    void desktopCompanion.acceptConsent().then(() => {
                      desktopCompanion.setOnboardingStep(2);
                    })
                  }
                >
                  同意并继续
                </PrimaryButton>
              )}
            </div>
          </div>
        ) : null}

        {step === 2 ? (
          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <div className="font-medium text-ink-1">
                  {isWindows ? "Windows 系统能力就绪状态" : "macOS 权限实时检测（每 1.5s 自动刷新）"}
                </div>
                <p className="text-ink-3">授权完成后本列表会自动变绿，无需重启应用。</p>
              </div>
              <div className="flex items-center gap-2">
                <SecondaryButton onClick={() => desktopCompanion.setOnboardingStep(1)}>上一步</SecondaryButton>
                <PrimaryButton onClick={() => desktopCompanion.setOnboardingStep(3)}>
                  {allPermsReady ? "全部就绪 · 下一步" : "稍后补齐 · 下一步"}
                </PrimaryButton>
              </div>
            </div>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {[
                {
                  key: "accessibility" as const,
                  label: "辅助功能（Accessibility）",
                  ok: Boolean(perms?.accessibility),
                },
                {
                  key: "screen-recording" as const,
                  label: "屏幕录制（Screen Recording）",
                  ok: Boolean(perms?.screenRecording),
                },
                {
                  key: "input-monitoring" as const,
                  label: "输入监控（Input Monitoring）",
                  ok: Boolean(perms?.inputMonitoring),
                },
                {
                  key: "microphone" as const,
                  label: "麦克风（Microphone）",
                  ok: Boolean(perms?.microphone),
                },
              ].map((item) => (
                <div
                  key={item.key}
                  className="flex items-center justify-between gap-2 rounded-lg border border-line px-3 py-2"
                >
                  <span className="inline-flex items-center gap-2 text-xs text-ink-1">
                    <span
                      className={`size-1.5 rounded-full ${item.ok ? "bg-positive" : "bg-warning"}`}
                    />
                    {item.label}
                  </span>
                  {item.ok ? (
                    <span className="text-2xs font-medium text-positive">已授权</span>
                  ) : (
                    <button
                      type="button"
                      onClick={() => void desktopCompanion.openPermissionSettings(item.key)}
                      className="text-2xs text-accent hover:underline"
                    >
                      去设置
                    </button>
                  )}
                </div>
              ))}
            </div>
          </div>
        ) : null}

        {step === 3 ? (
          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <div className="font-medium text-ink-1">选择语音交互方式与可选本机离线模型</div>
                <p className="text-ink-3">
                  可直接使用云端实时 Live / 按住说话，也可下载轻量离线语音模型作无网兜底。
                </p>
              </div>
              <div className="flex items-center gap-2">
                <Segmented<VoiceEngineMode>
                  label="语音模式"
                  value={snap.voiceEngine}
                  options={[
                    { value: "ptt", label: "按住说话" },
                    { value: "live-vad", label: "自动收音" },
                    { value: "realtime-live", label: "实时 Live" },
                  ]}
                  onChange={(v) => void desktopCompanion.setVoiceEngine(v)}
                />
                <SecondaryButton onClick={() => desktopCompanion.setOnboardingStep(2)}>上一步</SecondaryButton>
                <PrimaryButton onClick={() => desktopCompanion.setOnboardingStep(4)}>下一步</PrimaryButton>
              </div>
            </div>
            {snap.localSpeechModels.length > 0 ? (
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                {snap.localSpeechModels.slice(0, 2).map((m) => (
                  <div
                    key={m.id}
                    className="flex items-center justify-between gap-2 rounded-lg border border-line px-3 py-2"
                  >
                    <div className="min-w-0">
                      <div className="truncate text-xs font-medium text-ink-1">{m.label}</div>
                      <div className="text-2xs text-ink-3">
                        {m.sizeMb} MB · {m.languages}
                      </div>
                    </div>
                    {m.installed ? (
                      <span className="text-2xs font-medium text-positive">已下载</span>
                    ) : (
                      <SecondaryButton
                        disabled={snap.installingSpeechModelId !== null}
                        onClick={() => {
                          void desktopCompanion.installLocalSpeechModel(m.id).then((r) => {
                            if (r.ok) toast.success("离线语音模型已就绪", { description: m.label, showTimestamp: false });
                            else toast.error("下载失败", { description: r.error, showTimestamp: false });
                          });
                        }}
                      >
                        <Download className="size-3" strokeWidth={1.75} />
                        {snap.installingSpeechModelId === m.id ? "下载中…" : "下载"}
                      </SecondaryButton>
                    )}
                  </div>
                ))}
              </div>
            ) : null}
          </div>
        ) : null}

        {step === 4 ? (
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="min-w-0 flex-1 space-y-1">
              <div className="font-medium text-ink-1">准备就绪 · 默认使用安全的「后台」或「指路」模式</div>
              <p className="text-ink-3">
                随时按 <span className="font-mono">{snap.commandBoxShortcut}</span> 唤起浮窗指令框，按住{" "}
                <span className="font-mono">{snap.talkShortcut}</span> 说话，连按两次{" "}
                <span className="font-mono">Esc</span> 立即急停。
              </p>
            </div>
            <div className="flex items-center gap-2">
              <SecondaryButton onClick={() => desktopCompanion.setOnboardingStep(3)}>上一步</SecondaryButton>
              <PrimaryButton
                onClick={() => {
                  desktopCompanion.setOnboardingCompleted(true);
                  toast.success("上手向导已完成", { showTimestamp: false });
                }}
              >
                <Check className="size-3.5" strokeWidth={2} />
                完成并开始使用
              </PrimaryButton>
            </div>
          </div>
        ) : null}
      </div>
    </Card>
  );
}

// ============================================================================
// 4. Dedicated History Tab + 6-Clock Timing Waterfall (Freefall HistoryView parity)
// ============================================================================

const CLOCK_SEGMENTS: Array<{
  key: keyof Pick<ActionClockRecord, "seeMs" | "sendMs" | "thinkMs" | "actMs" | "appMs" | "checkMs">;
  label: string;
  color: string;
}> = [
  { key: "seeMs", label: "See 截屏", color: "#3b82f6" },
  { key: "sendMs", label: "Send 上传", color: "#06b6d4" },
  { key: "thinkMs", label: "Think 推理", color: "#8b5cf6" },
  { key: "actMs", label: "Act 派发", color: "#f59e0b" },
  { key: "appMs", label: "App 响应", color: "#10b981" },
  { key: "checkMs", label: "Check 校验", color: "#ec4899" },
];

function formatDateGroup(ms: number): "今天" | "昨天" | "更早" {
  const now = new Date();
  const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startYesterday = startToday - 86_400_000;
  if (ms >= startToday) return "今天";
  if (ms >= startYesterday) return "昨天";
  return "更早";
}

function formatClockTime(ms: number): string {
  if (!ms) return "";
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function WaterfallBar({ action }: { action: ActionClockRecord }) {
  const total =
    action.seeMs +
    action.sendMs +
    action.thinkMs +
    action.actMs +
    action.appMs +
    action.checkMs;
  const safeTotal = Math.max(total, 1);

  return (
    <div className="space-y-1 rounded-md border border-line bg-fill/40 px-3 py-2">
      <div className="flex items-center justify-between gap-2 text-2xs">
        <div className="flex min-w-0 items-center gap-2">
          <span className="font-mono text-ink-3">
            T{action.turn}#{action.index}
          </span>
          <span className="truncate font-mono text-ink-1">{action.command}</span>
          {action.verdict && action.verdict !== "allow" ? (
            <span className="rounded border border-warning/40 bg-warning/10 px-1 font-mono text-[10px] text-warning">
              {action.verdict}
            </span>
          ) : null}
        </div>
        <span className="shrink-0 font-mono tabular-nums text-ink-2">
          {total}ms
          {action.confirmWaitMs > 0 ? ` (+确认 ${(action.confirmWaitMs / 1000).toFixed(1)}s)` : ""}
        </span>
      </div>

      {/* 6-Clock Proportional Waterfall Bar */}
      <div className="flex h-2 w-full overflow-hidden rounded-full bg-fill">
        {CLOCK_SEGMENTS.map((seg) => {
          const val = action[seg.key];
          if (val <= 0) return null;
          const pct = Math.max(2, (val / safeTotal) * 100);
          return (
            <div
              key={seg.key}
              style={{ width: `${pct}%`, backgroundColor: seg.color }}
              title={`${seg.label}: ${val}ms`}
            />
          );
        })}
      </div>

      <div className="flex flex-wrap gap-x-3 gap-y-0.5 font-mono text-[10px] text-ink-3">
        {CLOCK_SEGMENTS.map((seg) =>
          action[seg.key] > 0 ? (
            <span key={seg.key} className="inline-flex items-center gap-1">
              <span
                className="inline-block size-1.5 rounded-full"
                style={{ backgroundColor: seg.color }}
              />
              {seg.label.split(" ")[0]} {action[seg.key]}ms
            </span>
          ) : null,
        )}
        {action.error ? <span className="text-negative">{action.error}</span> : null}
      </div>
    </div>
  );
}

export function HistoryTabPanel({ snap }: { snap: DesktopCompanionSnapshot }) {
  const [query, setQuery] = useState("");
  const [expandedId, setExpandedId] = useState<string | null>(null);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return snap.historyTasks;
    return snap.historyTasks.filter(
      (t) =>
        t.request.toLowerCase().includes(q) ||
        t.targetApp.toLowerCase().includes(q) ||
        t.summary.toLowerCase().includes(q) ||
        t.model.toLowerCase().includes(q),
    );
  }, [snap.historyTasks, query]);

  const grouped = useMemo(() => {
    const buckets: Record<"今天" | "昨天" | "更早", TaskHistoryRecord[]> = {
      今天: [],
      昨天: [],
      更早: [],
    };
    for (const item of filtered) {
      buckets[formatDateGroup(item.startedAtMs)].push(item);
    }
    return buckets;
  }, [filtered]);

  const handleCopyTsv = async (taskId: string) => {
    const res = await desktopCompanion.exportHistoryTsv(taskId);
    if (!res.ok || !res.tsv) {
      toast.error("导出 TSV 失败", { description: res.error, showTimestamp: false });
      return;
    }
    const copied = await copyText(res.tsv);
    if (copied) {
      toast.success("已复制 6 时钟 TSV 计时表", { showTimestamp: false });
    } else {
      toast.error("写入剪贴板失败", { showTimestamp: false });
    }
  };

  return (
    <div>
      <Group
        title={`任务历史与 6 时钟计时瀑布（${snap.historyTasks.length}/200）`}
        description="按天分组保存最近 200 次桌面操控记录，每次动作均记录 See / Send / Think / Act / App / Check 六段耗时，并自动落盘脱敏 JSONL 至 ~/.orbit/runs/。"
        action={
          <div className="flex items-center gap-2">
            <SecondaryButton onClick={() => void desktopCompanion.refreshHistory()}>
              <RefreshCw className="size-3.5" strokeWidth={1.75} />
              刷新
            </SecondaryButton>
            {snap.historyTasks.length > 0 ? (
              <SecondaryButton
                danger
                onClick={() => {
                  void desktopCompanion.clearHistory();
                  toast.success("已清空任务历史", { showTimestamp: false });
                }}
              >
                <Trash className="size-3.5" strokeWidth={1.75} />
                清空历史
              </SecondaryButton>
            ) : null}
          </div>
        }
      >
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-4 py-3">
          <div className="relative min-w-[220px] flex-1">
            <Search
              className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-ink-3"
              strokeWidth={1.75}
            />
            <Input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索指令、应用名、结果摘要或模型…"
              className="w-full pl-8"
            />
          </div>
          <div className="flex flex-wrap items-center gap-2.5 text-[10px] text-ink-3">
            {CLOCK_SEGMENTS.map((s) => (
              <span key={s.key} className="inline-flex items-center gap-1">
                <span className="size-2 rounded-full" style={{ backgroundColor: s.color }} />
                {s.label}
              </span>
            ))}
          </div>
        </div>

        {filtered.length === 0 ? (
          <div className="px-4 py-8 text-center text-xs text-ink-3">
            {snap.historyTasks.length === 0
              ? "暂无持久化任务记录；运行任意一次桌面指令后将自动记录在此处。"
              : "没有匹配该关键词的历史记录。"}
          </div>
        ) : (
          <div className="divide-y divide-line">
            {(["今天", "昨天", "更早"] as const).map((bucketName) => {
              const items = grouped[bucketName];
              if (items.length === 0) return null;
              return (
                <div key={bucketName}>
                  <div className="bg-fill/40 px-4 py-1.5 text-2xs font-medium text-ink-3">
                    {bucketName}（{items.length}）
                  </div>
                  <div className="divide-y divide-line">
                    {items.map((task) => {
                      const open = expandedId === task.id;
                      const statusColor =
                        task.status === "done"
                          ? "bg-positive"
                          : task.status === "error"
                            ? "bg-negative"
                            : task.status === "asked"
                              ? "bg-accent"
                              : "bg-warning";
                      return (
                        <div key={task.id} className="px-4 py-3">
                          <div className="flex items-start justify-between gap-3">
                            <button
                              type="button"
                              onClick={() => setExpandedId(open ? null : task.id)}
                              className="flex min-w-0 flex-1 items-start gap-2 text-left"
                            >
                              {open ? (
                                <ChevronDown className="mt-0.5 size-3.5 shrink-0 text-ink-3" />
                              ) : (
                                <ChevronRight className="mt-0.5 size-3.5 shrink-0 text-ink-3" />
                              )}
                              <div className="min-w-0 flex-1">
                                <div className="flex flex-wrap items-center gap-2">
                                  <span className={`size-1.5 shrink-0 rounded-full ${statusColor}`} />
                                  <span className="truncate text-xs font-medium text-ink-1">
                                    {task.request}
                                  </span>
                                  <span className="rounded border border-line bg-fill px-1.5 py-px font-mono text-[10px] text-ink-3">
                                    {task.mode}
                                  </span>
                                  {task.targetApp ? (
                                    <span className="text-2xs text-ink-3">{task.targetApp}</span>
                                  ) : null}
                                </div>
                                <div className="mt-0.5 flex flex-wrap items-center gap-2 text-2xs text-ink-3">
                                  <span className="inline-flex items-center gap-1 font-mono">
                                    <Clock className="size-3" />
                                    {formatClockTime(task.startedAtMs)} · {(task.durationMs / 1000).toFixed(2)}s
                                  </span>
                                  <span>·</span>
                                  <span>
                                    {task.turns} 轮 / {task.actions.length} 动作
                                  </span>
                                  <span>·</span>
                                  <span className="font-mono">{task.model}</span>
                                </div>
                                {task.summary ? (
                                  <div className="mt-1 truncate text-xs text-ink-2">{task.summary}</div>
                                ) : null}
                              </div>
                            </button>

                            <div className="flex shrink-0 items-center gap-1.5">
                              <SecondaryButton
                                disabled={snap.running}
                                onClick={() =>
                                  void desktopCompanion.runText(task.request, {
                                    modeOverride: "dry-run",
                                  })
                                }
                              >
                                <Play className="size-3" strokeWidth={1.75} />
                                演练回放
                              </SecondaryButton>
                              <SecondaryButton onClick={() => void handleCopyTsv(task.id)}>
                                <Copy className="size-3" strokeWidth={1.75} />
                                TSV
                              </SecondaryButton>
                            </div>
                          </div>

                          {open ? (
                            <div className="mt-3 space-y-1.5 pl-5">
                              {task.actions.length > 0 ? (
                                task.actions.map((act, idx) => (
                                  <WaterfallBar
                                    key={`${task.id}-${act.turn}-${act.index}-${idx}`}
                                    action={act}
                                  />
                                ))
                              ) : (
                                <div className="text-2xs text-ink-3">
                                  本次任务未触发键鼠动作（例如纯问答或立即终止）。
                                </div>
                              )}
                            </div>
                          ) : null}
                        </div>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </Group>
    </div>
  );
}

// ============================================================================
// 5. Desktop Control MCP Server Panel (Freefall `mcp_server.py` parity)
// ============================================================================

export function McpServerGroup({ snap }: { snap: DesktopCompanionSnapshot }) {
  const status = snap.mcpStatus;
  const [portDraft, setPortDraft] = useState(String(status?.port ?? 47719));
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (status?.port) setPortDraft(String(status.port));
  }, [status?.port]);

  const handleToggle = async () => {
    if (busy) return;
    setBusy(true);
    try {
      if (status?.running) {
        const res = await desktopCompanion.stopMcpServer();
        if (res.ok) toast.success("桌面控制 MCP 服务已停止", { showTimestamp: false });
        else toast.error("停止失败", { description: res.error, showTimestamp: false });
      } else {
        const parsed = Number.parseInt(portDraft, 10);
        const port = Number.isFinite(parsed) && parsed >= 1024 && parsed <= 65535 ? parsed : 47719;
        const res = await desktopCompanion.startMcpServer(port);
        if (res.ok) {
          toast.success("桌面控制 MCP 服务已启动", {
            description: `http://127.0.0.1:${port}/mcp`,
            showTimestamp: false,
          });
        } else {
          toast.error("启动失败", { description: res.error, showTimestamp: false });
        }
      }
    } finally {
      setBusy(false);
    }
  };

  const handleCopySnippet = async () => {
    if (!status?.configSnippet) return;
    const ok = await copyText(status.configSnippet);
    if (ok) {
      toast.success("已复制 MCP 客户端配置（Claude Code / Codex / Cursor）", {
        showTimestamp: false,
      });
    } else {
      toast.error("复制失败", { showTimestamp: false });
    }
  };

  return (
    <Group
      title="桌面控制 MCP 服务（127.0.0.1 Streamable HTTP）"
      description="与 Freefall 完全同构的 9 工具桌面控制 MCP 服务器，仅监听本机回环并强制 Bearer Token 鉴权，可供 Claude Code / Codex / Cursor 安全驱动桌面。"
      action={
        <div className="flex items-center gap-2">
          <SecondaryButton onClick={() => void desktopCompanion.refreshMcpStatus()}>
            <RefreshCw className="size-3.5" strokeWidth={1.75} />
            刷新
          </SecondaryButton>
          {status?.running ? (
            <SecondaryButton danger onClick={() => void handleToggle()} disabled={busy}>
              <Square className="size-3.5" strokeWidth={1.75} />
              停止服务
            </SecondaryButton>
          ) : (
            <PrimaryButton onClick={() => void handleToggle()} disabled={busy}>
              <Terminal className="size-3.5" strokeWidth={1.75} />
              启动 MCP
            </PrimaryButton>
          )}
        </div>
      }
    >
      <Row
        label="监听端口与状态"
        description={
          status?.running
            ? `运行中：${status.url} · Token 存储于 ~/.orbit/mcp-token (0600)`
            : "默认绑定 127.0.0.1:47719，不暴露到局域网。"
        }
      >
        <div className="flex items-center gap-2">
          <Input
            value={portDraft}
            onChange={(e) => setPortDraft(e.target.value.replace(/[^0-9]/g, ""))}
            disabled={Boolean(status?.running)}
            className="w-24 font-mono"
            aria-label="MCP 监听端口"
          />
          <span className="inline-flex items-center gap-1.5 text-2xs font-medium text-ink-2">
            <span
              className={`size-1.5 rounded-full ${status?.running ? "bg-positive" : "bg-ink-3/50"}`}
            />
            {status?.running ? "运行中" : "已停止"}
          </span>
        </div>
      </Row>

      {status?.tools?.length ? (
        <div className="border-t border-line px-4 py-3 space-y-2">
          <div className="flex items-center justify-between gap-2">
            <span className="text-2xs font-medium text-ink-3">
              已暴露工具（{status.tools.length} 个 · 全部经过安全门控）
            </span>
            <SecondaryButton onClick={() => void handleCopySnippet()}>
              <Copy className="size-3.5" strokeWidth={1.75} />
              复制客户端配置 JSON
            </SecondaryButton>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {status.tools.map((tool) => (
              <span
                key={tool}
                className="rounded border border-line bg-fill px-2 py-0.5 font-mono text-[10px] text-ink-2"
              >
                {tool}
              </span>
            ))}
          </div>
        </div>
      ) : (
        <Notice>启动后将自动生成 `~/.orbit/mcp-token` 与即用 JSON 配置，支持 Claude Code / Codex / Cursor。</Notice>
      )}
    </Group>
  );
}
