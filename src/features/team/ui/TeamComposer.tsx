import { getCurrentWebview } from "@tauri-apps/api/webview";
import { ListPlus, Users } from "lucide-react";
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { SpeechInput } from "../../../components/ai-elements/speech-input";
import { shouldSubmitComposer } from "../../../lib/composer";
import { encodeBlobToBase64 } from "../../../lib/image-encode";
import { report } from "../../../lib/rpc";
import { useSteerMode } from "../../../lib/steer-mode";
import { useWorkspace } from "../../../lib/store";
import {
  Input,
  PrimaryButton,
  SecondaryButton,
  Select,
  TextArea,
} from "../../../shared/ui/controls";
import {
  ChevronDown,
  ImagePlus,
  Plus,
  Search,
  Square,
} from "../../../shared/ui/icons";
import { Popover } from "../../../shared/ui/Popover";
import {
  ComposerAction,
  ComposerAttachmentChip,
  ComposerBox,
  ComposerToolButton,
} from "../../chat/ComposerPrimitives";
import {
  ALT_ENTER,
  addComposerFilePaths,
  addPreparedAttachments,
  handleComposerPaste,
  pickFilesFromDisk,
  transcribeComposerRecording,
  type UpdateAttachments,
} from "../../chat/composerIO";
import {
  readComposerDraft,
  updateComposerDraft,
  useComposerDraft,
} from "../../chat/composerDrafts";
import {
  appendDraftText,
  buildPromptMessage,
  canSubmitPrompt,
  sendBehavior,
  splitAttachments,
} from "../../chat/composerModel";
import { resizeComposer } from "../../chat/composerResize";
import { WorkspaceRoots } from "../../chat/WorkspaceRoots";
import { extractMentionedMembers, routeTeamUserMessage } from "../model/routing";
import type { TeamMember, TeamRoom } from "../model/types";
import {
  confirmOrCreateTeamTask,
  sendTeamUserMessage,
  stopTeamMemberReply,
} from "../teamRuntime";
import { memberTelemetryKey, useTeamStore } from "../teamStore";
import { AgentFace } from "./AgentFace";

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Highlight `@Member` tokens inside the draft mirror using Orbit's `--color-mention` token. */
function renderMemberMentionRuns(
  text: string,
  memberNames: readonly string[],
): ReactNode {
  if (!text) return null;
  if (memberNames.length === 0) {
    return (
      <>
        {text}
        {text.endsWith("\n") ? "\n" : null}
      </>
    );
  }
  const sorted = [...memberNames]
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
  if (sorted.length === 0) {
    return (
      <>
        {text}
        {text.endsWith("\n") ? "\n" : null}
      </>
    );
  }
  const pattern = new RegExp(
    `(^|\\s)(@(?:${sorted.map(escapeRegex).join("|")}))(?=$|\\s|[，。！？、,.;:!?])`,
    "gi",
  );
  const parts: ReactNode[] = [];
  let cursor = 0;
  for (const match of text.matchAll(pattern)) {
    const index = match.index ?? 0;
    const prefix = match[1] ?? "";
    const token = match[2] ?? "";
    const tokenStart = index + prefix.length;
    if (tokenStart > cursor) {
      parts.push(text.slice(cursor, tokenStart));
    }
    parts.push(
      <span key={`${tokenStart}-${token}`} className="text-mention">
        {token}
      </span>,
    );
    cursor = tokenStart + token.length;
  }
  if (cursor < text.length) {
    parts.push(text.slice(cursor));
  }
  if (text.endsWith("\n")) {
    parts.push("\n");
  }
  return parts;
}

