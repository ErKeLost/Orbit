import { useState } from "react";
import { report, request } from "../../lib/rpc";
import { useWorkspace } from "../../lib/store";
import { openArtifactPanel } from "../artifacts/ui/openArtifact";
import { ArrowUp, Check, File, X } from "../../shared/ui/icons";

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
 * `/plan` 规划与审批门卡片：
 * 探索期显示只读保护状态；提交计划后展示待审批摘要、涉及文件、核验项，
 * 支持打开产物全文、提交修改意见或一键「批准并执行（Proceed）」。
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
      await request({ type: "prompt", message: `/gui-plan-feedback ${JSON.stringify({ feedback: text })}` }, 30_000, connectionId);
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
      <div className="mx-auto mb-1.5 flex w-full max-w-4xl items-center justify-between gap-2 rounded-xl border border-line-strong bg-surface-card px-3 py-1.5 font-sans text-xs">
        <div className="flex min-w-0 items-center gap-2">
          <span className={`inline-block size-2 shrink-0 rounded-full ${plan.status === "exploring" ? "animate-pulse bg-accent" : "bg-positive"}`} />
          <span className="shrink-0 rounded bg-accent/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-accent-ink">
            /plan
          </span>
          <span className="truncate font-medium text-ink-1">
            {plan.status === "exploring"
              ? `只读规划探索中：${plan.title ?? plan.task}`
              : `已批准计划执行中：${plan.title ?? plan.task}`}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {plan.artifactId ? (
            <button
              type="button"
              onClick={() => openArtifactPanel(plan.artifactId!)}
              className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-2xs text-ink-2 hover:bg-fill hover:text-ink-1"
            >
              <File aria-hidden className="size-3" />
              查看计划
            </button>
          ) : null}
          <button
            type="button"
            onClick={dismiss}
            className="rounded-md px-2 py-0.5 text-2xs text-ink-3 hover:bg-fill hover:text-ink-1"
            title={plan.status === "exploring" ? "退出规划模式" : "收起"}
          >
            {plan.status === "exploring" ? "退出" : "收起"}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div
      className="mx-auto mb-2 flex w-full max-w-4xl flex-col overflow-hidden rounded-xl border border-accent/50 bg-surface-card font-sans text-xs shadow-lg"
      role="region"
      aria-label="实现计划审批门"
    >
      <div className="flex items-center justify-between gap-2 border-b border-line bg-accent/5 px-3 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className="rounded bg-accent/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-accent-ink">
            PLAN REVIEW
          </span>
          <strong className="truncate text-xs text-ink-1">{plan.title ?? plan.task}</strong>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {plan.artifactId ? (
            <button
              type="button"
              onClick={() => openArtifactPanel(plan.artifactId!)}
              className="inline-flex items-center gap-1 rounded-md border border-line px-2 py-1 text-2xs text-ink-1 hover:bg-fill"
            >
              <File aria-hidden className="size-3" />
              打开全文
            </button>
          ) : null}
          <button
            type="button"
            disabled={busy}
            onClick={() => void approve()}
            className="inline-flex items-center gap-1 rounded-md bg-accent px-2.5 py-1 text-2xs font-medium text-accent-fg hover:opacity-90 disabled:opacity-40"
          >
            <Check aria-hidden className="size-3" />
            批准并执行 (Proceed)
          </button>
          <button
            type="button"
            onClick={dismiss}
            aria-label="取消计划"
            className="rounded-md p-1 text-ink-3 hover:bg-fill hover:text-ink-1"
          >
            <X aria-hidden className="size-3.5" />
          </button>
        </div>
      </div>

      <div className="space-y-2 px-3 py-2">
        {plan.summary ? <p className="text-ink-2">{plan.summary}</p> : null}
        {plan.files && plan.files.length > 0 ? (
          <div className="flex flex-wrap items-center gap-1">
            <span className="text-2xs text-ink-3">涉及文件：</span>
            {plan.files.slice(0, 8).map((file) => (
              <span key={file} className="rounded bg-fill px-1.5 py-0.5 font-mono text-[10px] text-ink-2">
                {file}
              </span>
            ))}
            {plan.files.length > 8 ? <span className="text-2xs text-ink-3">+{plan.files.length - 8}</span> : null}
          </div>
        ) : null}
        {plan.checks && plan.checks.length > 0 ? (
          <div className="space-y-0.5 text-2xs text-ink-3">
            <span className="font-medium text-ink-2">核验项：</span>
            {plan.checks.slice(0, 4).map((check, i) => (
              <div key={i} className="truncate font-mono">· {check}</div>
            ))}
          </div>
        ) : null}
      </div>

      <div className="flex items-center gap-2 border-t border-line bg-surface-raised/60 px-2.5 py-1.5">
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
          placeholder="对计划有修改意见？输入批注让 Agent 调整后再执行…"
          disabled={busy}
          className="min-w-0 flex-1 bg-transparent px-1 py-1 text-xs text-ink-1 placeholder:text-ink-3 focus:outline-none"
        />
        <button
          type="button"
          disabled={!feedback.trim() || busy}
          onClick={() => void sendFeedback()}
          className="inline-flex items-center gap-1 rounded-md border border-line-strong px-2.5 py-1 text-2xs text-ink-1 hover:bg-fill disabled:opacity-40"
        >
          <ArrowUp aria-hidden className="size-3" />
          请求修改
        </button>
      </div>
    </div>
  );
}
