import { memo, useState } from "react";
import {
  CheckCircle2,
  ExternalLink,
  GitBranch,
  Send,
  Sparkles,
  Square,
  X,
} from "lucide-react";
import { Markdown } from "../../../components/Markdown";
import { report } from "../../../lib/rpc";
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

export const TeamInspectModal = memo(function TeamInspectModal() {
  const target = useTeamStore((s) => s.inspectTarget);
  const rooms = useTeamStore((s) => s.rooms);
  const members = useTeamStore((s) => s.members);
  const tasks = useTeamStore((s) => s.tasks);
  const timelines = useTeamStore((s) => s.timelines);
  const liveTelemetry = useTeamStore((s) => s.liveTelemetry);
  const taskTelemetry = useTeamStore((s) => s.taskTelemetry);
  const tabs = useWorkspaceTabs();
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
      <div
        onClick={close}
        className="fixed inset-0 z-50 flex items-center justify-end bg-black/25 backdrop-blur-[1px]"
      >
        <div
          onClick={(e) => e.stopPropagation()}
          className="flex h-full w-full max-w-xl flex-col border-l border-[var(--team-border)] bg-[var(--team-canvas)] text-[var(--team-ink)] shadow-2xl"
        >
          {/* Header */}
          <div className="flex items-center justify-between gap-3 border-b border-[var(--team-border)] px-5 py-3.5">
            <div className="flex min-w-0 items-center gap-2">
              <span className="team-tabular font-mono text-[13px] text-[var(--team-faint)]">
                任务 #{task.number}
              </span>
              {task.branch ? (
                <span className="inline-flex items-center gap-1 rounded-[5px] bg-[var(--team-chip)] px-2 py-0.5 font-mono text-[11.5px] text-[var(--team-muted)]">
                  <GitBranch className="size-3" />
                  <span>{task.branch}</span>
                </span>
              ) : null}
              {runTele?.tokensPerSec != null ? (
                <span className="team-tabular text-[12px] font-medium text-[var(--team-blue)]">
                  {runTele.tokensPerSec} t/s
                </span>
              ) : null}
            </div>

            <div className="flex items-center gap-1.5">
              {task.taskSessionPath ? (
                <button
                  type="button"
                  onClick={() => {
                    close();
                    void tabs.openSession({ path: task.taskSessionPath! }).catch(report);
                  }}
                  className="inline-flex items-center gap-1 rounded-[6px] border border-[var(--team-border)] px-2.5 py-1 text-[12px] text-[var(--team-muted)] hover:border-[var(--team-border-strong)] hover:text-[var(--team-ink)]"
                >
                  <ExternalLink className="size-3" />
                  <span>打开 Worktree 会话</span>
                </button>
              ) : null}
              <button
                type="button"
                onClick={close}
                className="grid size-7 place-items-center rounded-[6px] text-[var(--team-muted)] hover:bg-[var(--team-hover)] hover:text-[var(--team-ink)]"
              >
                <X className="size-4" />
              </button>
            </div>
          </div>

          {/* Body */}
          <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-5">
            <div>
              <h2 className="text-[16px] font-semibold leading-snug">{task.title}</h2>
              <div className="mt-2 flex flex-wrap items-center gap-2 text-[12px] text-[var(--team-muted)]">
                {assignee ? (
                  <span className="inline-flex items-center gap-1.5">
                    <AgentFace seed={assignee.avatarSeed} size={18} working={running} />
                    <span>执行人：{assignee.name}</span>
                  </span>
                ) : null}
                <span>· 模式：{task.workspaceMode}</span>
                {runTele?.phase ? (
                  <span className="text-[var(--team-blue)]">· {runTele.phase}</span>
                ) : null}
              </div>
            </div>

            <div className="rounded-[10px] border border-[var(--team-border)] bg-[var(--team-sidebar)] p-3.5 text-[13px] leading-relaxed text-[var(--team-ink-secondary)]">
              <Markdown content={task.description} />
            </div>

            {task.acceptanceCriteria.length > 0 ? (
              <div>
                <h3 className="mb-1.5 text-[12px] font-semibold text-[var(--team-muted)]">
                  验收标准
                </h3>
                <ul className="flex flex-col gap-1 text-[12.5px] text-[var(--team-ink-secondary)]">
                  {task.acceptanceCriteria.map((c, idx) => (
                    <li key={idx} className="flex items-start gap-2">
                      <span className="mt-1 size-1.5 shrink-0 rounded-full bg-[var(--team-muted)]" />
                      <span>{c}</span>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}

            {task.steps.length > 0 ? (
              <div>
                <h3 className="mb-1.5 text-[12px] font-semibold text-[var(--team-muted)]">
                  执行步骤进度
                </h3>
                <div className="flex flex-col gap-1.5 rounded-[10px] border border-[var(--team-border)] bg-[var(--team-sidebar)] p-3 text-[12.5px]">
                  {task.steps.map((s) => (
                    <div key={s.id} className="flex items-center gap-2">
                      <span
                        className="font-mono"
                        style={{
                          color:
                            s.status === "completed"
                              ? "var(--team-green)"
                              : s.status === "in_progress"
                                ? "var(--team-blue)"
                                : "var(--team-faint)",
                        }}
                      >
                        {s.status === "completed" ? "✓" : s.status === "in_progress" ? "▸" : "·"}
                      </span>
                      <span>{s.title}</span>
                    </div>
                  ))}
                </div>
              </div>
            ) : null}

            {/* Comments & Delivery summaries */}
            {task.comments.length > 0 ? (
              <div className="flex flex-col gap-2.5">
                <h3 className="text-[12px] font-semibold text-[var(--team-muted)]">
                  执行记录与评论
                </h3>
                {task.comments.map((c) => {
                  const m = c.memberId ? members.find((item) => item.id === c.memberId) : null;
                  return (
                    <div
                      key={c.id}
                      className="rounded-[10px] border border-[var(--team-border)] bg-[var(--team-canvas)] p-3 text-[13px]"
                    >
                      <div className="mb-1.5 flex items-center gap-2 text-[12px] font-medium text-[var(--team-ink)]">
                        {m ? <AgentFace seed={m.avatarSeed} size={18} /> : null}
                        <span>{c.authorKind === "user" ? "你" : (m?.name ?? "成员")}</span>
                      </div>
                      <Markdown content={c.text} />
                    </div>
                  );
                })}
              </div>
            ) : null}
          </div>

          {/* Footer Controls + Continuation Comment Input */}
          <div className="border-t border-[var(--team-border)] bg-[var(--team-sidebar)] p-3.5">
            <div className="mb-2.5 flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                {running ? (
                  <button
                    type="button"
                    onClick={() => void stopTeamTaskRun(task.id)}
                    className="inline-flex items-center gap-1 rounded-[6px] border border-[var(--team-border-strong)] bg-[var(--team-canvas)] px-2.5 py-1 text-[12px] text-[var(--team-red)]"
                  >
                    <Square className="size-3 fill-current" />
                    <span>停止当前运行</span>
                  </button>
                ) : null}
              </div>

              {task.status !== "done" ? (
                <button
                  type="button"
                  onClick={() => void setTeamTaskStatus(task.id, "done")}
                  className="inline-flex items-center gap-1 rounded-[6px] bg-[var(--team-primary-btn)] px-3 py-1 text-[12px] font-medium text-[var(--team-primary-btn-ink)]"
                >
                  <CheckCircle2 className="size-3.5" />
                  <span>验收通过并结项</span>
                </button>
              ) : null}
            </div>

            <div className="flex items-center gap-2">
              <input
                value={commentText}
                onChange={(e) => setCommentText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    void submitComment();
                  }
                }}
                placeholder={
                  running
                    ? "输入评论将实时引导（Steer）正在运行的后台会话…"
                    : "追加修改意见，将唤醒原 Worktree 会话继续执行…"
                }
                className="h-9 flex-1 rounded-[8px] border border-[var(--team-border)] bg-[var(--team-canvas)] px-3 text-[12.5px] text-[var(--team-ink)] outline-none focus:border-[var(--team-border-strong)]"
              />
              <button
                type="button"
                disabled={!commentText.trim() || submitting}
                onClick={() => void submitComment()}
                className="inline-flex h-9 items-center gap-1 rounded-[8px] bg-[var(--team-primary-btn)] px-3 text-[12px] font-medium text-[var(--team-primary-btn-ink)] disabled:opacity-40"
              >
                <Send className="size-3.5" />
                <span>发送</span>
              </button>
            </div>
          </div>
        </div>
      </div>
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
      (e) => e.memberId === member.id && (e.kind === "reply" || e.kind === "mention"),
    );

    return (
      <div
        onClick={close}
        className="fixed inset-0 z-50 flex items-center justify-end bg-black/25 backdrop-blur-[1px]"
      >
        <div
          onClick={(e) => e.stopPropagation()}
          className="flex h-full w-full max-w-lg flex-col border-l border-[var(--team-border)] bg-[var(--team-canvas)] text-[var(--team-ink)] shadow-2xl"
        >
          <div className="flex items-center justify-between border-b border-[var(--team-border)] px-5 py-3.5">
            <div className="flex items-center gap-3">
              <ContextRing fraction={ctxFraction} size={40} compacting={tele?.compacting}>
                <AgentFace seed={member.avatarSeed} size={28} />
              </ContextRing>
              <div>
                <div className="flex items-center gap-2">
                  <span className="text-[15px] font-semibold">{member.name}</span>
                  {room.stewardMemberId === member.id ? (
                    <span className="rounded-[4px] bg-[var(--team-chip)] px-1.5 py-0.5 text-[11px] text-[var(--team-muted)]">
                      群主理人
                    </span>
                  ) : null}
                </div>
                <div className="text-[12px] text-[var(--team-muted)]">
                  {member.roleTitle || "团队专职成员"} ·{" "}
                  {member.modelId ? `${member.provider ?? ""}/${member.modelId}` : "跟随默认模型"}
                </div>
              </div>
            </div>

            <button
              type="button"
              onClick={close}
              className="grid size-7 place-items-center rounded-[6px] text-[var(--team-muted)] hover:bg-[var(--team-hover)] hover:text-[var(--team-ink)]"
            >
              <X className="size-4" />
            </button>
          </div>

          <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-5">
            {/* Context Window Card */}
            <div className="rounded-[10px] border border-[var(--team-border)] bg-[var(--team-sidebar)] p-3.5">
              <div className="flex items-center justify-between">
                <span className="text-[12.5px] font-medium">独立上下文窗口（Context）</span>
                <span className="team-tabular text-[12.5px] font-semibold text-[var(--team-blue)]">
                  {ctxFraction != null ? `${Math.round(ctxFraction * 100)}%` : "尚未初始化"}
                </span>
              </div>
              <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-[var(--team-border)]">
                <div
                  className="h-full rounded-full bg-[var(--team-blue)] transition-all"
                  style={{ width: `${Math.round((ctxFraction ?? 0) * 100)}%` }}
                />
              </div>
              <div className="mt-3 flex items-center justify-between gap-2">
                <span className="text-[11.5px] text-[var(--team-faint)]">
                  已同步至群时间线 seq #{part?.lastSeenSeq ?? 0}
                </span>
                <div className="flex items-center gap-2">
                  {part?.piSessionPath ? (
                    <button
                      type="button"
                      onClick={() => {
                        close();
                        void tabs.openSession({ path: part.piSessionPath! }).catch(report);
                      }}
                      className="inline-flex items-center gap-1 rounded-[6px] border border-[var(--team-border)] bg-[var(--team-canvas)] px-2.5 py-1 text-[11.5px] text-[var(--team-ink)] hover:border-[var(--team-border-strong)]"
                    >
                      <ExternalLink className="size-3" />
                      <span>原始会话</span>
                    </button>
                  ) : null}
                  <button
                    type="button"
                    disabled={
                      !part?.piSessionPath ||
                      tele?.compacting ||
                      tele?.chatStatus === "working"
                    }
                    onClick={() => void compactTeamMemberContext(room.id, member.id)}
                    className="inline-flex items-center gap-1 rounded-[6px] bg-[var(--team-primary-btn)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--team-primary-btn-ink)] disabled:opacity-40"
                  >
                    <Sparkles className="size-3" />
                    <span>{tele?.compacting ? "正在压缩…" : "压缩上下文"}</span>
                  </button>
                </div>
              </div>
            </div>

            {/* Instructions */}
            <div>
              <div className="mb-1.5 flex items-center justify-between">
                <span className="text-[12px] font-semibold text-[var(--team-muted)]">
                  岗位职责指令
                </span>
                <button
                  type="button"
                  onClick={() => useTeamStore.getState().setEditingMember(member)}
                  className="text-[11.5px] text-[var(--team-blue)] hover:underline"
                >
                  编辑角色
                </button>
              </div>
              <p className="rounded-[10px] border border-[var(--team-border)] bg-[var(--team-sidebar)] p-3 text-[12.5px] leading-relaxed text-[var(--team-ink-secondary)]">
                {member.instructions || "未设置附加岗位指令"}
              </p>
            </div>

            {/* Tool execution logs across turns */}
            <div>
              <h3 className="mb-2 text-[12px] font-semibold text-[var(--team-muted)]">
                近期回合与工具调用日志（{memberReplies.length}）
              </h3>
              {memberReplies.length === 0 ? (
                <p className="text-[12px] text-[var(--team-faint)]">该成员在本群尚无发言记录。</p>
              ) : (
                <div className="flex flex-col gap-2.5">
                  {[...memberReplies].reverse().map((reply) => (
                    <div
                      key={reply.id}
                      className="rounded-[10px] border border-[var(--team-border)] p-3 text-[12.5px]"
                    >
                      <div className="mb-1 flex items-center justify-between text-[11.5px] text-[var(--team-faint)]">
                        <span>seq #{reply.seq}</span>
                        <span>
                          {reply.data.processSummary?.durationMs
                            ? `${Math.max(1, Math.round(reply.data.processSummary.durationMs / 1000))}s`
                            : reply.status}
                        </span>
                      </div>
                      {reply.data.processSummary?.tools?.length ? (
                        <div className="mb-2 flex flex-col gap-1 rounded-[6px] bg-[var(--team-sidebar)] p-2 font-mono text-[11px] text-[var(--team-muted)]">
                          {reply.data.processSummary.tools.map((tool, i) => (
                            <div key={`${tool.id}-${i}`} className="truncate">
                              ✓ {tool.name}: {tool.summary}
                            </div>
                          ))}
                        </div>
                      ) : null}
                      <p className="line-clamp-3 text-[var(--team-ink-secondary)]">
                        {reply.text}
                      </p>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    );
  }

  return null;
});
