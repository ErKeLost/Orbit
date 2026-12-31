import { getCurrentWebview } from "@tauri-apps/api/webview";
import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ClipboardEvent, type KeyboardEvent } from "react";
import { useWorkspace, useWorkspaceStore, workspaceStore } from "../../lib/store";
import { forkSession } from "../../lib/fork";
import { workspaceTabs } from "../shell/use-workspace-tabs";
import { useBtwStore } from "./btwStore";
import { perfMarkSend } from "../../lib/perf-log";
import { applyLocalEvent, connect, ensureSessionModes, isSessionReplacing, openWorkspaceConnection, recallQueue, report, request, sendPrompt, setBrowserUseMode, setComputerUseMode, setIntelligentUiMode, setMultiAgentMode, steerFollowUp, stop } from "../../lib/rpc";
import { nextIntelligentUiMode, resolveIntelligentUi } from "../iui/models";
import { useSessionTarget } from "../shell/use-session-target";
import { CHAT_PANE_ID, useActiveWorkspace, useShell } from "../shell/shellStore";
import { encodeBlobToBase64 } from "../../lib/image-encode";
import { shouldFocusComposer, shouldSubmitComposer } from "../../lib/composer";
import { normalizeProjectPath } from "../../lib/projects";
import { useSteerMode } from "../../lib/steer-mode";
import { useComposerSeason } from "./seasons/composerSeason";
import { seasonGust } from "./seasons/seasonBus";
import { withInboxAsk } from "../../lib/inbox-ask";
import { useMetrics } from "../../hooks/use-metrics";
import { Popover } from "../../shared/ui/Popover";
import { toast } from "../../shared/ui/toast";
import { CursorMagicSelection, DashboardSquare, Globe, ImagePlus, Sparkles, Ungroup, Plus } from "../../shared/ui/icons";
import { ADD_NOTE_TO_CHAT_EVENT, appendNoteReference, type NoteComposerCard } from "../notes/notes";
import { IUI_PROMPT_EVENT, type IuiPromptDetail } from "../iui/action";
import { ModelPicker } from "./ModelPicker";
import { MessageQueueView } from "./MessageQueueView";
import { ComposerTasks } from "./TaskList";
import { parsePlanKey, sessionPlanKey } from "./todos";
import { queuedPreviewTexts } from "../../lib/protocol/transcript";
import { ComposerPalette, type PalettePick, type PaletteRequest } from "./ComposerPalette";
import { DraftField, type DraftHandle } from "./ComposerDraftField";
import {
  ComposerAction,
  ComposerAttachmentChip,
  ComposerBox,
  ComposerToolButton,
} from "./ComposerPrimitives";
import {
  ALT_ENTER,
  addComposerFilePaths,
  addPreparedAttachments,
  handleComposerPaste,
  pickFilesFromDisk,
  transcribeComposerRecording,
  type UpdateAttachments,
} from "./composerIO";
import { moveComposerDraft, readComposerDraft, updateComposerDraft, useComposerDraft } from "./composerDrafts";
import { useComposerTokens } from "./composerTokens";
import {
  appendDraftText,
  buildPromptMessage,
  canSubmitPrompt,
  contextMeterUsage,
  hasCommand,
  historyArrowMode,
  insertPalettePick,
  previewUserMessage,
  sendBehavior,
  sessionComposerKey,
  showsOptimisticPreview,
  splitAttachments,
  suggestCommandMessage,
} from "./composerModel";
import { expandMentionLabels } from "./fileMentions";
import { ContextMeter } from "./ContextMeter";
import { stepInputHistory, inputHistoryEntries } from "./input-history";
import { loadPromptSuggestion, savePromptSuggestion, transcriptTurn } from "./promptSuggestion";
import { encodeQuotes } from "./quote";
import { ComposerQuotes } from "./QuoteCard";
import { removeQuote, setQuotes, useQuotes } from "./quoteStore";
import { userText } from "./turnModel";
import { SpeechInput } from "../../components/ai-elements/speech-input";
import { ProjectPicker } from "./ProjectPicker";
import { WorkspaceRoots } from "./WorkspaceRoots";
import { ExtensionDialog } from "../../components/panels/ExtensionDialog";
import { QUESTION_TITLE } from "../../../src-tauri/resources/question";

/**
 * Whether the caret is already parked in some other editable control — the other
 * pane's composer, the editor, the terminal's hidden textarea, a search box.
 * Those are the cases where auto-focusing would type into the wrong place.
 */
function editingSomewhereElse(field: HTMLElement | null) {
  const active = document.activeElement;
  if (!active || active === field) return false;
  if (active instanceof HTMLTextAreaElement || active instanceof HTMLInputElement || active instanceof HTMLSelectElement) return true;
  return active instanceof HTMLElement && active.isContentEditable;
}


/**
 * 把「还没有连接、并且在同一个范围」的空会话面绑到刚起出来的那条连接上。
 *
 * 不绑的话，composer 把消息送进那条新连接，而它自己那条面还在读空投影：
 * 发出的字不会出现在屏幕上（看起来就像「发不出去」）。
 */
function bindEmptySurface(paneId: string, cwd: string, connectionId: string) {
  if (!connectionId) return;
  const shell = useShell.getState();
  const same = (workspace: { cwd: string }) => normalizeProjectPath(workspace.cwd) === normalizeProjectPath(cwd);
  for (const workspace of shell.workspaces) {
    if (workspace.connectionId || !same(workspace)) continue;
    // 有多个同范围的空面时只绑当前这个，别的留给它们自己。
    if (paneId && !(paneId in workspace.sessions)) continue;
    shell.bindWorkspaceConnection(workspace.id, connectionId);
    return;
  }
}

