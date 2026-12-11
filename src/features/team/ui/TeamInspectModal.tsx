import { CheckCircle2, ExternalLink } from "lucide-react";
import { memo, useEffect, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Markdown } from "../../../components/Markdown";
import { shouldSubmitComposer } from "../../../lib/composer";
import { report } from "../../../lib/rpc";
import { useSteerMode } from "../../../lib/steer-mode";
import { LAYER } from "../../../shared/lib/layers";
import {
  IconButton,
  Input,
  PrimaryButton,
  SecondaryButton,
} from "../../../shared/ui/controls";
import { GlassBackdrop } from "../../../shared/ui/GlassBackdrop";
import { GitBranch, Sparkles, Square, X } from "../../../shared/ui/icons";
import { ComposerAction } from "../../chat/ComposerPrimitives";
import { useWorkspaceTabs } from "../../shell/use-workspace-tabs";
import {
  commentOnTeamTask,
  compactTeamMemberContext,
  setTeamTaskStatus,
  stopTeamTaskRun,
} from "../teamRuntime";
import { memberTelemetryKey, useTeamStore } from "../teamStore";
import { AgentFace } from "./AgentFace";
import { ContextRing } from "./ContextRing";

function InspectDrawer({
  onClose,
  maxWidthClass,
  label,
  children,
}: {
  onClose: () => void;
  maxWidthClass: string;
  label: string;
  children: ReactNode;
}) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (
        event.key !== "Escape" ||
        event.defaultPrevented ||
        useTeamStore.getState().editingMember
      ) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      onClose();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  return createPortal(
    <div
      className="fixed inset-0 flex items-center justify-end"
      style={{ zIndex: LAYER.dialog }}
    >
      <div
        className="modal-backdrop absolute inset-0 z-0 bg-black/40"
        onMouseDown={onClose}
      />
      <div
        role="dialog"
        aria-modal="true"
        aria-label={label}
        onMouseDown={(e) => e.stopPropagation()}
        className={`relative z-[1] isolate flex h-full w-full ${maxWidthClass} flex-col overflow-hidden border-l border-line text-ink-1 shadow-2xl`}
      >
        <GlassBackdrop className="bg-background-base dark:bg-background-base/80" />
        <div className="relative z-[1] flex min-h-0 flex-1 flex-col">
          {children}
        </div>
      </div>
    </div>,
    document.body,
  );
}