export const TeamComposer = memo(function TeamComposer({
  room,
  members,
  visible = true,
}: {
  room: TeamRoom;
  members: readonly TeamMember[];
  visible?: boolean;
}) {
  const composerKey = `team-room:${room.id}`;
  const text = useComposerDraft(composerKey, (draft) => draft.text);
  const attachments = useComposerDraft(
    composerKey,
    (draft) => draft.attachments,
  );
  const homeDir = useWorkspace((s) => s.homeDir);
  const runtimeTarget = useWorkspace((s) => s.runtimeTarget);
  const runtimePlatform = useWorkspace((s) => s.runtimePlatform);
  const steerMode = useSteerMode();
  const liveTelemetry = useTeamStore((s) => s.liveTelemetry);

  const [sending, setSending] = useState(false);
  const [mentionOpen, setMentionOpen] = useState(false);
  const [mentionQuery, setMentionQuery] = useState("");
  const [mentionIndex, setMentionIndex] = useState(0);
  const [plusOpen, setPlusOpen] = useState(false);
  const [targetMenuOpen, setTargetMenuOpen] = useState(false);
  const [quickTaskOpen, setQuickTaskOpen] = useState(false);
  const [quickTitle, setQuickTitle] = useState("");
  const [quickGoal, setQuickGoal] = useState("");
  const [quickAssignee, setQuickAssignee] = useState("");
  const [fileDrag, setFileDrag] = useState(false);

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const highlightRef = useRef<HTMLDivElement | null>(null);
  const boxRef = useRef<HTMLDivElement | null>(null);
  const plusRef = useRef<HTMLDivElement | null>(null);
  const targetRef = useRef<HTMLButtonElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const setText = useCallback(
    (next: string | ((prev: string) => string)) => {
      updateComposerDraft(composerKey, (draft) => ({
        ...draft,
        text: typeof next === "function" ? next(draft.text) : next,
      }));
    },
    [composerKey],
  );

  const setAttachments = useCallback<UpdateAttachments>(
    (update) => {
      updateComposerDraft(composerKey, (draft) => ({
        ...draft,
        attachments: update(draft.attachments),
      }));
    },
    [composerKey],
  );

  const addFilePaths = useCallback(
    (paths: string[]) => {
      addComposerFilePaths(setAttachments, paths);
    },
    [setAttachments],
  );

  const resize = useCallback((el: HTMLTextAreaElement | null) => {
    if (!el || el.getClientRects().length === 0) return;
    resizeComposer(el);
  }, []);

  useLayoutEffect(() => {
    resize(textareaRef.current);
  }, [text, resize]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    let laidOut = el.getClientRects().length > 0;
    const observer = new ResizeObserver(() => {
      const next = el.getClientRects().length > 0;
      const regained = next && !laidOut;
      laidOut = next;
      if (regained) resize(el);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [resize]);

  useEffect(() => {
    if (runtimeTarget !== "desktop" || !visible) return;
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    void getCurrentWebview()
      .onDragDropEvent(({ payload }) => {
        if (cancelled) return;
        if (payload.type === "leave") {
          setFileDrag(false);
          return;
        }
        const pane = boxRef.current?.closest("[data-chat-pane]");
        const scale =
          runtimePlatform === "linux" ? 1 : window.devicePixelRatio || 1;
        const { x, y } = payload.position;
        const hit = document.elementFromPoint(x / scale, y / scale);
        const over = Boolean(pane && hit?.closest("[data-chat-pane]") === pane);
        setFileDrag(over && payload.type !== "drop");
        if (over && payload.type === "drop") addFilePaths(payload.paths);
      })
      .then((dispose) => {
        if (cancelled) dispose();
        else unlisten = dispose;
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
      unlisten?.();
      setFileDrag(false);
    };
  }, [addFilePaths, runtimePlatform, runtimeTarget, visible]);

  const roomMembers = useMemo(
    () =>
      room.participants
        .map((p) => members.find((m) => m.id === p.memberId))
        .filter((m): m is TeamMember => Boolean(m)),
    [room.participants, members],
  );

  const memberNames = useMemo(
    () => roomMembers.map((m) => m.name),
    [roomMembers],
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
        (m) =>
          liveTelemetry[memberTelemetryKey(room.id, m.id)]?.chatStatus ===
          "working",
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

  const executors = useMemo(
    () => roomMembers.filter((m) => m.systemRole !== "captain"),
    [roomMembers],
  );

  const executorOptions = useMemo(
    () =>
      executors.map((m) => ({
        value: m.id,
        label: `指派给：${m.name}（worktree）`,
        description: m.roleTitle || undefined,
      })),
    [executors],
  );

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
    const current = readComposerDraft(composerKey).text;
    const pos = el?.selectionStart ?? current.length;
    const before = current.slice(0, pos);
    const after = current.slice(pos);
    const replacedBefore = before.replace(
      /(?:^|(\s))@([^\s@]*)$/,
      `$1@${memberName} `,
    );
    const next =
      replacedBefore !== before
        ? `${replacedBefore}${after}`
        : `${current}${current && !/\s$/.test(current) ? " " : ""}@${memberName} `;
    const nextCaret =
      replacedBefore !== before ? replacedBefore.length : next.length;
    setText(next);
    setMentionOpen(false);
    setTargetMenuOpen(false);
    requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(nextCaret, nextCaret);
    });
  };

  const insertEveryone = () => {
    const tags = roomMembers.map((m) => `@${m.name}`).join(" ");
    setText((prev) => `${tags} ${prev.trim()}`.trimStart());
    setMentionOpen(false);
    setTargetMenuOpen(false);
    requestAnimationFrame(() => textareaRef.current?.focus());
  };

  const onPaste = (event: ClipboardEvent<HTMLDivElement>) =>
    handleComposerPaste({
      event,
      visible,
      field: textareaRef.current,
      desktop: runtimeTarget === "desktop",
      draftKey: composerKey,
      setAttachments,
      addFilePaths,
    });

  const appendTranscript = useCallback(
    (spoken: string) => {
      if (!spoken) return;
      const current = readComposerDraft(composerKey).text;
      const next = appendDraftText(current, spoken);
      setText(next);
      requestAnimationFrame(() => {
        const el = textareaRef.current;
        el?.focus();
        el?.setSelectionRange(next.length, next.length);
      });
    },
    [composerKey, setText],
  );

  const handleSubmit = async (streamingBehavior: "steer" | "followUp") => {
    const { text: draftText, attachments: attachmentsAtSend } =
      readComposerDraft(composerKey);
    if (!canSubmitPrompt(draftText, attachmentsAtSend.length) || sending) return;
    setSending(true);
    setMentionOpen(false);
    updateComposerDraft(composerKey, () => ({ text: "", attachments: [] }));
    try {
      const { images, files, pastes } = splitAttachments(attachmentsAtSend);
      const message = buildPromptMessage(draftText.trim(), files, pastes);
      const imagePayload = await Promise.all(
        images.map(async (item) => ({
          type: "image" as const,
          data: await encodeBlobToBase64(item.blob),
          mimeType: item.mimeType,
        })),
      );
      await sendTeamUserMessage({
        roomId: room.id,
        text: message,
        steerIfBusy: streamingBehavior === "steer",
        images: imagePayload.length ? imagePayload : undefined,
      });
    } catch (err) {
      updateComposerDraft(composerKey, (draft) => ({
        text: draftText + draft.text,
        attachments: [...attachmentsAtSend, ...draft.attachments],
      }));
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
        setMentionIndex(
          (i) =>
            (i - 1 + filteredCandidates.length) % filteredCandidates.length,
        );
        return;
      }
      if (event.key === "Enter" || event.key === "Tab") {
        event.preventDefault();
        const picked =
          filteredCandidates[mentionIndex] ?? filteredCandidates[0];
        if (picked) insertMemberMention(picked.name);
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        setMentionOpen(false);
        return;
      }
    }

    if (
      shouldSubmitComposer(
        {
          key: event.key,
          shiftKey: event.shiftKey,
          isComposing: event.nativeEvent.isComposing,
          keyCode: event.keyCode,
        },
        false,
      )
    ) {
      event.preventDefault();
      void handleSubmit(sendBehavior(event.altKey, steerMode));
    }
  };

  const handleQuickTaskCreate = async () => {
    const title = quickTitle.trim();
    if (!title) return;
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
          .map((m) =>
            m.id === steward?.id && routing.reason === "steward"
              ? `${m.name}（群主理人）`
              : m.name,
          )
          .join("、")
      : "未指定成员";

  const primaryMember = targetMembers[0] ?? steward ?? roomMembers[0] ?? null;
  const placeholderName = primaryMember?.name ?? "成员";
  const hasContent = canSubmitPrompt(text, attachments.length);
  const busy = workingTargets.length > 0;
  const effectiveAssignee = quickAssignee || executors[0]?.id || "";

  const stopWorking = () => {
    for (const m of workingTargets) {
      void stopTeamMemberReply(room.id, m.id);
    }
  };

  return (
    <ComposerBox
      boxRef={boxRef}
      fileDrag={fileDrag}
      onPaste={(event) => void onPaste(event)}
      beforeBox={
        quickTaskOpen ? (
          <div className="mb-1.5 rounded-lg border border-line bg-surface-card p-3">
            <div className="mb-2 flex items-center justify-between text-xs font-medium text-ink-1">
              <span>直接派发独立 Worktree 后台任务</span>
              <SecondaryButton onClick={() => setQuickTaskOpen(false)}>
                取消
              </SecondaryButton>
            </div>
            <div className="flex flex-col gap-2">
              <Input
                value={quickTitle}
                onChange={(e) => setQuickTitle(e.target.value)}
                placeholder="任务标题（如：解冲突并合并 stacked PR #1322 与 #1323）"
              />
              <TextArea
                value={quickGoal}
                onChange={(e) => setQuickGoal(e.target.value)}
                rows={2}
                placeholder="任务具体要求与验收标准…"
                className="resize-none"
              />
              <div className="flex items-center justify-between gap-2">
                <Select
                  label="选择后台任务执行成员"
                  value={effectiveAssignee}
                  options={executorOptions}
                  onChange={setQuickAssignee}
                  className="max-w-64 flex-1"
                />
                <PrimaryButton
                  onClick={() => void handleQuickTaskCreate()}
                  disabled={!quickTitle.trim() || !effectiveAssignee}
                >
                  立即派发
                </PrimaryButton>
              </div>
            </div>
          </div>
        ) : null
      }
      palette={
        mentionOpen && !plusOpen ? (
          <div
            data-mention-picker
            className="overflow-hidden rounded-lg border border-line bg-fill backdrop-blur-xl"
          >
            <div className="flex items-center justify-between border-b border-stroke px-2.5 py-1.5 text-2xs text-ink-3">
              <span>指定唤醒团队成员</span>
              <button
                type="button"
                onMouseDown={(e) => e.preventDefault()}
                onClick={insertEveryone}
                className="text-accent-ink hover:underline"
              >
                @全体成员
              </button>
            </div>
            <div
              role="listbox"
              aria-label="团队成员"
              className="max-h-[min(240px,40vh)] overflow-y-auto overscroll-none px-1 py-1"
            >
              {filteredCandidates.length === 0 ? (
                <p className="px-3 py-2 text-xs text-ink-3">没有匹配的成员</p>
              ) : (
                filteredCandidates.map((candidate, idx) => {
                  const tele =
                    liveTelemetry[memberTelemetryKey(room.id, candidate.id)];
                  const working = tele?.chatStatus === "working";
                  const highlighted = idx === mentionIndex;
                  return (
                    <button
                      key={candidate.id}
                      type="button"
                      role="option"
                      aria-selected={highlighted}
                      onMouseDown={(e) => e.preventDefault()}
                      onMouseEnter={() => setMentionIndex(idx)}
                      onClick={() => insertMemberMention(candidate.name)}
                      className={`flex h-8 w-full items-center justify-between gap-2 rounded-md px-2 text-left text-ui leading-none ${
                        highlighted
                          ? "bg-selection text-ink-1"
                          : "text-ink-1 hover:bg-fill-strong"
                      }`}
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <AgentFace
                          seed={candidate.avatarSeed}
                          size={18}
                          working={working}
                        />
                        <span
                          className={`truncate font-medium ${highlighted ? "text-mention" : "text-ink-1"}`}
                        >
                          {candidate.name}
                        </span>
                        {candidate.id === room.stewardMemberId ? (
                          <span className="rounded-xs bg-fill px-1 py-0.5 text-2xs text-ink-2">
                            主理人
                          </span>
                        ) : null}
                      </span>
                      <span
                        className={`shrink-0 text-2xs ${
                          working ? "text-accent-ink" : "text-ink-3"
                        }`}
                      >
                        {working ? "工作中" : "空闲"}
                      </span>
                    </button>
                  );
                })
              )}
            </div>
            <div className="flex w-full items-center gap-2 border-t border-stroke px-2.5 py-2 text-left text-xs text-ink-2">
              <Search className="size-3.5 shrink-0" strokeWidth={1.75} />
              继续输入筛选成员 · ↑↓ 选择 · Enter 插入 · Esc 关闭
            </div>
          </div>
        ) : null
      }
    >
      {/* 顶部行：复用主 Composer 的 WorkspaceRoots + 分支，右侧显示当前唤醒路由 */}
      <div className="flex min-w-0 items-center gap-2.5 overflow-hidden px-3 pt-2.5">
        <WorkspaceRoots
          key={room.projectCwd}
          projectFolder={room.projectCwd}
          homeDir={homeDir}
        />
        <div className="ml-auto flex min-w-0 shrink items-center gap-1.5">
          <div className="flex h-6 min-w-0 items-center gap-1.5 rounded-md bg-fill px-2 text-xs text-ink-2">
            <span
              className={`inline-block size-1.5 shrink-0 rounded-full ${
                routing.targets.length === 0
                  ? "bg-warning"
                  : routing.reason === "mention"
                    ? "bg-accent"
                    : "bg-positive"
              }`}
            />
            <span className="min-w-0 truncate">
              {routing.targets.length > 0 ? (
                <>
                  发送后将唤醒{" "}
                  <strong className="font-medium text-ink-1">
                    {primaryTargetLabel}
                  </strong>
                  {busy ? "（工作中）" : ""}
                </>
              ) : (
                "未指定主理人"
              )}
            </span>
          </div>
          {busy && hasContent ? (
            <button
              type="button"
              onClick={stopWorking}
              className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md bg-selection px-2 text-xs text-ink-2 transition-colors hover:bg-selection-hover hover:text-ink-1"
            >
              <Square className="size-2.5 fill-current" strokeWidth={0} />
              <span>停止 {workingTargets[0]!.name}</span>
            </button>
          ) : null}
        </div>
      </div>

      {/* 附件条：直接复用主 Composer 的 ComposerAttachmentChip */}
      {attachments.length > 0 ? (
        <div className="flex flex-wrap gap-1.5 px-3 pt-2">
          {attachments.map((item) => (
            <ComposerAttachmentChip
              key={item.id}
              composerKey={composerKey}
              attachment={item}
              onRemove={() =>
                setAttachments((current) =>
                  current.filter((entry) => entry.id !== item.id),
                )
              }
            />
          ))}
        </div>
      ) : null}

      {/* 输入区：复用 .composer-highlight + .composer-field + resizeComposer */}
      <div className="relative">
        <div
          ref={highlightRef}
          aria-hidden
          className="composer-highlight pointer-events-none absolute inset-0 max-h-40 overflow-hidden whitespace-pre-wrap break-words px-3 py-3 font-sans text-sm leading-5.5 text-ink-1"
        >
          {renderMemberMentionRuns(text, memberNames)}
        </div>
        <textarea
          ref={textareaRef}
          rows={1}
          spellCheck={false}
          value={text}
          aria-label="团队消息"
          onChange={(e) =>
            updateDraft(e.target.value, e.target.selectionStart ?? undefined)
          }
          onKeyDown={handleKeyDown}
          onScroll={(e) => {
            if (!highlightRef.current) return;
            highlightRef.current.scrollTop = e.currentTarget.scrollTop;
            highlightRef.current.scrollLeft = e.currentTarget.scrollLeft;
          }}
          placeholder={
            busy
              ? steerMode
                ? `引导 ${placeholderName} 当前回复，${ALT_ENTER} 排队…`
                : `排到 ${placeholderName} 本轮结束，${ALT_ENTER} 引导…`
              : `发消息给 ${placeholderName}，输入 @ 指定其他成员…`
          }
          className="composer-field scrollbar-none relative max-h-40 w-full resize-none overflow-x-hidden whitespace-pre-wrap break-words bg-transparent px-3 py-3 font-sans text-sm leading-5.5 outline-none placeholder:overflow-hidden placeholder:text-ellipsis placeholder:whitespace-nowrap"
        />
      </div>

      {/* 底部工具栏：1:1 对齐主 Composer 的 `+` / 成员切换 / 工具按钮 / SpeechInput / ComposerAction */}
      <div className="flex items-center gap-1 px-2 pb-2">
        <div ref={plusRef} className="relative shrink-0">
          <ComposerToolButton
            label="添加文件或团队操作"
            active={plusOpen}
            onClick={() => setPlusOpen((value) => !value)}
          >
            <Plus className="size-3.5" strokeWidth={1.5} />
          </ComposerToolButton>
          {plusOpen ? (
            <Popover
              anchor={plusRef}
              side="top"
              align="start"
              width={250}
              onDismiss={() => setPlusOpen(false)}
              data-composer-plus
              className="p-1.5"
            >
              <p className="px-2 pb-1 pt-0.5 text-2xs font-medium uppercase tracking-wide text-ink-3">
                添加到消息
              </p>
              <button
                type="button"
                className="flex w-full items-start gap-2.5 rounded-lg px-2 py-2 text-left text-ink-1 hover:bg-fill-strong"
                onClick={() => {
                  setPlusOpen(false);
                  if (runtimeTarget === "desktop") {
                    void pickFilesFromDisk(addFilePaths, "添加文件到团队对话");
                    return;
                  }
                  fileInputRef.current?.click();
                }}
              >
                <ImagePlus
                  className="mt-0.5 size-3.5 shrink-0 text-ink-2"
                  strokeWidth={1.75}
                />
                <span className="min-w-0 flex-1">
                  <span className="block text-ui font-medium leading-5">
                    文件
                  </span>
                  <span className="mt-0.5 block truncate text-2xs leading-4 text-ink-3">
                    {runtimeTarget === "desktop"
                      ? "图片、文档、代码…从磁盘选择，或直接粘贴"
                      : "从磁盘选择图片，或直接粘贴截图"}
                  </span>
                </span>
              </button>
              <p className="px-2 pb-1 pt-2 text-2xs font-medium uppercase tracking-wide text-ink-3">
                团队协作
              </p>
              <button
                type="button"
                className="flex w-full items-start gap-2.5 rounded-lg px-2 py-2 text-left text-ink-1 hover:bg-fill-strong"
                onClick={() => {
                  setPlusOpen(false);
                  setMentionQuery("");
                  setMentionOpen(true);
                  textareaRef.current?.focus();
                }}
              >
                <Users
                  className="mt-0.5 size-3.5 shrink-0 text-ink-2"
                  strokeWidth={1.75}
                />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-ui font-medium leading-5">
                    @ 指定成员
                  </span>
                  <span className="mt-0.5 block truncate text-2xs leading-4 text-ink-3">
                    选择唤醒特定团队成员回复
                  </span>
                </span>
              </button>
              {room.kind === "group" ? (
                <button
                  type="button"
                  className="flex w-full items-start gap-2.5 rounded-lg px-2 py-2 text-left text-ink-1 hover:bg-fill-strong"
                  onClick={() => {
                    setPlusOpen(false);
                    setQuickTaskOpen((v) => !v);
                  }}
                >
                  <ListPlus
                    className={`mt-0.5 size-3.5 shrink-0 ${quickTaskOpen ? "text-accent" : "text-ink-2"}`}
                    strokeWidth={1.75}
                  />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-ui font-medium leading-5">
                      派发 Worktree 任务
                    </span>
                    <span className="mt-0.5 block truncate text-2xs leading-4 text-ink-3">
                      在独立工作树并行启动后台执行任务
                    </span>
                  </span>
                </button>
              ) : null}
            </Popover>
          ) : null}
        </div>
        <input
          type="file"
          multiple
          accept="image/*"
          hidden
          ref={fileInputRef}
          onChange={(event) => {
            const files = event.target.files;
            if (files) addPreparedAttachments(setAttachments, files);
            event.target.value = "";
          }}
        />

        {/* 中段：成员唤醒选择胶囊（对应主 Composer 的 ModelPicker 槽位） */}
        <div className="composer-toolbar flex min-w-0 flex-1 items-center">
          <div className="flex shrink-0 items-center gap-1">
            <button
              ref={targetRef}
              type="button"
              aria-label="选择唤醒团队成员"
              aria-expanded={targetMenuOpen}
              aria-haspopup="menu"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => setTargetMenuOpen((v) => !v)}
              className="flex h-6.5 shrink-0 items-center gap-1.5 rounded-md bg-selection px-2 text-ink-1 transition-colors hover:bg-selection-hover"
            >
              {primaryMember ? (
                <AgentFace
                  seed={primaryMember.avatarSeed}
                  size={15}
                  working={busy}
                />
              ) : null}
              <span className="max-w-36 truncate whitespace-nowrap text-2xs font-medium">
                {targetMembers.length > 1
                  ? `${targetMembers[0]!.name} 等 ${targetMembers.length} 人`
                  : (primaryMember?.name ?? "选择成员")}
              </span>
              {primaryMember?.modelId ? (
                <span className="hidden max-w-28 truncate whitespace-nowrap text-2xs text-ink-3 sm:inline">
                  {primaryMember.modelId}
                </span>
              ) : null}
              <ChevronDown
                className={`size-3 shrink-0 text-ink-3 transition-transform ${targetMenuOpen ? "rotate-180" : ""}`}
                strokeWidth={1.75}
              />
            </button>
            {targetMenuOpen ? (
              <Popover
                anchor={targetRef}
                side="top"
                align="start"
                width={260}
                onDismiss={() => setTargetMenuOpen(false)}
                role="menu"
                aria-label="团队唤醒成员"
                className="p-1.5"
              >
                <div className="flex items-center justify-between px-2 pb-1 pt-0.5 text-2xs text-ink-3">
                  <span className="font-medium uppercase tracking-wide">
                    点名唤醒成员
                  </span>
                  {roomMembers.length > 1 ? (
                    <button
                      type="button"
                      onClick={insertEveryone}
                      className="text-accent-ink hover:underline"
                    >
                      @全体成员
                    </button>
                  ) : null}
                </div>
                {roomMembers.map((member) => {
                  const tele =
                    liveTelemetry[memberTelemetryKey(room.id, member.id)];
                  const working = tele?.chatStatus === "working";
                  return (
                    <button
                      key={member.id}
                      type="button"
                      role="menuitem"
                      onClick={() => insertMemberMention(member.name)}
                      className="flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-xs text-ink-1 hover:bg-fill-strong"
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <AgentFace
                          seed={member.avatarSeed}
                          size={18}
                          working={working}
                        />
                        <span className="min-w-0">
                          <span className="block truncate font-medium">
                            @{member.name}
                          </span>
                          <span className="block truncate text-2xs text-ink-3">
                            {member.modelId
                              ? `${member.provider ? `${member.provider}/` : ""}${member.modelId}`
                              : member.roleTitle || "跟随默认模型"}
                          </span>
                        </span>
                      </span>
                      {member.id === room.stewardMemberId ? (
                        <span className="shrink-0 rounded-xs bg-fill px-1.5 py-0.5 text-2xs text-ink-2">
                          主理人
                        </span>
                      ) : null}
                    </button>
                  );
                })}
              </Popover>
            ) : null}
          </div>
        </div>

        {/* 右侧工具组：共享 ComposerToolButton + SpeechInput + ComposerAction */}
        <div className="flex shrink-0 items-center gap-1">
          <ComposerToolButton
            active={mentionOpen}
            label="选择 @ 唤醒成员"
            onClick={() => {
              setMentionQuery("");
              setMentionOpen((v) => !v);
              textareaRef.current?.focus();
            }}
          >
            <Users className="size-3.5" strokeWidth={1.75} />
          </ComposerToolButton>
          {room.kind === "group" ? (
            <ComposerToolButton
              active={quickTaskOpen}
              label="直接派发 Worktree 任务"
              onClick={() => setQuickTaskOpen((v) => !v)}
            >
              <ListPlus className="size-3.5" strokeWidth={1.75} />
            </ComposerToolButton>
          ) : null}
          <SpeechInput
            title="语音输入"
            aria-label="语音输入"
            onAudioRecorded={transcribeComposerRecording}
            onTranscriptionChange={appendTranscript}
          />
          <ComposerAction
            busy={busy}
            steerMode={steerMode}
            disabled={sending}
            hasValue={hasContent}
            stopLabel={
              workingTargets[0] ? `停止 ${workingTargets[0].name}` : "停止"
            }
            onSend={() => void handleSubmit(sendBehavior(false, steerMode))}
            onStop={stopWorking}
          />
        </div>
      </div>
    </ComposerBox>
  );
});
