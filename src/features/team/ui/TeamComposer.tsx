import { memo, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { ListPlus, Paperclip, Send, Square, Users } from "lucide-react";
import { open } from "@tauri-apps/plugin-dialog";
import { report } from "../../../lib/rpc";
import { extractMentionedMembers, routeTeamUserMessage } from "../model/routing";
import type { TeamMember, TeamRoom } from "../model/types";
import {
  confirmOrCreateTeamTask,
  sendTeamUserMessage,
  stopTeamMemberReply,
} from "../teamRuntime";
import { memberTelemetryKey, useTeamStore } from "../teamStore";
import { AgentFace } from "./AgentFace";

export const TeamComposer = memo(function TeamComposer({
  room,
  members,
}: {
  room: TeamRoom;
  members: readonly TeamMember[];
}) {
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [mentionOpen, setMentionOpen] = useState(false);
  const [mentionQuery, setMentionQuery] = useState("");
  const [mentionIndex, setMentionIndex] = useState(0);
  const [quickTaskOpen, setQuickTaskOpen] = useState(false);
  const [quickTitle, setQuickTitle] = useState("");
  const [quickGoal, setQuickGoal] = useState("");
  const [quickAssignee, setQuickAssignee] = useState("");
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const liveTelemetry = useTeamStore((s) => s.liveTelemetry);

  const roomMembers = useMemo(
    () =>
      room.participants
        .map((p) => members.find((m) => m.id === p.memberId))
        .filter((m): m is TeamMember => Boolean(m)),
    [room.participants, members],
  );

  const steward = useMemo(
    () => roomMembers.find((m) => m.id === room.stewardMemberId) ?? null,
    [roomMembers, room.stewardMemberId],
  );

  const inlineMentions = useMemo(
    () => extractMentionedMembers(text, roomMembers),
    [text, roomMembers],
  );

  const routing = useMemo(
    () =>
      routeTeamUserMessage({
        kind: room.kind,
        participantIds: room.participants.map((p) => p.memberId),
        stewardMemberId: room.stewardMemberId,
        mentionedIds: inlineMentions,
      }),
    [room.kind, room.participants, room.stewardMemberId, inlineMentions],
  );

  const targetMembers = useMemo(
    () =>
      routing.targets
        .map((id) => roomMembers.find((m) => m.id === id))
        .filter((m): m is TeamMember => Boolean(m)),
    [routing.targets, roomMembers],
  );

  const workingTargets = useMemo(
    () =>
      targetMembers.filter(
        (m) => liveTelemetry[memberTelemetryKey(room.id, m.id)]?.chatStatus === "working",
      ),
    [targetMembers, liveTelemetry, room.id],
  );

  const filteredCandidates = useMemo(() => {
    const q = mentionQuery.trim().toLowerCase();
    if (!q) return roomMembers;
    return roomMembers.filter(
      (m) =>
        m.name.toLowerCase().includes(q) ||
        m.roleTitle.toLowerCase().includes(q),
    );
  }, [roomMembers, mentionQuery]);

  const updateDraft = (next: string, caretPos?: number) => {
    setText(next);
    const pos = caretPos ?? next.length;
    const before = next.slice(0, pos);
    const match = before.match(/(?:^|\s)@([^\s@]*)$/);
    if (match) {
      setMentionQuery(match[1] ?? "");
      setMentionOpen(true);
      setMentionIndex(0);
    } else {
      setMentionOpen(false);
    }
  };

  const insertMemberMention = (memberName: string) => {
    const el = textareaRef.current;
    const pos = el?.selectionStart ?? text.length;
    const before = text.slice(0, pos);
    const after = text.slice(pos);
    const replacedBefore = before.replace(/(?:^|(\s))@([^\s@]*)$/, `$1@${memberName} `);
    const next =
      replacedBefore !== before
        ? `${replacedBefore}${after}`
        : `${text}${text && !/\s$/.test(text) ? " " : ""}@${memberName} `;
    setText(next);
    setMentionOpen(false);
    requestAnimationFrame(() => {
      el?.focus();
    });
  };

  const insertEveryone = () => {
    const tags = roomMembers.map((m) => `@${m.name}`).join(" ");
    setText((prev) => `${tags} ${prev.trim()}`.trimStart());
    setMentionOpen(false);
    requestAnimationFrame(() => textareaRef.current?.focus());
  };

  const attachFileFromDisk = async () => {
    try {
      const picked = await open({ multiple: true, directory: false, title: "引用文件到团队对话" });
      if (!picked) return;
      const list = Array.isArray(picked) ? picked : [picked];
      if (!list.length) return;
      const refs = list.map((p) => `\`${p}\``).join(" ");
      setText((prev) => `${prev}${prev && !/\s$/.test(prev) ? " " : ""}${refs} `);
      textareaRef.current?.focus();
    } catch (err) {
      report(err);
    }
  };

  const handleSubmit = async (altKey = false) => {
    const clean = text.trim();
    if (!clean || sending) return;
    setSending(true);
    setText("");
    setMentionOpen(false);
    try {
      await sendTeamUserMessage({
        roomId: room.id,
        text: clean,
        steerIfBusy: !altKey,
      });
    } catch (err) {
      setText(clean);
      report(err);
    } finally {
      setSending(false);
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (mentionOpen && filteredCandidates.length > 0) {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        setMentionIndex((i) => (i + 1) % filteredCandidates.length);
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        setMentionIndex((i) => (i - 1 + filteredCandidates.length) % filteredCandidates.length);
        return;
      }
      if (event.key === "Enter" || event.key === "Tab") {
        event.preventDefault();
        const picked = filteredCandidates[mentionIndex] ?? filteredCandidates[0];
        if (picked) insertMemberMention(picked.name);
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        setMentionOpen(false);
        return;
      }
    }

    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      void handleSubmit(event.altKey);
    }
  };

  const handleQuickTaskCreate = async () => {
    const title = quickTitle.trim();
    if (!title) return;
    const executors = roomMembers.filter((m) => m.systemRole !== "captain");
    const assigneeId = quickAssignee || executors[0]?.id;
    if (!assigneeId) return;
    try {
      await confirmOrCreateTeamTask({
        projectCwd: room.projectCwd,
        roomId: room.id,
        title,
        description: quickGoal.trim() || title,
        assigneeMemberId: assigneeId,
        workspaceMode: "worktree",
      });
      setQuickTitle("");
      setQuickGoal("");
      setQuickTaskOpen(false);
    } catch (err) {
      report(err);
    }
  };

  const primaryTargetLabel =
    targetMembers.length > 0
      ? targetMembers
          .map((m) => (m.id === steward?.id && routing.reason === "steward" ? `${m.name}（群主理人）` : m.name))
          .join("、")
      : "未指定成员";

  const placeholderName = targetMembers[0]?.name ?? steward?.name ?? "成员";

  return (
    <div className="relative mx-auto w-full max-w-4xl px-5 pb-4 pt-2">
      {/* `@` 成员选择浮层 */}
      {mentionOpen ? (
        <div className="absolute bottom-full left-5 z-30 mb-1.5 w-72 overflow-hidden rounded-[10px] border border-[var(--team-border-strong)] bg-[var(--team-canvas)] shadow-lg">
          <div className="flex items-center justify-between border-b border-[var(--team-border)] px-3 py-1.5 text-[11px] text-[var(--team-faint)]">
            <span>指定唤醒团队成员</span>
            <button
              type="button"
              onClick={insertEveryone}
              className="text-[var(--team-blue)] hover:underline"
            >
              @全体成员
            </button>
          </div>
          <div className="max-h-56 overflow-y-auto p-1">
            {filteredCandidates.map((candidate, idx) => {
              const tele = liveTelemetry[memberTelemetryKey(room.id, candidate.id)];
              const working = tele?.chatStatus === "working";
              return (
                <button
                  key={candidate.id}
                  type="button"
                  onMouseEnter={() => setMentionIndex(idx)}
                  onClick={() => insertMemberMention(candidate.name)}
                  className={`flex w-full items-center justify-between gap-2 rounded-[6px] px-2.5 py-1.5 text-left text-[12.5px] ${
                    idx === mentionIndex ? "bg-[var(--team-selected)]" : "hover:bg-[var(--team-hover)]"
                  }`}
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <AgentFace seed={candidate.avatarSeed} size={20} working={working} />
                    <span className="truncate font-medium text-[var(--team-ink)]">
                      {candidate.name}
                    </span>
                    {candidate.id === room.stewardMemberId ? (
                      <span className="rounded-[4px] bg-[var(--team-chip)] px-1 py-0.2 text-[10.5px] text-[var(--team-muted)]">
                        主理人
                      </span>
                    ) : null}
                  </div>
                  <span
                    className="shrink-0 text-[11px]"
                    style={{
                      color: working ? "var(--team-blue)" : "var(--team-faint)",
                    }}
                  >
                    {working ? "工作中" : "空闲"}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      ) : null}

      {/* 快速直接派发 Worktree 任务小面板 */}
      {quickTaskOpen ? (
        <div className="mb-2 rounded-[10px] border border-[var(--team-border-strong)] bg-[var(--team-canvas)] p-3 shadow-sm">
          <div className="mb-2 flex items-center justify-between text-[12px] font-medium text-[var(--team-ink)]">
            <span>直接派发独立 Worktree 后台任务</span>
            <button
              type="button"
              onClick={() => setQuickTaskOpen(false)}
              className="text-[var(--team-faint)] hover:text-[var(--team-ink)]"
            >
              取消
            </button>
          </div>
          <div className="flex flex-col gap-2">
            <input
              value={quickTitle}
              onChange={(e) => setQuickTitle(e.target.value)}
              placeholder="任务标题（如：解冲突并合并 stacked PR #1322 与 #1323）"
              className="h-8 rounded-[6px] border border-[var(--team-border)] bg-transparent px-2.5 text-[12.5px] text-[var(--team-ink)] outline-none focus:border-[var(--team-border-strong)]"
            />
            <textarea
              value={quickGoal}
              onChange={(e) => setQuickGoal(e.target.value)}
              rows={2}
              placeholder="任务具体要求与验收标准…"
              className="resize-none rounded-[6px] border border-[var(--team-border)] bg-transparent p-2.5 text-[12.5px] text-[var(--team-ink)] outline-none focus:border-[var(--team-border-strong)]"
            />
            <div className="flex items-center justify-between gap-2">
              <select
                value={quickAssignee || roomMembers.find((m) => m.systemRole !== "captain")?.id || ""}
                onChange={(e) => setQuickAssignee(e.target.value)}
                className="h-7 rounded-[6px] border border-[var(--team-border)] bg-[var(--team-sidebar)] px-2 text-[12px] text-[var(--team-ink)] outline-none"
              >
                {roomMembers
                  .filter((m) => m.systemRole !== "captain")
                  .map((m) => (
                    <option key={m.id} value={m.id}>
                      指派给：{m.name}（worktree）
                    </option>
                  ))}
              </select>
              <button
                type="button"
                onClick={() => void handleQuickTaskCreate()}
                disabled={!quickTitle.trim()}
                className="rounded-[6px] bg-[var(--team-primary-btn)] px-3 py-1 text-[12px] font-medium text-[var(--team-primary-btn-ink)] disabled:opacity-40"
              >
                立即派发
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {/* 主输入框外壳 (瑞士极简 1px 细线白卡) */}
      <div className="overflow-hidden rounded-[12px] border border-[var(--team-border)] bg-[var(--team-canvas)] transition-colors focus-within:border-[var(--team-border-strong)]">
        {/* 顶部唤醒路由状态条 (1:1 复刻截图: ■ 发送后将唤醒 Neon（群主理人）· 输入 @ 指定成员) */}
        <div className="flex items-center justify-between gap-2 border-b border-[var(--team-border)] bg-[var(--team-sidebar)] px-3.5 py-1.5 text-[12px] text-[var(--team-muted)]">
          <div className="flex min-w-0 items-center gap-2">
            <span
              className="inline-block size-[6px] shrink-0 rounded-[1.5px]"
              style={{
                backgroundColor:
                  routing.targets.length === 0
                    ? "var(--team-amber)"
                    : routing.reason === "mention"
                      ? "var(--team-blue)"
                      : "var(--team-green)",
              }}
            />
            <span className="truncate">
              {routing.targets.length > 0 ? (
                <>
                  发送后将唤醒{" "}
                  <strong className="font-semibold text-[var(--team-ink)]">
                    {primaryTargetLabel}
                  </strong>
                  {workingTargets.length > 0 ? "（工作中 · 发送将实时引导）" : ""}
                  {room.kind === "group" ? " · 输入 @ 指定成员" : ""}
                </>
              ) : (
                "当前未指定主理人 · 输入 @ 指定唤醒成员"
              )}
            </span>
          </div>

          {workingTargets.length > 0 ? (
            <button
              type="button"
              onClick={() => {
                for (const m of workingTargets) void stopTeamMemberReply(room.id, m.id);
              }}
              className="inline-flex shrink-0 items-center gap-1 rounded-[5px] border border-[var(--team-border)] bg-[var(--team-canvas)] px-2 py-0.5 text-[11px] text-[var(--team-ink)] hover:border-[var(--team-border-strong)]"
            >
              <Square className="size-2.5 fill-current" />
              <span>停止 {workingTargets[0]!.name}</span>
            </button>
          ) : null}
        </div>

        {/* 输入区 */}
        <textarea
          ref={textareaRef}
          value={text}
          rows={2}
          onChange={(e) => updateDraft(e.target.value, e.target.selectionStart ?? undefined)}
          onKeyDown={handleKeyDown}
          placeholder={`发消息给 ${placeholderName}，或输入 @ 指定其他成员…`}
          className="block max-h-44 min-h-[58px] w-full resize-none bg-transparent px-3.5 py-2.5 text-[13.5px] leading-relaxed text-[var(--team-ink)] placeholder:text-[var(--team-faint)] outline-none"
        />

        {/* 底部工具条 */}
        <div className="flex items-center justify-between px-3 pb-2.5 pt-0.5">
          <div className="flex items-center gap-1">
            <button
              type="button"
              title="插入本地文件引用"
              onClick={() => void attachFileFromDisk()}
              className="grid size-7 place-items-center rounded-[6px] text-[var(--team-muted)] transition-colors hover:bg-[var(--team-hover)] hover:text-[var(--team-ink)]"
            >
              <Paperclip className="size-3.5" strokeWidth={1.75} />
            </button>
            <button
              type="button"
              title="选择 @ 唤醒成员"
              onClick={() => {
                setMentionQuery("");
                setMentionOpen((v) => !v);
                textareaRef.current?.focus();
              }}
              className="grid size-7 place-items-center rounded-[6px] text-[var(--team-muted)] transition-colors hover:bg-[var(--team-hover)] hover:text-[var(--team-ink)]"
            >
              <Users className="size-3.5" strokeWidth={1.75} />
            </button>
            {room.kind === "group" ? (
              <button
                type="button"
                title="直接派发 Worktree 任务"
                onClick={() => setQuickTaskOpen((v) => !v)}
                className="grid size-7 place-items-center rounded-[6px] text-[var(--team-muted)] transition-colors hover:bg-[var(--team-hover)] hover:text-[var(--team-ink)]"
              >
                <ListPlus className="size-3.5" strokeWidth={1.75} />
              </button>
            ) : null}
          </div>

          <div className="flex items-center gap-2.5">
            <span className="hidden text-[11.5px] text-[var(--team-faint)] sm:inline">
              ↵ 发送
            </span>
            <button
              type="button"
              disabled={!text.trim() || sending}
              onClick={() => void handleSubmit(false)}
              className="inline-flex h-8 items-center gap-1.5 rounded-[7px] bg-[var(--team-primary-btn)] px-3.5 text-[12.5px] font-medium text-[var(--team-primary-btn-ink)] transition-opacity hover:opacity-90 disabled:opacity-35"
            >
              <Send className="size-3.5" strokeWidth={1.9} />
              <span>发送</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
});