type ComposerProps = { onSubmitted: () => void; centered?: boolean; paneId?: string; visible?: boolean };

const EMPTY_TEXTS: string[] = [];

/** A pending edit may outlive its composer (system picker, clipboard read, image encoding). */
type DraftOwner = { key: string };

export const Composer = memo(function Composer(props: ComposerProps) {
  const sessionKey = useWorkspace((state) => sessionComposerKey(state.state?.sessionFile, state.state?.sessionId));
  const connectionId = useWorkspace((state) => state.connectionId);
  const instanceId = useId();
  const pendingKey = connectionId ? `pending-connection:${connectionId}` : `pending-composer:${instanceId}`;
  const key = sessionKey ?? pendingKey;
  // owner 按 key 换新对象（在途的异步操作继续用发起时的旧 key），但不再给输入框
  // 换 React key 重挂载：连接拿到 sessionFile 时把 textarea 拆掉重建，会把用户正在
  // 打的字、IME 组合和焦点全部打断（看起来就是“突然重渲染”）。
  // 草稿搬迁放在 layout effect 里（绘制前同步完成，无空帧且不在 render 期触发 store 通知）。
  const owner = useMemo<DraftOwner>(() => ({ key }), [key]);
  const previousKey = useRef(key);
  useLayoutEffect(() => {
    const previous = previousKey.current;
    previousKey.current = key;
    if (sessionKey && previous !== key && previous.startsWith("pending-")) {
      moveComposerDraft(previous, key);
    }
  }, [key, sessionKey]);
  return <SessionComposer owner={owner} {...props} />;
});