export const TeamInspectModal = memo(function TeamInspectModal() {
  const target = useTeamStore((s) => s.inspectTarget);
  const rooms = useTeamStore((s) => s.rooms);
  const members = useTeamStore((s) => s.members);
  const tasks = useTeamStore((s) => s.tasks);
  const timelines = useTeamStore((s) => s.timelines);
  const liveTelemetry = useTeamStore((s) => s.liveTelemetry);
  const taskTelemetry = useTeamStore((s) => s.taskTelemetry);
  const tabs = useWorkspaceTabs();
  const steerMode = useSteerMode();
  const [commentText, setCommentText] = useState("");
  const [submitting, setSubmitting] = useState(false);

  if (!target) return null;

  const close = () => useTeamStore.getState().setInspectTarget(null);
  const room = rooms.find((r) => r.id === target.roomId);

  // Mode A: Inspecting a specific background/worktree Task (#811)
  if (target.taskId) {
    const task = tasks.find((t) => t.id === target.taskId);
    if (!task) return null;
    const assignee = members.find((m) => m.id === task.assigneeMemberId);
    const runTele = taskTelemetry[task.id];
    const running = task.status === "in_progress" && Boolean(runTele?.running);

    const submitComment = async () => {
      const clean = commentText.trim();
      if (!clean || submitting) return;
      setSubmitting(true);
      setCommentText("");
      try {
        await commentOnTeamTask(task.id, clean);
      } catch (err) {
        setCommentText(clean);
        report(err);
      } finally {
        setSubmitting(false);
      }
    };

    return (
      <InspectDrawer
        onClose={close}
        maxWidthClass="max-w-xl"
        label={`任务 #${task.number}`}
      >
        {/* Header */}
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-stroke px-4 py-3">
          <div className="flex min-w-0 items-center gap-2">
            <span className="tabular-nums font-mono text-ui text-ink-3">
              任务 #{task.number}
            </span>
            {task.branch ? (
              <span className="inline-flex items-center gap-1 rounded-keycap bg-fill px-2 py-0.5 font-mono text-2xs text-ink-2">
                <GitBranch className="size-3" strokeWidth={1.75} />
                <span>{task.branch}</span>
              </span>
            ) : null}
            {runTele?.tokensPerSec != null ? (
              <span className="tabular-nums text-xs font-medium text-accent-ink">
                {runTele.tokensPerSec} t/s
              </span>
            ) : null}
          </div>

          <div className="flex items-center gap-1.5">
            {task.taskSessionPath ? (
              <SecondaryButton
                onClick={() => {
                  close();
                  void tabs
                    .openSession({ path: task.taskSessionPath! })
                    .catch(report);
                }}
              >
                <ExternalLink className="size-3" />
                <span>打开 Worktree 会话</span>
              </SecondaryButton>
            ) : null}
            <IconButton label="关闭" onClick={close}>
              <X className="size-3.5" strokeWidth={1.75} />
            </IconButton>
          </div>
        </div>

        {/* Body */}
        <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto overscroll-none p-5">
          <div>
            <h2 className="text-base font-semibold leading-snug text-ink-1">
              {task.title}
            </h2>
            <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-ink-3">
              {assignee ? (
                <span className="inline-flex items-center gap-1.5">
                  <AgentFace
                    seed={assignee.avatarSeed}
                    size={18}
                    working={running}
                  />
                  <span>执行人：{assignee.name}</span>
                </span>
              ) : null}
              <span>· 模式：{task.workspaceMode}</span>
              {runTele?.phase ? (
                <span className="text-accent-ink">· {runTele.phase}</span>
              ) : null}
            </div>
          </div>

          <div className="rounded-card border border-line bg-fill-weak p-3.5 text-ui leading-relaxed text-ink-2">
            <Markdown content={task.description} />
          </div>

          {task.acceptanceCriteria.length > 0 ? (
            <div>
              <h3 className="mb-1.5 text-xs font-semibold text-ink-2">
                验收标准
              </h3>
              <ul className="flex flex-col gap-1 text-xs text-ink-2">
                {task.acceptanceCriteria.map((c, idx) => (
                  <li key={idx} className="flex items-start gap-2">
                    <span className="mt-1.5 size-1.5 shrink-0 rounded-full bg-ink-3" />
                    <span>{c}</span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          {task.steps.length > 0 ? (
            <div>
              <h3 className="mb-1.5 text-xs font-semibold text-ink-2">
                执行步骤进度
              </h3>
              <div className="flex flex-col gap-1.5 rounded-card border border-line bg-fill-weak p-3 text-xs">
                {task.steps.map((s) => (
                  <div key={s.id} className="flex items-center gap-2">
                    <span
                      className={`font-mono ${
                        s.status === "completed"
                          ? "text-positive"
                          : s.status === "in_progress"
                            ? "text-accent-ink"
                            : "text-ink-3"
                      }`}
                    >
                      {s.status === "completed"
                        ? "✓"
                        : s.status === "in_progress"
                          ? "▸"
                          : "·"}
                    </span>
                    <span className="text-ink-2">{s.title}</span>
                  </div>
                ))}
              </div>
            </div>
          ) : null}

          {/* Comments & Delivery summaries */}
          {task.comments.length > 0 ? (
            <div className="flex flex-col gap-2.5">
              <h3 className="text-xs font-semibold text-ink-2">
                执行记录与评论
              </h3>
              {task.comments.map((c) => {
                const m = c.memberId
                  ? members.find((item) => item.id === c.memberId)
                  : null;
                return (
                  <div
                    key={c.id}
                    className="rounded-card border border-line bg-surface-card p-3 text-ui"
                  >
                    <div className="mb-1.5 flex items-center gap-2 text-xs font-medium text-ink-1">
                      {m ? <AgentFace seed={m.avatarSeed} size={18} /> : null}
                      <span>
                        {c.authorKind === "user" ? "你" : (m?.name ?? "成员")}
                      </span>
                    </div>
                    <Markdown content={c.text} />
                  </div>
                );
              })}
            </div>
          ) : null}
        </div>

        {/* Footer Controls + Continuation Comment Input */}
        <div className="shrink-0 border-t border-stroke bg-fill-weak p-3.5">
          <div className="mb-2.5 flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              {running ? (
                <SecondaryButton
                  danger
                  onClick={() => void stopTeamTaskRun(task.id)}
                >
                  <Square className="size-2.5 fill-current" strokeWidth={0} />
                  <span>停止当前运行</span>
                </SecondaryButton>
              ) : null}
            </div>

            {task.status !== "done" ? (
              <PrimaryButton
                onClick={() => void setTeamTaskStatus(task.id, "done")}
              >
                <CheckCircle2 className="size-3.5" />
                <span>验收通过并结项</span>
              </PrimaryButton>
            ) : null}
          </div>

          <div
            data-composer-box
            className="flex items-center gap-1.5 rounded-lg border border-line bg-fill-weak p-1.5 pl-2.5 focus-within:border-line-strong"
          >
            <Input
              value={commentText}
              onChange={(e) => setCommentText(e.target.value)}
              onKeyDown={(e) => {
                if (
                  shouldSubmitComposer(
                    {
                      key: e.key,
                      shiftKey: e.shiftKey,
                      isComposing: e.nativeEvent.isComposing,
                      keyCode: e.keyCode,
                    },
                    false,
                  )
                ) {
                  e.preventDefault();
                  void submitComment();
                }
              }}
              placeholder={
                running
                  ? "输入评论将实时引导（Steer）正在运行的后台会话…"
                  : "追加修改意见，将唤醒原 Worktree 会话继续执行…"
              }
              className="h-7 flex-1 border-0 bg-transparent px-0 text-xs focus:border-0"
            />
            <ComposerAction
              busy={running}
              steerMode={steerMode}
              disabled={submitting}
              hasValue={Boolean(commentText.trim())}
              stopLabel="停止当前运行"
              onSend={() => void submitComment()}
              onStop={() => void stopTeamTaskRun(task.id)}
            />
          </div>
        </div>
      </InspectDrawer>
    );
  }

  // Mode B: Inspecting a Member's Context & Run Logs (`查看` / `日志`)
  if (target.memberId && room) {
    const member = members.find((m) => m.id === target.memberId);
    const part = room.participants.find((p) => p.memberId === target.memberId);
    if (!member) return null;
    const tele = liveTelemetry[memberTelemetryKey(room.id, member.id)];
    const ctxFraction = tele?.ctxFraction ?? part?.ctxFraction ?? null;
    const memberReplies = (timelines[room.id] ?? []).filter(
      (e) =>
        e.memberId === member.id &&
        (e.kind === "reply" || e.kind === "mention"),
    );

    return (
      <InspectDrawer
        onClose={close}
        maxWidthClass="max-w-lg"
        label={`${member.name} 上下文与运行日志`}
      >
        <div className="flex shrink-0 items-center justify-between border-b border-stroke px-4 py-3">
          <div className="flex items-center gap-3">
            <ContextRing
              fraction={ctxFraction}
              size={40}
              compacting={tele?.compacting}
            >
              <AgentFace seed={member.avatarSeed} size={28} />
            </ContextRing>
            <div>
              <div className="flex items-center gap-2">
                <span className="text-sm font-semibold text-ink-1">
                  {member.name}
                </span>
                {room.stewardMemberId === member.id ? (
                  <span className="rounded-xs bg-fill px-1.5 py-0.5 text-2xs text-ink-2">
                    群主理人
                  </span>
                ) : null}
              </div>
              <div className="text-xs text-ink-3">
                {member.roleTitle || "团队专职成员"} ·{" "}
                {member.modelId
                  ? `${member.provider ?? ""}/${member.modelId}`
                  : "跟随默认模型"}
              </div>
            </div>
          </div>

          <IconButton label="关闭" onClick={close}>
            <X className="size-3.5" strokeWidth={1.75} />
          </IconButton>
        </div>

        <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto overscroll-none p-5">
          {/* Context Window Card */}
          <div className="rounded-card border border-line bg-fill-weak p-3.5">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-ink-1">
                独立上下文窗口（Context）
              </span>
              <span className="tabular-nums text-xs font-semibold text-accent-ink">
                {ctxFraction != null
                  ? `${Math.round(ctxFraction * 100)}%`
                  : "尚未初始化"}
              </span>
            </div>
            <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-fill-strong">
              <div
                className="h-full rounded-full bg-accent transition-all"
                style={{ width: `${Math.round((ctxFraction ?? 0) * 100)}%` }}
              />
            </div>
            <div className="mt-3 flex items-center justify-between gap-2">
              <span className="tabular-nums text-2xs text-ink-3">
                已同步至群时间线 seq #{part?.lastSeenSeq ?? 0}
              </span>
              <div className="flex items-center gap-2">
                {part?.piSessionPath ? (
                  <SecondaryButton
                    onClick={() => {
                      close();
                      void tabs
                        .openSession({ path: part.piSessionPath! })
                        .catch(report);
                    }}
                  >
                    <ExternalLink className="size-3" />
                    <span>原始会话</span>
                  </SecondaryButton>
                ) : null}
                <PrimaryButton
                  disabled={
                    !part?.piSessionPath ||
                    tele?.compacting ||
                    tele?.chatStatus === "working"
                  }
                  onClick={() =>
                    void compactTeamMemberContext(room.id, member.id)
                  }
                >
                  <Sparkles className="size-3" strokeWidth={1.75} />
                  <span>{tele?.compacting ? "正在压缩…" : "压缩上下文"}</span>
                </PrimaryButton>
              </div>
            </div>
          </div>

          {/* Instructions */}
          <div>
            <div className="mb-1.5 flex items-center justify-between">
              <span className="text-xs font-semibold text-ink-2">
                岗位职责指令
              </span>
              <button
                type="button"
                onClick={() =>
                  useTeamStore.getState().setEditingMember(member)
                }
                className="text-2xs text-accent-ink hover:underline"
              >
                编辑角色
              </button>
            </div>
            <p className="rounded-card border border-line bg-fill-weak p-3 text-xs leading-relaxed text-ink-2">
              {member.instructions || "未设置附加岗位指令"}
            </p>
          </div>

          {/* Tool execution logs across turns */}
          <div>
            <h3 className="mb-2 text-xs font-semibold text-ink-2">
              近期回合与工具调用日志（{memberReplies.length}）
            </h3>
            {memberReplies.length === 0 ? (
              <p className="text-xs text-ink-3">该成员在本群尚无发言记录。</p>
            ) : (
              <div className="flex flex-col gap-2.5">
                {[...memberReplies].reverse().map((reply) => (
                  <div
                    key={reply.id}
                    className="rounded-card border border-line bg-surface-card p-3 text-xs"
                  >
                    <div className="mb-1 flex items-center justify-between text-2xs text-ink-3">
                      <span className="tabular-nums">seq #{reply.seq}</span>
                      <span className="tabular-nums">
                        {reply.data.processSummary?.durationMs
                          ? `${Math.max(1, Math.round(reply.data.processSummary.durationMs / 1000))}s`
                          : reply.status}
                      </span>
                    </div>
                    {reply.data.processSummary?.tools?.length ? (
                      <div className="mb-2 flex flex-col gap-1 rounded-sm bg-fill-weak p-2 font-mono text-2xs text-ink-2">
                        {reply.data.processSummary.tools.map((tool, i) => (
                          <div key={`${tool.id}-${i}`} className="truncate">
                            ✓ {tool.name}: {tool.summary}
                          </div>
                        ))}
                      </div>
                    ) : null}
                    <p className="line-clamp-3 text-ink-2">{reply.text}</p>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </InspectDrawer>
    );
  }

  return null;
});
