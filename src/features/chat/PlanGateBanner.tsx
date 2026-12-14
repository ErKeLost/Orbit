import { useState } from "react";
import { report, request } from "../../lib/rpc";
import { useWorkspace } from "../../lib/store";
import { openArtifactPanel } from "../artifacts/ui/openArtifact";
import { PrimaryButton, SecondaryButton } from "../../shared/ui/controls";
import { ArrowUp, Check, File, Loader, X } from "../../shared/ui/icons";

type PlanState = {
  id: string;
  artifactId?: string;
  task: string;
  title?: string;
  summary?: string;
  files?: string[];
  checks?: string[];
  status: "exploring" | "awaiting_approval" | "approved" | "cancelled";
  updatedAt: number;
};

function parsePlan(raw: string | undefined): PlanState | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<PlanState>;
    if (typeof parsed.id !== "string" || typeof parsed.status !== "string") return null;
    if (!["exploring", "awaiting_approval", "approved", "cancelled"].includes(parsed.status)) return null;
    return parsed as PlanState;
  } catch {
    return null;
  }
}

/**
 * `/plan` 规划与审批门：
 * 与 Orbit 输入框共用 `bg-fill-weak` + `border-line` 暖色玻璃材质和 `px-1.5` 对齐线。
 */
export function PlanGateBanner() {
  const raw = useWorkspace((state) => state.statuses["gui-plan"]);
  const connectionId = useWorkspace((state) => state.connectionId);
  const plan = parsePlan(raw);
  const [feedback, setFeedback] = useState("");
  const [busy, setBusy] = useState(false);

  if (!plan || plan.status === "cancelled") return null;

  const approve = async () => {
    if (!connectionId || busy) return;
    setBusy(true);
    try {
      await request({ type: "prompt", message: "/gui-plan-approve" }, 30_000, connectionId);
    } catch (err) {
      report(err);
    } finally {
      setBusy(false);
    }
  };

  const sendFeedback = async () => {
    const text = feedback.trim();
    if (!connectionId || !text || busy) return;
    setBusy(true);
    try {
      await request(
        { type: "prompt", message: `/gui-plan-feedback ${JSON.stringify({ feedback: text })}` },
        30_000,
        connectionId,
      );
      setFeedback("");
    } catch (err) {
      report(err);
    } finally {
      setBusy(false);
    }
  };

  const dismiss = () => {
    if (!connectionId) return;
    void request({ type: "prompt", message: "/gui-plan-dismiss" }, 15_000, connectionId).catch(report);
  };

  if (plan.status === "exploring" || plan.status === "approved") {
    return (
      <div className="mx-auto w-full max-w-4xl px-1.5 pb-1.5">
        <div className="flex min-h-9 items-center justify-between gap-2 rounded-lg border border-line bg-fill-weak px-3 font-sans backdrop-blur-sm">
          <div className="flex min-w-0 items-center gap-2">
            {plan.status === "exploring" ? (
              <Loader aria-hidden className="size-3.5 shrink-0 animate-spin text-accent" strokeWidth={1.75} />
            ) : (
              <Check aria-hidden className="size-3.5 shrink-0 text-positive" strokeWidth={2} />
            )}
            <span className="shrink-0 text-xs text-ink-3">
              {plan.status === "exploring" ? "只读规划" : "执行计划"}
            </span>
            <span className="min-w-0 truncate text-ui font-medium text-ink-1">
              {plan.title ?? plan.task}
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            {plan.artifactId ? (
              <button
                type="button"
                onClick={() => openArtifactPanel(plan.artifactId!)}
                className="inline-flex h-6 items-center gap-1 rounded-md px-2 text-2xs text-ink-2 transition-colors hover:bg-fill-strong hover:text-ink-1"
              >
                <File aria-hidden className="size-3" strokeWidth={1.75} />
                查看全文
              </button>
            ) : null}
            <button
              type="button"
              onClick={dismiss}
              className="h-6 rounded-md px-2 text-2xs text-ink-3 transition-colors hover:bg-fill-strong hover:text-ink-1"
              title={plan.status === "exploring" ? "退出规划模式" : "收起"}
            >
              {plan.status === "exploring" ? "退出" : "收起"}
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="mx-auto w-full max-w-4xl px-1.5 pb-1.5">
      <div
        className="flex flex-col overflow-hidden rounded-lg border border-line bg-fill-weak font-sans backdrop-blur-sm"
        role="region"
        aria-label="实现计划审批门"
      >
        <div className="flex items-center justify-between gap-2 border-b border-stroke px-3 py-2">
          <div className="flex min-w-0 items-center gap-2">
            <File aria-hidden className="size-3.5 shrink-0 text-accent" strokeWidth={1.75} />
            <span className="shrink-0 text-xs text-ink-3">计划待确认</span>
            <span className="min-w-0 truncate text-ui font-medium text-ink-1">
              {plan.title ?? plan.task}
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {plan.artifactId ? (
              <SecondaryButton onClick={() => openArtifactPanel(plan.artifactId!)}>
                打开全文
              </SecondaryButton>
            ) : null}
            <PrimaryButton disabled={busy} onClick={() => void approve()}>
              <Check aria-hidden className="size-3.5" strokeWidth={2} />
              批准并执行
            </PrimaryButton>
            <button
              type="button"
              onClick={dismiss}
              aria-label="取消计划"
              className="grid size-6 shrink-0 place-items-center rounded-md text-ink-3 transition-colors hover:bg-fill-strong hover:text-ink-1"
            >
              <X aria-hidden className="size-3.5" strokeWidth={1.75} />
            </button>
          </div>
        </div>

        <div className="space-y-2.5 px-3 py-2.5 text-xs">
          {plan.summary ? <p className="leading-relaxed text-ink-2">{plan.summary}</p> : null}
          {plan.files && plan.files.length > 0 ? (
            <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1 text-2xs">
              <span className="shrink-0 text-ink-3">涉及文件</span>
              {plan.files.slice(0, 8).map((file) => (
                <span key={file} className="font-mono text-ink-2">
                  {file}
                </span>
              ))}
              {plan.files.length > 8 ? <span className="text-ink-3">+{plan.files.length - 8}</span> : null}
            </div>
          ) : null}
          {plan.checks && plan.checks.length > 0 ? (
            <div className="space-y-0.5 text-2xs text-ink-3">
              <span className="text-ink-3">核验项</span>
              <div className="ml-1.5 border-l border-stroke pl-2.5">
                {plan.checks.slice(0, 4).map((check, i) => (
                  <div key={i} className="truncate font-mono text-ink-2">
                    {check}
                  </div>
                ))}
              </div>
            </div>
          ) : null}
        </div>

        <div className="flex items-center gap-2 border-t border-stroke px-3 py-1.5">
          <input
            type="text"
            value={feedback}
            onChange={(event) => setFeedback(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey) {
                event.preventDefault();
                void sendFeedback();
              }
            }}
            placeholder="有修改意见？输入批注让 Agent 调整后再执行…"
            disabled={busy}
            className="min-w-0 flex-1 bg-transparent py-1 text-xs text-ink-1 placeholder:text-ink-3 focus:outline-none"
          />
          <button
            type="button"
            disabled={!feedback.trim() || busy}
            onClick={() => void sendFeedback()}
            className="inline-flex h-6.5 items-center gap-1 rounded-md px-2 text-2xs font-medium text-ink-2 transition-colors hover:bg-fill-strong hover:text-ink-1 disabled:opacity-40"
          >
            <ArrowUp aria-hidden className="size-3" strokeWidth={2} />
            请求修改
          </button>
        </div>
      </div>
    </div>
  );
}