function SessionComposer({ owner, onSubmitted, centered = false, paneId = CHAT_PANE_ID, visible = true }: ComposerProps & { owner: DraftOwner }) {
  const quotes = useQuotes(owner.key);
  const workspace = useWorkspaceStore();
  const project = useWorkspace((state) => state.cwd);
  const homeDir = useWorkspace((state) => state.homeDir);
  // Sends go to this pane's pi connection, not the shell's projected one.
  const target = useSessionTarget();
  const running = useWorkspace((state) => state.transcript.running);
  const submitted = useWorkspace((state) => state.transcript.submitted);
  const compacting = useWorkspace((state) => state.transcript.compacting);
  const emptyTranscriptView = useWorkspace((state) => state.transcript.messages.length === 0);
  const queue = useWorkspace((state) => state.transcript.queue);
  const online = useWorkspace((state) => state.connection === "online");
  const connection = useWorkspace((state) => state.connection);
  const scopeCwd = useWorkspace((state) => state.cwd);
  const scopeMode = useWorkspace((state) => state.workspaceMode);
  // 引导模式（设置 › 对话 › 队列）：运行中回车是插进当前回合，还是排到回合结束。
  const steerMode = useSteerMode();
  const live = useWorkspace((state) => state.connection === "online" || state.connection === "connecting");
  const runtimeTarget = useWorkspace((state) => state.runtimeTarget);
  const canStartConnection = runtimeTarget === "desktop" && Boolean(scopeCwd);
  // 三个模式开关在桌面端随时可点（开关值先落在本地，连上后 `ensureSessionModes` 推给 Pi，发送前还会再核对一次）。
  const canToggleModes = live || canStartConnection;
  // 桌面端空新会话即使在连接收尾的几百毫秒内也允许立即发送（0ms 乐观气泡并复用在途连接），
  // 不让用户感知后台进程启动；历史会话仍在连接时等在线再发，避免历史装载覆盖预览。
  const sendable = online || (canStartConnection && !submitted && (connection !== "connecting" || emptyTranscriptView));
  const runtimePlatform = useWorkspace((state) => state.runtimePlatform);
  const multiAgent = useWorkspace((state) => state.multiAgentEnabled);
  const computerUse = useWorkspace((state) => state.computerUseEnabled);
  const browserUse = useWorkspace((state) => state.browserUseEnabled);
  // 富回答：auto 按当前模型分级（前沿模型开），所以实际开关要结合会话模型算，而不是只看设置值。
  const intelligentUiMode = useWorkspace((state) => state.intelligentUiMode);
  const sessionModel = useWorkspace((state) => state.state?.model);
  const intelligentUiOn = resolveIntelligentUi(intelligentUiMode, sessionModel);
  const dialog = useWorkspace((state) => state.dialogs[0]);
  // 回合结束要不要把光标抢回来，取决于这个输入框是不是当前活动 pane 的。
  const activePane = useActiveWorkspace((workspace) => workspace.activePane);
  const notePane = useActiveWorkspace((workspace) => workspace.sessions[workspace.activePane]
    ? workspace.activePane
    : Object.keys(workspace.sessions)[0] ?? CHAT_PANE_ID);
  const composerKey = owner.key;
  const tokens = useComposerTokens(project);
  const mentionLabels = tokens.index.labels;
  const attachments = useComposerDraft(composerKey, (draft) => draft.attachments);
  const hasValue = useComposerDraft(composerKey, (draft) => Boolean(draft.text.trim()));
  const setAttachments = useCallback<UpdateAttachments>((update) => {
    updateComposerDraft(owner.key, (draft) => ({ ...draft, attachments: update(draft.attachments) }));
  }, [owner]);
  const [palette, setPalette] = useState<PaletteRequest | null>(null);
  const [plusOpen, setPlusOpen] = useState(false);
  // 提示词联想（ghost text）：只在每个 run 结束时猜一次，所以默认开着。
  const [suggestEnabled, setSuggestEnabled] = useState(loadPromptSuggestion);
  // 只有当前运行的 Pi 真的注册了这条命令才启用：否则 `/gui-suggest …` 会被当成
  // 普通消息发给模型。
  const suggestAvailable = hasCommand(tokens.commands, "gui-suggest");
  const [fileDrag, setFileDrag] = useState(false);
  // 回合结束的计数：联想猜的是「你下一句想说什么」，得等 agent 说完再看，
  // 所以触发点是 running 真的从 true 落到 false，而不是每次重渲染。
  const [settleSeq, setSettleSeq] = useState(0);
  const wasRunning = useRef(running);
  useEffect(() => {
    if (wasRunning.current && !running) setSettleSeq((value) => value + 1);
    wasRunning.current = running;
  }, [running]);
  // 选择器返回的是字符串，不是 messages 数组：流式回复每 ~32 ms 换掉一次
  // `transcript.messages` 的引用，若把数组交给 `Object.is` 比较，整个 Composer
  // （草稿编辑器、调色板、按钮、猜测逻辑）每帧都要重渲一遍——而 turnKey
  // 只在新回合开始 / 结束时才变。
  const turnKey = useWorkspace((state) => transcriptTurn(state.transcript.messages));
  const draftRef = useRef<DraftHandle>(null);
  // 回合结束把光标交回输入框：读完就能直接接着打字，不用先点一下。触发点就是
  // 上面那个「真的结束」的计数，所以每一轮只聚焦一次；`focusedSettle` 记住已处理
  // 过的那一次，守卫条件（切 pane、开弹窗）之后才变也不会再抢一次焦点。
  const focusedSettle = useRef(0);
  useEffect(() => {
    if (!settleSeq || focusedSettle.current === settleSeq) return;
    focusedSettle.current = settleSeq;
    const field = draftRef.current?.element() ?? null;
    if (
      !shouldFocusComposer({
        activePane: visible && paneId === activePane,
        modalOpen: Boolean(dialog) || document.querySelector('[role="dialog"][aria-modal="true"]') !== null,
        editingElsewhere: editingSomewhereElse(field),
        selecting: (document.getSelection()?.isCollapsed ?? true) === false,
        handheld: runtimeTarget === "mobile",
      })
    )
      return;
    field?.focus();
  }, [settleSeq, visible, paneId, activePane, dialog, runtimeTarget]);
  // Shell-style recall of what the reader already sent. Kept in refs, and the
  // transcript is read lazily inside the handler: subscribing to it here would
  // re-render the composer on every streamed token.
  const historyIndex = useRef<number | null>(null);
  const historyStash = useRef("");
  const plusRef = useRef<HTMLDivElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const { stats } = useMetrics();
  const desktopMac = runtimeTarget === "desktop" && runtimePlatform === "macos";
  const asking = dialog?.method === "select" && "title" in dialog && dialog.title === QUESTION_TITLE;

  const navigateHistory = useCallback(
    (direction: "up" | "down", caret: { start: number; end: number; length: number }) => {
      const browsing = historyIndex.current !== null;
      if (!historyArrowMode(direction, caret, browsing)) return false;
      const entries = inputHistoryEntries(
        workspace.getState().transcript.messages,
        userText as (message: never) => string,
      );
      const step = stepInputHistory(entries.length, historyIndex.current, direction);
      if (!step) return browsing;
      if (!browsing) historyStash.current = draftRef.current?.value() ?? "";
      historyIndex.current = step.index;
      const text = step.restore ? historyStash.current : entries[step.index ?? 0] ?? "";
      if (step.restore) historyStash.current = "";
      draftRef.current?.setText(text, text.length);
      return true;
    },
    [workspace],
  );

  // Notes 的「Add to chat」：把笔记正文前置进当前草稿（Orbit 同名事件）。
  useEffect(() => {
    if (!visible || paneId !== notePane) return;
    const onAdd = (event: Event) => {
      const card = (event as CustomEvent<NoteComposerCard>).detail;
      if (!card?.id) return;
      draftRef.current?.restore(appendNoteReference("", card.title, card.body));
    };
    window.addEventListener(ADD_NOTE_TO_CHAT_EVENT, onAdd);
    return () => window.removeEventListener(ADD_NOTE_TO_CHAT_EVENT, onAdd);
  }, [notePane, paneId, visible]);

  const addFilePaths = useCallback((paths: string[]) => {
    addComposerFilePaths(setAttachments, paths);
  }, [setAttachments]);

  // A paste bubbles only through the receiving composer, even with other tabs kept mounted.
  const onPaste = (event: ClipboardEvent<HTMLDivElement>) =>
    handleComposerPaste({
      event,
      visible,
      field: draftRef.current?.element() ?? null,
      desktop: runtimeTarget === "desktop",
      draftKey: owner.key,
      setAttachments,
      addFilePaths,
    });

  useEffect(() => {
    if (runtimeTarget !== "desktop" || !visible || asking) return;
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    void getCurrentWebview()
      .onDragDropEvent(({ payload }) => {
        if (cancelled) return;
        if (payload.type === "leave") {
          setFileDrag(false);
          return;
        }
        // Tauri broadcasts to the whole webview. Only the chat pane hit by the drop accepts it.
        const pane = boxRef.current?.closest("[data-chat-pane]");
        // CEF sends physical pixels. The Linux WebKitGTK backend sends widget coordinates.
        const scale = runtimePlatform === "linux" ? 1 : window.devicePixelRatio || 1;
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
  }, [addFilePaths, asking, runtimePlatform, runtimeTarget, visible]);

  const insertPick = useCallback(
    (pick: PalettePick) => {
      const field = draftRef.current;
      const next = insertPalettePick({ text: field?.value() ?? "", caret: field?.caret() ?? 0, request: palette, pick });
      setPalette(null);
      field?.setText(next.text, next.caret);
    },
    [palette],
  );

  const submit = useCallback(
    async (streamingBehavior: "steer" | "followUp") => {
      const { text: draftText, attachments: attachmentsAtSend } = readComposerDraft(owner.key);
      if (!canSubmitPrompt(draftText, attachmentsAtSend.length)) return;
      seasonGust(1);
      // `/btw <问题>`：不打断主回合、不污染主上下文，直接开独立只读分叉面板回答。
      const btwMatch = /^\/btw(?:\s+([\s\S]+))?$/i.exec(draftText.trim());
      if (btwMatch && attachmentsAtSend.length === 0) {
        const question = (btwMatch[1] ?? "").trim();
        if (!question) {
          toast.info("用法：/btw <你的旁路问题>");
          return;
        }
        const currentSession = workspace.getState().state?.sessionFile ?? "";
        if (!scopeCwd) return;
        updateComposerDraft(owner.key, () => ({ text: "", attachments: [] }));
        useBtwStore.getState().openBtw(paneId, {
          question,
          sourceSessionPath: currentSession,
          cwd: scopeCwd,
        });
        return;
      }
      // `/fork [worktree]`：直接从当前进度分叉出新标签页（支持运行中分叉）。
      const forkMatch = /^\/(?:fork|branch)(?:\s+(worktree|wt))?$/i.exec(draftText.trim());
      if (forkMatch && attachmentsAtSend.length === 0 && runtimeTarget === "desktop") {
        const currentSession = workspace.getState().state?.sessionFile ?? "";
        if (!currentSession || !scopeCwd) {
          toast.info("当前还没有可分叉的会话历史");
          return;
        }
        updateComposerDraft(owner.key, () => ({ text: "", attachments: [] }));
        try {
          const result = await forkSession({
            sourcePath: currentSession,
            cwd: scopeCwd,
            mode: forkMatch[1] ? "worktree" : "same_cwd",
            copyUncommitted: true,
          });
          await workspaceTabs.openSession({ path: result.sessionPath, cwd: result.cwd });
        } catch (error) {
          report(error);
        }
        return;
      }
      let sendTarget = target;
      const startedConnection = !online;
      const hashAt = target.indexOf("#");
      const placeholder = startedConnection && hashAt > 0 && normalizeProjectPath(target.slice(0, hashAt)) === normalizeProjectPath(scopeCwd);
      if (startedConnection && !canStartConnection) return;
      if (startedConnection && !placeholder) {
        // 还没有绑定占位连接的空面：先连上拿到真实的 connectionId 再落预览。
        try {
          await connect(scopeCwd, scopeMode);
          // 这条面还没有连接，`connect` 起出来的那条在**全局投影**里（这条面的 scope 仍旧
          // 是空的）。不把面绑过去的话，消息送出去了但面读的还是空投影——等于没发。
          sendTarget = workspaceStore.getState().connectionId || scopeCwd;
          bindEmptySurface(paneId, scopeCwd, sendTarget);
        } catch (error) {
          report(error);
          return;
        }
      }
      const stillOwnsTarget = () => {
        // 自己刚通过 `connect` 起出来的连接在全局投影里；已有占位/已绑定的面读它自己的 scope。
        const state = startedConnection && !placeholder ? workspaceStore.getState() : workspace.getState();
        if ((state.connectionId || state.cwd) !== sendTarget) return false;
        // 会话 key 会从 pending 变成 session-file：那不是「用户切走了」。
        if (owner.key.startsWith("pending-")) return true;
        return sessionComposerKey(state.state?.sessionFile, state.state?.sessionId) === owner.key;
      };
      if (!stillOwnsTarget() || isSessionReplacing(sendTarget)) return;
      // The composer shows `@name`; the harness gets a path it can resolve.
      const text = expandMentionLabels(draftText, mentionLabels);
      perfMarkSend();
      const { images, files: fileChips, pastes } = splitAttachments(attachmentsAtSend);
      const previewId = `queued-${crypto.randomUUID()}`;
      const message = encodeQuotes(quotes, buildPromptMessage(text, fileChips, pastes));
      const sentQuotes = quotes;
      if (sentQuotes.length) setQuotes(owner.key, null);
      // The first prompt can remount the composer at the bottom of the transcript.
      updateComposerDraft(owner.key, () => ({ text: "", attachments: [] }));
      applyLocalEvent(sendTarget, { type: "prompt_submitted" });
      historyIndex.current = null;
      historyStash.current = "";
      const previewUrls: string[] = [];
      const previewContent = [
        ...(message ? [{ type: "text" as const, text: message }] : []),
        ...images.map((item) => {
          const url = URL.createObjectURL(item.blob);
          previewUrls.push(url);
          return { type: "image" as const, mimeType: item.mimeType, url };
        }),
      ];
      // 空闲发送（含懒启动占位连接，0ms 上屏、无骨架屏）和 follow-up 话一发出就先在会话里出现
      // （pi 确认时原地替换；撤回或发送失败再消失）。steer 不画气泡：它要等当前工具调用结束才到
      // 模型手里，在那之前它就是 composer 顶部排队条里那一行（文字 + 撤回），
      // 画成气泡就和已经送达的没法区分。
      const showPreview = showsOptimisticPreview(running ? streamingBehavior : undefined, previewContent.length);
      if (showPreview) {
        applyLocalEvent(sendTarget, {
          type: "queued_preview",
          id: previewId,
          message: { role: "user", content: previewUserMessage(message, previewContent), timestamp: Date.now() },
        });
        if (!placeholder) onSubmitted();
      }
      try {
        const assertTarget = () => {
          if (!stillOwnsTarget() || isSessionReplacing(sendTarget)) throw new Error("会话已切换，请返回原会话重试");
        };
        if (placeholder) {
          // 新会话面已经绑了一条本地占位连接（`activateEmptyConnection`）：直接在这条
          // id 上启动/认领 Pi，不走 `connect()` 的项目路由，且保留当前画面不出骨架屏。
          await openWorkspaceConnection(scopeCwd, target, { keepTranscript: true });
          assertTarget();
          if (showPreview) onSubmitted();
        }
        const payload = await Promise.all(images.map(async (item) => ({ type: "image" as const, data: await encodeBlobToBase64(item.blob), mimeType: item.mimeType })));
        if (!running) {
          assertTarget();
          await ensureSessionModes(sendTarget);
        }
        assertTarget();
        // An Ask pane's connection carries its inbox item: the model gets the item
        // as reference data and the read-only rules, while the bubble the user sees
        // stays exactly what they typed (monocode's `inboxAskPrompt`).
        await sendPrompt({ type: "prompt", message: withInboxAsk(sendTarget, message), images: payload, ...(running ? { streamingBehavior } : {}) }, sendTarget, running, assertTarget);
        // If the session key changed while the prompt was being delivered (a
        // new chat taking its session file, or a queued message being consumed)
        // make sure the old text cannot reappear in whichever draft key is now
        // displayed — but never touch text the user typed after sending.
        const clearSentDraft = (key: string) => updateComposerDraft(key, (draft) => draft.text === draftText ? {
          text: "",
          attachments: draft.attachments.filter((item) => !attachmentsAtSend.includes(item)),
        } : draft);
        clearSentDraft(owner.key);
        const liveState = workspace.getState().state;
        const liveKey = sessionComposerKey(liveState?.sessionFile, liveState?.sessionId);
        if (liveKey && liveKey !== owner.key) clearSentDraft(liveKey);
        if (!showPreview && stillOwnsTarget()) onSubmitted();
        window.setTimeout(() => previewUrls.forEach((url) => URL.revokeObjectURL(url)), 15000);
      } catch (error) {
        previewUrls.forEach((url) => URL.revokeObjectURL(url));
        if (stillOwnsTarget()) {
          applyLocalEvent(sendTarget, { type: "queued_preview_revert", id: previewId });
          applyLocalEvent(sendTarget, { type: "prompt_settled" });
          if (sentQuotes.length) setQuotes(owner.key, sentQuotes);
        }
        updateComposerDraft(owner.key, (draft) => ({
          text: draftText + draft.text,
          attachments: [...attachmentsAtSend, ...draft.attachments],
        }));
        report(error);
      }
    },
    [canStartConnection, mentionLabels, online, onSubmitted, owner, quotes, running, scopeCwd, scopeMode, target, workspace],
  );

  // Intelligent UI 的 `<button prompt={...}>`：把用户调好参数后的指令送回当前会话。
  // 空闲且无未发草稿时直接发送；若用户正在输入或会话忙碌/离线，则安全填入草稿并聚焦。
  useEffect(() => {
    if (!visible) return;
    const onPrompt = (event: Event) => {
      const detail = (event as CustomEvent<IuiPromptDetail>).detail;
      const text = detail?.prompt?.trim();
      if (!text) return;
      const myPane = boxRef.current?.closest("[data-chat-pane]");
      const srcPane = detail.source?.closest("[data-chat-pane]");
      if (srcPane) {
        if (srcPane !== myPane) return;
      } else if (paneId !== notePane) {
        return;
      }
      const existing = readComposerDraft(owner.key);
      if (detail.submit !== false && sendable && !running && !existing.text.trim() && existing.attachments.length === 0) {
        updateComposerDraft(owner.key, (draft) => ({ ...draft, text }));
        void submit(sendBehavior(false, steerMode));
        return;
      }
      const next = existing.text.trim() ? `${existing.text.trimEnd()}\n${text}` : text;
      draftRef.current?.setText(next, next.length);
      draftRef.current?.element()?.focus();
    };
    window.addEventListener(IUI_PROMPT_EVENT, onPrompt);
    return () => window.removeEventListener(IUI_PROMPT_EVENT, onPrompt);
  }, [notePane, owner.key, paneId, running, sendable, steerMode, submit, visible]);

  /** 把草稿交给 Pi 的扩展命令续写；结果由 `gui-suggest` 的 status 回来。 */
  const requestSuggestion = useCallback(
    (draft: string, turn: string) => {
      if (!online || !suggestAvailable) return;
      // The response only acknowledges the prompt; the suggestion itself arrives
      // later as a status and is matched against the draft (or the turn) there.
      void request({ type: "prompt", message: suggestCommandMessage(draft, turn) }, 30000, target).catch(() => undefined);
    },
    [online, suggestAvailable, target],
  );

  const onKeyDown = useCallback(
    (event: KeyboardEvent<HTMLTextAreaElement>) => {
      if (!shouldSubmitComposer({ key: event.key, shiftKey: event.shiftKey, isComposing: event.nativeEvent.isComposing, keyCode: event.keyCode }, false)) return;
      event.preventDefault();
      if (!sendable) return;
      // Enter uses the 引导模式 preference; ⌥Enter sends the other behavior.
      void submit(sendBehavior(event.altKey, steerMode));
    },
    [sendable, steerMode, submit],
  );

  const appendTranscript = useCallback((text: string) => {
    if (!text) return;
    const field = draftRef.current;
    const next = appendDraftText(field?.value() ?? "", text);
    field?.setText(next, next.length);
  }, []);

  const context = contextMeterUsage(stats?.contextUsage);
  const queueVisible = queue.steering.length + queue.followUp.length > 0;
  // 只订阅这条字符串：它只在 composer 上那行任务的状态真变了时才变（写下 / 回合结束），
  // 流式回复的每个 tick 都不会让整个 Composer 重渲。
  const planKey = useWorkspace((state) => sessionPlanKey(state.transcript));
  const plan = useMemo(() => parsePlanKey(planKey), [planKey]);
  // 已经在会话里画成气泡的那几条不再占着这一行（否则同一句话出现两次）。
  const shownQueueKey = useWorkspace((state) => queuedPreviewTexts(state.transcript));
  const shownQueue = useMemo(() => (shownQueueKey ? shownQueueKey.split("\u0000") : EMPTY_TEXTS), [shownQueueKey]);
  const season = useComposerSeason();

  return (
    <ComposerBox
      centered={centered}
      season={season}
      hidden={asking}
      beforeBox={asking && dialog ? <ExtensionDialog key={dialog.id} dialog={dialog} /> : null}
      palette={
        palette && !plusOpen ? (
          <ComposerPalette request={palette} onPick={insertPick} onClose={() => setPalette(null)} />
        ) : null
      }
      fileDrag={fileDrag}
      boxRef={boxRef}
      onPaste={(event) => void onPaste(event)}
    >
          {/* 排队 / 引导是盒子顶部的一行，不是工具栏下面的页脚，也不另画一张卡片浮在输入框上面。 */}
          {queueVisible ? (
            <MessageQueueView
              steering={queue.steering}
              followUp={queue.followUp}
              shown={shownQueue}
              onSteer={(text) => void steerFollowUp(text, target).catch(report)}
              onClear={() => void recallQueue(target).catch(report)}
            />
          ) : null}
          {dialog && !asking ? <ExtensionDialog key={dialog.id} dialog={dialog} embedded /> : null}
          {plan ? <ComposerTasks plan={plan} /> : null}
          <div className="flex min-w-0 items-center gap-2.5 overflow-hidden px-3.5 pt-2.5">
            {/* 新会话（首页）：头部带项目选择器，发送前就能切项目 / 不在文件夹里工作。
                会话开始后（centered=false）撤下选择器——中途切范围等于打断会话。 */}
            {centered ? <ProjectPicker disabled={running} /> : null}
            {/* 只显示当前 root 和分支，目录切换收在下拉菜单里。 */}
            <WorkspaceRoots key={project} projectFolder={project} homeDir={homeDir} hidePrimaryName={centered} />
            <div className="ml-auto flex shrink-0 items-center">
              <ContextMeter usage={context} compacting={compacting} />
            </div>
          </div>

          <ComposerQuotes quotes={quotes} onRemove={(index) => removeQuote(owner.key, index)} />

          {attachments.length ? (
            <div className="flex flex-wrap gap-1.5 px-3 pt-2">
              {attachments.map((item) => (
                <ComposerAttachmentChip key={item.id} composerKey={composerKey} attachment={item} onRemove={() => setAttachments((current) => current.filter((entry) => entry.id !== item.id))} />
              ))}
            </div>
          ) : null}

          <DraftField
            ref={draftRef}
            composerKey={composerKey}
            disabled={false}
            paletteOpen={palette !== null}
            skillNames={tokens.skills}
            mentionLabels={mentionLabels}
            suggestEnabled={suggestEnabled && suggestAvailable}
            turnKey={turnKey}
            nextStepSeq={settleSeq}
            onSuggest={requestSuggestion}
            placeholder={running ? (steerMode ? `引导当前回复，${ALT_ENTER} 排队…` : `排到本轮结束，${ALT_ENTER} 引导…`) : "Ask, build, / for commands, @ for references..."}
            onKeyDown={onKeyDown}
            onPalette={setPalette}
            onHistory={navigateHistory}
          />

          <div className="flex items-center gap-1 px-2.5 pb-2.5 pt-0.5">
            <div ref={plusRef} className="relative shrink-0">
              <ComposerToolButton label="添加文件或选择模式" active={plusOpen} onClick={() => setPlusOpen((value) => !value)}>
                <Plus className="size-3.5" strokeWidth={1.5} />
              </ComposerToolButton>
              {plusOpen ? (
                <Popover anchor={plusRef} side="top" align="start" width={250} onDismiss={() => setPlusOpen(false)} data-composer-plus className="p-1.5">
                  <p className="px-2 pb-1 pt-0.5 text-2xs font-medium uppercase tracking-wide text-ink-3">添加到消息</p>
                  <button
                    type="button"
                    className="flex w-full items-start gap-2.5 rounded-control px-2.5 py-2 text-left text-ink-1 transition-colors duration-120 hover:bg-hover"
                    onClick={() => {
                      setPlusOpen(false);
                      if (runtimeTarget === "desktop") {
                        // 桌面端走系统对话框拿路径：图片读字节，视频 / PDF / zip 等挂路径卡片。
                        void pickFilesFromDisk(addFilePaths);
                        return;
                      }
                      fileInput.current?.click();
                    }}
                  >
                    <ImagePlus className="mt-0.5 size-3.5 shrink-0 text-ink-2" strokeWidth={1.75} />
                    <span className="min-w-0 flex-1">
                      <span className="block text-ui font-medium leading-5">文件</span>
                      <span className="mt-0.5 block truncate text-2xs leading-4 text-ink-3" title={runtimeTarget === "desktop" ? "图片、视频、文档…从磁盘选择，或直接粘贴" : "从磁盘选择图片，或直接粘贴截图"}>
                        {runtimeTarget === "desktop" ? "图片、视频、文档…从磁盘选择，或直接粘贴" : "从磁盘选择图片，或直接粘贴截图"}
                      </span>
                    </span>
                  </button>
                  <p className="px-2 pb-1 pt-2 text-2xs font-medium uppercase tracking-wide text-ink-3">输入</p>
                  <button
                    type="button"
                    disabled={!suggestAvailable}
                    className="flex w-full items-start gap-2.5 rounded-control px-2.5 py-2 text-left text-ink-1 transition-colors duration-120 hover:bg-hover disabled:cursor-not-allowed disabled:opacity-40"
                    onClick={() => {
                      const next = !suggestEnabled;
                      setSuggestEnabled(next);
                      savePromptSuggestion(next);
                    }}
                  >
                    <Sparkles className={`mt-0.5 size-3.5 shrink-0 ${suggestEnabled ? "text-accent" : "text-ink-2"}`} strokeWidth={1.75} />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-ui font-medium leading-5">提示词联想</span>
                      <span className="mt-0.5 block truncate text-2xs leading-4 text-ink-3" title="每轮回答结束后，猜你下一句想说什么填进输入框；打字过程不会调用模型。Tab 或 → 采纳，Esc 忽略。每轮只算一次模型调用">每轮回答结束后，猜你下一句想说什么填进输入框；打字过程不会调用模型。Tab 或 → 采纳，Esc 忽略。每轮只算一次模型调用</span>
                    </span>
                    {suggestEnabled && suggestAvailable ? <span className="mt-1 size-1.5 shrink-0 rounded-full bg-accent" /> : null}
                  </button>
                  <p className="px-2 pb-1 pt-2 text-2xs font-medium uppercase tracking-wide text-ink-3">模式</p>
                  <button
                    type="button"
                    disabled={!canToggleModes || running}
                    className="flex w-full items-start gap-2.5 rounded-control px-2.5 py-2 text-left text-ink-1 transition-colors duration-120 hover:bg-hover disabled:cursor-not-allowed disabled:opacity-40"
                    onClick={() => {
                      setPlusOpen(false);
                      void setMultiAgentMode(!multiAgent).catch(report);
                    }}
                  >
                    <Ungroup className={`mt-0.5 size-3.5 shrink-0 ${multiAgent ? "text-accent" : "text-ink-2"}`} strokeWidth={1.75} />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-ui font-medium leading-5">多 agent 协作</span>
                      <span className="mt-0.5 block truncate text-2xs leading-4 text-ink-3" title="可委派子 agent 并行处理">可委派子 agent 并行处理</span>
                    </span>
                    {multiAgent ? <span className="mt-1 size-1.5 shrink-0 rounded-full bg-accent" /> : null}
                  </button>
                  <button
                    type="button"
                    disabled={!canToggleModes || running}
                    className="flex w-full items-start gap-2.5 rounded-control px-2.5 py-2 text-left text-ink-1 transition-colors duration-120 hover:bg-hover disabled:cursor-not-allowed disabled:opacity-40"
                    onClick={() => {
                      setPlusOpen(false);
                      const next = nextIntelligentUiMode(intelligentUiMode);
                      void setIntelligentUiMode(next)
                        .then(() =>
                          toast.success(
                            next === "auto"
                              ? "富回答：自动（前沿模型开启）"
                              : next === "on"
                                ? "富回答已开启：对比、换算、图表这类回答会直接画成可交互的界面"
                                : "富回答已关闭，回答只用 Markdown",
                          ),
                        )
                        .catch(report);
                    }}
                  >
                    <DashboardSquare className={`mt-0.5 size-3.5 shrink-0 ${intelligentUiOn ? "text-accent" : "text-ink-2"}`} strokeWidth={1.75} />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-ui font-medium leading-5">富回答（Intelligent UI）</span>
                      <span
                        className="mt-0.5 block truncate text-2xs leading-4 text-ink-3"
                        title="该用界面时（对比、换算、图表、分步教学）模型直接写出可交互的回答；点击在 自动 → 开 → 关 之间切换"
                      >
                        {intelligentUiMode === "auto"
                          ? intelligentUiOn
                            ? "自动 · 当前模型已开启"
                            : "自动 · 当前模型不在支持列表"
                          : intelligentUiMode === "on"
                            ? "已强制开启（点击切到关）"
                            : "已关闭（点击恢复自动）"}
                      </span>
                    </span>
                    {intelligentUiOn ? <span className="mt-1 size-1.5 shrink-0 rounded-full bg-accent" /> : null}
                  </button>
                  {desktopMac ? (
                    <button
                      type="button"
                      disabled={!canToggleModes || running}
                      className="flex w-full items-start gap-2.5 rounded-control px-2.5 py-2 text-left text-ink-1 transition-colors duration-120 hover:bg-hover disabled:cursor-not-allowed disabled:opacity-40"
                      onClick={() => {
                        setPlusOpen(false);
                        void setComputerUseMode(!computerUse)
                          .then(() => toast.success(computerUse ? "电脑操作已关闭" : "电脑操作已开启，直接说要做什么即可"))
                          .catch(report);
                      }}
                    >
                      <CursorMagicSelection className={`mt-0.5 size-3.5 shrink-0 ${computerUse ? "text-accent" : "text-ink-2"}`} strokeWidth={1.75} />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-ui font-medium leading-5">操作电脑</span>
                        <span className="mt-0.5 block truncate text-2xs leading-4 text-ink-3" title="用自然语言让助手点选本机界面">用自然语言让助手点选本机界面</span>
                      </span>
                      {computerUse ? <span className="mt-1 size-1.5 shrink-0 rounded-full bg-accent" /> : null}
                    </button>
                  ) : null}
                  <button
                    type="button"
                    disabled={!canToggleModes || running}
                    className="flex w-full items-start gap-2.5 rounded-control px-2.5 py-2 text-left text-ink-1 transition-colors duration-120 hover:bg-hover disabled:cursor-not-allowed disabled:opacity-40"
                    onClick={() => {
                      setPlusOpen(false);
                      void setBrowserUseMode(!browserUse)
                        .then(() => toast.success(browserUse ? "浏览器操作已关闭" : "浏览器操作已开启，可以直接给出网址和目标"))
                        .catch(report);
                    }}
                  >
                    <Globe className={`mt-0.5 size-3.5 shrink-0 ${browserUse ? "text-accent" : "text-ink-2"}`} strokeWidth={1.75} />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-ui font-medium leading-5">操作浏览器</span>
                      <span className="mt-0.5 block truncate text-2xs leading-4 text-ink-3" title="在右侧第三栏里用真实 Chrome 打开并操作网页">在右侧第三栏里用真实 Chrome 打开并操作网页</span>
                    </span>
                    {browserUse ? <span className="mt-1 size-1.5 shrink-0 rounded-full bg-accent" /> : null}
                  </button>
                </Popover>
              ) : null}
            </div>
            <input
              type="file"
              multiple
              accept="image/*"
              hidden
              ref={fileInput}
              onChange={(event) => {
                const files = event.target.files;
                if (files) addPreparedAttachments(setAttachments, files);
                event.target.value = "";
              }}
            />
            <div className="composer-toolbar flex min-w-0 flex-1 items-center">
              <div className="flex shrink-0 items-center gap-1">
                <ModelPicker />
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              <ComposerToolButton
                active={multiAgent}
                disabled={!canToggleModes || running}
                label={running ? "任务运行中不可切换" : multiAgent ? "多 agent 协作（已开启）" : "开启多 agent 协作"}
                onClick={() =>
                  void setMultiAgentMode(!multiAgent)
                    .then(() => toast.success(multiAgent ? "已切回单线工作流" : "已开启多 agent：可以委派子 agent 并行处理"))
                    .catch(report)
                }
              >
                <Ungroup className="size-3.5" strokeWidth={1.75} />
              </ComposerToolButton>
              <ComposerToolButton
                active={browserUse}
                disabled={!canToggleModes || running}
                label={running ? "任务运行中不可切换" : browserUse ? "浏览器操作（已开启）" : "开启浏览器操作"}
                onClick={() =>
                  void setBrowserUseMode(!browserUse)
                    .then(() => toast.success(browserUse ? "浏览器操作已关闭" : "浏览器操作已开启，可以直接给出网址和目标"))
                    .catch(report)
                }
              >
                <Globe className="size-3.5" strokeWidth={1.75} />
              </ComposerToolButton>
              {desktopMac ? (
                <ComposerToolButton
                  active={computerUse}
                  disabled={!canToggleModes || running}
                  label={running ? "任务运行中不可切换" : computerUse ? "电脑操作（已开启）" : "开启电脑操作"}
                  onClick={() =>
                    void setComputerUseMode(!computerUse)
                      .then(() => toast.success(computerUse ? "电脑操作已关闭" : "电脑操作已开启，直接说要做什么即可"))
                      .catch(report)
                  }
                >
                  <CursorMagicSelection className="size-3.5" strokeWidth={1.75} />
                </ComposerToolButton>
              ) : null}
              <SpeechInput
                title="语音输入"
                aria-label="语音输入"
                onAudioRecorded={transcribeComposerRecording}
                onTranscriptionChange={appendTranscript}
              />
              <ComposerAction
                busy={running}
                steerMode={steerMode}
                disabled={!sendable}
                hasValue={hasValue || attachments.length > 0}
                onSend={() => void submit(sendBehavior(false, steerMode))}
                onStop={() => void stop(target).catch(report)}
              />
            </div>
          </div>
    </ComposerBox>
  );
}
