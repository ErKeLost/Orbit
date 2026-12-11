import { applyFileDrag } from "../../lib/file-drag";
import { invoke } from "../../lib/native";
import { generateText } from "../../lib/text-gen";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { open } from "@tauri-apps/plugin-dialog";
import { readImage } from "@tauri-apps/plugin-clipboard-manager";
import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ClipboardEvent, type KeyboardEvent, type ReactNode } from "react";
import { useWorkspace, useWorkspaceStore, workspaceStore } from "../../lib/store";
import { perfMarkSend } from "../../lib/perf-log";
import { applyLocalEvent, connect, ensureSessionModes, isSessionReplacing, recallQueue, report, request, sendPrompt, setBrowserUseMode, setComputerUseMode, setMultiAgentMode, steerFollowUp, stop, transcribeAudio } from "../../lib/rpc";
import { useSessionTarget } from "../shell/use-session-target";
import { CHAT_PANE_ID, useActiveWorkspace, useShell } from "../shell/shellStore";
import { base64ToBlob } from "../../lib/image-bytes";
import { encodeBlobToBase64, encodeClipboardImage } from "../../lib/image-encode";
import { shouldFocusComposer, shouldSubmitComposer } from "../../lib/composer";
import { IS_MAC } from "../../lib/platform";
import { normalizeProjectPath } from "../../lib/projects";
import { useSteerMode } from "../../lib/steer-mode";
import { withInboxAsk } from "../../lib/inbox-ask";
import { useMetrics } from "../../hooks/use-metrics";
import { Popover } from "../../shared/ui/Popover";
import { Modal } from "../../shared/ui/Modal";
import { ImageLightbox } from "../../shared/ui/ImageLightbox";
import { ParallaxImage } from "../../shared/ui/ParallaxImage";
import { toast } from "../../shared/ui/toast";
import { ArrowUp, CodeSimple, CursorMagicSelection, Globe, ImagePlus, Square, Sparkles, Ungroup, X, Plus } from "../../shared/ui/icons";
import { FileTypeIcon } from "../shell/FileTypeIcon";
import { ADD_NOTE_TO_CHAT_EVENT, appendNoteReference, type NoteComposerCard } from "../notes/notes";
import { ModelPicker } from "./ModelPicker";
import { MessageQueueView } from "./MessageQueueView";
import { ComposerTasks } from "./TaskList";
import { parsePlanKey, sessionPlanKey } from "./todos";
import { queuedPreviewTexts } from "../../lib/protocol/transcript";
import { ComposerPalette, type PalettePick, type PaletteRequest } from "./ComposerPalette";
import { DraftField, type DraftHandle } from "./ComposerDraftField";
import { moveComposerDraft, readComposerDraft, updateComposerDraft, useComposerDraft } from "./composerDrafts";
import { useComposerTokens } from "./composerTokens";
import {
  appendDraftText,
  attachmentNameFromPath,
  buildPromptMessage,
  canSubmitPrompt,
  clipboardImageName,
  copyAttachmentTo,
  couldBeFileReference,
  contextMeterUsage,
  hasCommand,
  historyArrowMode,
  imageAttachment,
  insertPalettePick,
  isImagePath,
  otherComposerTargets,
  pasteIntent,
  isLargePaste,
  pasteTooLarge,
  MAX_PASTE_CHARS,
  pastedTextAttachment,
  prepareImageFiles,
  previewUserMessage,
  sendBehavior,
  sessionComposerKey,
  showsOptimisticPreview,
  splitAttachments,
  stripPastedSuffix,
  suggestCommandMessage,
  type Attachment,
  type ImageAttachment,
} from "./composerModel";
import { expandMentionLabels } from "./fileMentions";
import { ContextMeter } from "./ContextMeter";
import { stepInputHistory, inputHistoryEntries } from "./input-history";
import { loadPromptSuggestion, savePromptSuggestion, transcriptTurn } from "./promptSuggestion";
import { encodeQuote } from "./quote";
import { ComposerQuote } from "./QuoteCard";
import { setQuote, useQuote } from "./quoteStore";
import { userText } from "./turnModel";
import { SpeechInput } from "../../components/ai-elements/speech-input";
import { ProjectPicker } from "./ProjectPicker";
import { WorkspaceRoots } from "./WorkspaceRoots";
import { ExtensionDialog } from "../../components/panels/ExtensionDialog";
import { QUESTION_TITLE } from "../../../src-tauri/resources/question";

/**
 * Picked files → attachments that can actually be sent, plus the ones that were
 * refused. A camera JPEG is several megabytes in a single WebSocket frame, and
 * Android's picker returns `content://` sources whose `File.type` is empty often
 * enough that the type has to come from the name; `prepareImageAttachment`
 * decides both, and a file it refuses is reported rather than attached and
 * dropped at the far end.
 */
async function prepareAttachments(files: Iterable<File>): Promise<Attachment[]> {
  const { images, errors } = await prepareImageFiles(
    Array.from(files, (file) => ({ name: file.name, type: file.type, size: file.size, blob: file })),
  );
  errors.forEach(report);
  return images.map(imageAttachment);
}

type UpdateAttachments = (update: (current: readonly Attachment[]) => readonly Attachment[]) => void;

function addPrepared(setAttachments: UpdateAttachments, files: Iterable<File>) {
  void prepareAttachments(files).then((next) => {
    if (next.length) setAttachments((current) => [...current, ...next]);
  });
}

async function readClipboardImage(): Promise<ImageAttachment | null> {
  const image = await readImage();
  try {
    const [{ width, height }, rgba] = await Promise.all([image.size(), image.rgba()]);
    const { blob, mimeType } = await encodeClipboardImage({ width, height, rgba });
    // 超大截图会被编码器回退成 JPEG，附件的类型跟着字节走，而不是假定 PNG。
    return { kind: "image", id: crypto.randomUUID(), name: clipboardImageName(mimeType), mimeType, blob };
  } finally {
    await image.close();
  }
}

/**
 * 桌面端的「从磁盘选择」：系统对话框交回路径，`addFilePaths` 再把图片读成字节、
 * 把视频 / PDF / zip 之类做成路径卡片。浏览器的 `<input type=file>` 只给 File
 * 对象不给路径，所以这条路只能在桌面端走。
 */
async function pickFilesFromDisk(add: (paths: string[]) => void) {
  try {
    const selected = await open({ multiple: true, title: "添加文件", directory: false });
    if (!selected) return;
    add((Array.isArray(selected) ? selected : [selected]).filter(Boolean));
  } catch (error) {
    report(error);
  }
}

async function nativeClipboardImage() {
  try {
    return await readClipboardImage();
  } catch {
    try { return await readClipboardImage(); } catch { return null; }
  }
}

/** Orbit `AttachmentChip`. */
function AttachmentChip({ attachment, composerKey, onRemove }: { attachment: Attachment; composerKey: string; onRemove: () => void }) {
  const url = useMemo(() => (attachment.kind === "image" ? URL.createObjectURL(attachment.blob) : ""), [attachment]);
  useEffect(() => () => { if (url) URL.revokeObjectURL(url); }, [url]);
  const [preview, setPreview] = useState(false);
  const [dragPath, setDragPath] = useState(attachment.kind === "file" ? attachment.path : "");
  const [copyOpen, setCopyOpen] = useState(false);
  const sessions = useWorkspace((state) => state.liveSessions);
  const targets = otherComposerTargets(composerKey, sessions);
  const image = attachment.kind === "image";
  useEffect(() => {
    if (attachment.kind !== "image") return;
    let cancelled = false;
    void encodeBlobToBase64(attachment.blob).then((data) => invoke<string>("stage_drag_file", { name: attachment.name, data })).then((path) => {
      if (!cancelled) setDragPath(path);
    }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [attachment]);
  if (attachment.kind === "text") {
    // Codex 式的大粘贴：正文留在数据里，输入框只挂一张卡片。展开发生在发送时，
    // 所以字数再大也不会进 textarea、高亮层或 markdown 渲染。
    return (
      <>
        <div
          className="relative flex min-w-0 items-center gap-2 rounded-lg border border-line bg-fill-weak py-1.5 pl-2 pr-1.5"
          title={`${attachment.name} · ${attachment.chars.toLocaleString()} 字`}
        >
          <button
            type="button"
            onClick={() => setPreview(true)}
            aria-label={`查看${attachment.name}`}
            className="flex min-w-0 items-center gap-2 text-left"
          >
            <CodeSimple className="size-4 shrink-0 text-ink-3" strokeWidth={1.6} />
            <span className="min-w-0">
              <span className="block max-w-[min(60vw,260px)] truncate font-mono text-2xs leading-4 text-ink-1">
                {attachment.preview || "（空白）"}
              </span>
              <span className="block text-2xs leading-3.5 text-ink-3">
                {attachment.name} · {attachment.chars.toLocaleString()} 字
              </span>
            </span>
          </button>
          <button
            type="button"
            title="移除"
            aria-label={`移除 ${attachment.name}`}
            onClick={(event) => {
              event.stopPropagation();
              onRemove();
            }}
            className="grid size-4 shrink-0 place-items-center rounded-full text-ink-3 hover:bg-fill-strong hover:text-ink-1"
          >
            <X className="size-3" strokeWidth={2} />
          </button>
        </div>
        {preview ? (
          <Modal
            title={attachment.name}
            description={`${attachment.chars.toLocaleString()} 字`}
            fitViewport
            onClose={() => setPreview(false)}
          >
            {/* 预览也有上限：这里只证明“收到的是什么”，不是给一兆字做渲染。 */}
            <pre className="max-h-[60vh] overflow-auto whitespace-pre-wrap break-words rounded-md bg-fill p-3 font-mono text-xs leading-5 text-ink-1">
              {attachment.text.slice(0, 8000)}
              {attachment.chars > 8000 ? "\n…" : ""}
            </pre>
          </Modal>
        ) : null}
      </>
    );
  }
  return (
    <>
      <div
        className={`group relative flex min-w-0 items-center gap-1.5 rounded-md ${image ? "" : "bg-fill-strong py-0.5 pl-1 pr-1"}`}
        title={attachment.kind === "file" ? attachment.path : attachment.name}
        draggable={Boolean(dragPath)}
        onDragStart={(event) => { if (dragPath) applyFileDrag(event.dataTransfer, dragPath); }}
      >
        {image ? (
          <button type="button" aria-label={`全屏查看 ${attachment.name}`} onClick={() => setPreview(true)} className="shrink-0 cursor-zoom-in rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent">
            <ParallaxImage src={url} alt="" draggable={false} className="size-9 rounded-lg object-cover" />
          </button>
        ) : (
          <>
            <span className="grid size-5 shrink-0 place-items-center">
              <FileTypeIcon name={attachment.name} isDir={false} size={16} />
            </span>
            <span className="min-w-0 max-w-[140px] truncate text-2xs leading-none text-ink-1">{attachment.name}</span>
          </>
        )}
        {image ? (
          <button
            type="button"
            title="复制到另一个输入框"
            aria-label="复制到另一个输入框"
            onClick={() => setCopyOpen((open) => !open)}
            className="absolute -left-1 -top-1 grid size-5 place-items-center rounded-full bg-fill-strong text-ink-2 shadow-sm"
          >
            <Plus className="size-3" strokeWidth={2} />
          </button>
        ) : null}
        <button
          type="button"
          title="移除"
          aria-label={`移除 ${attachment.name}`}
          onClick={(event) => {
            event.stopPropagation();
            onRemove();
          }}
          className={`grid shrink-0 place-items-center rounded-full text-ink-2 hover:bg-fill-strong hover:text-ink-1 ${
            image ? "absolute -right-1 -top-1 size-5 bg-fill-strong opacity-100 shadow-sm backdrop-blur-sm" : "size-4 text-ink-3"
          }`}
        >
          <X className="size-3" strokeWidth={2} />
        </button>
        {copyOpen ? (
          <div className="absolute left-0 top-full z-30 mt-1 min-w-36 rounded-md border border-line bg-fill p-1 shadow-sm">
            {targets.length ? targets.map((target) => (
              <button
                key={target.key}
                type="button"
                className="block w-full truncate rounded px-2 py-1 text-left text-2xs text-ink-1 hover:bg-fill-strong"
                onClick={() => {
                  copyAttachmentTo(target.key, attachment);
                  setCopyOpen(false);
                  toast.success(`已复制到 ${target.title}`, { showTimestamp: false });
                }}
              >
                {target.title}
              </button>
            )) : <p className="px-2 py-1 text-2xs text-ink-3">没有其他输入框</p>}
          </div>
        ) : null}
      </div>
      {image && preview ? <ImageLightbox src={url} alt={attachment.name} onClose={() => setPreview(false)} /> : null}
    </>
  );
}

/** Orbit `ToolButton` — the square `+` in the composer row. */
function ToolButton({ active, disabled, label, onClick, children }: { active?: boolean; disabled?: boolean; label: string; onClick?: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      disabled={disabled}
      onClick={onClick}
      className={`grid size-6.5 shrink-0 place-items-center rounded-md ${
        active ? "bg-selection-emphasis text-ink-1" : "bg-selection text-ink-3 hover:bg-selection-hover hover:text-ink-1"
      } disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-ink-3`}
    >
      {children}
    </button>
  );
}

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

/** Orbit `AccessPicker`-shaped pills for Pi's session modes. */
/** Orbit `ComposerAction`: white square send / stop. */
const ALT_ENTER = IS_MAC ? "⌥Enter" : "Alt+Enter";

function ComposerAction({ busy, steerMode, disabled, hasValue, onSend, onStop }: { busy: boolean; steerMode: boolean; disabled: boolean; hasValue: boolean; onSend: () => void; onStop: () => void }) {
  if (disabled) {
    return (
      <button type="button" title="Send" aria-label="发送" disabled className="composer-send primary-action grid size-6.5 place-items-center rounded-md disabled:cursor-default">
        <ArrowUp className="size-3.5" strokeWidth={2.25} />
      </button>
    );
  }
  if (busy) {
    return hasValue ? (
      <button
        type="button"
        title={steerMode ? `引导当前回复 (Enter) · 排队 (${ALT_ENTER})` : `排到本轮结束 (Enter) · 引导 (${ALT_ENTER})`}
        aria-label={steerMode ? "发送引导" : "发送排队"}
        onClick={onSend}
        className="composer-send primary-action grid size-6.5 place-items-center rounded-md"
      >
        <ArrowUp className="size-3.5" strokeWidth={2.25} />
      </button>
    ) : (
      <button type="button" title="Stop" aria-label="停止" onClick={onStop} className="grid size-6.5 place-items-center rounded-control bg-ink-1 text-surface-canvas hover:bg-ink-1/90">
        <Square className="size-2.5 fill-current" strokeWidth={0} />
      </button>
    );
  }
  return (
    <button type="button" title="Send" aria-label="发送" disabled={!hasValue} onClick={onSend} className="composer-send primary-action grid size-6.5 place-items-center rounded-md disabled:cursor-default">
      <ArrowUp className="size-3.5" strokeWidth={2.25} />
    </button>
  );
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
  const owner = useMemo<DraftOwner>(() => ({ key }), [key]);
  const previousOwner = useRef<DraftOwner | null>(null);
  useLayoutEffect(() => {
    const pending = previousOwner.current;
    // 会话出现时把草稿搬到会话名下。搬的是**上一次真正用的那个 key**：连上之前它可能是
    // `pending-composer:<instance>`（还没有连接），连上之后按现在的规则重算会得到
    // `pending-connection:<id>`，两者不相等——按重算值比就永远搬不动，用户刚打的话
    // 会留在一个没人再读的 key 上。
    if (sessionKey && pending && pending.key !== sessionKey && pending.key.startsWith("pending-")) {
      const from = pending.key;
      pending.key = sessionKey;
      moveComposerDraft(from, sessionKey);
    }
    previousOwner.current = owner;
  }, [owner, pendingKey, sessionKey]);
  return <SessionComposer key={key} owner={owner} {...props} />;
});

function SessionComposer({ owner, onSubmitted, centered = false, paneId = CHAT_PANE_ID, visible = true }: ComposerProps & { owner: DraftOwner }) {
  const quote = useQuote();
  const workspace = useWorkspaceStore();
  const project = useWorkspace((state) => state.cwd);
  const homeDir = useWorkspace((state) => state.homeDir);
  // Sends go to this pane's pi connection, not the shell's projected one.
  const target = useSessionTarget();
  const running = useWorkspace((state) => state.transcript.running);
  const compacting = useWorkspace((state) => state.transcript.compacting);
  const queue = useWorkspace((state) => state.transcript.queue);
  const online = useWorkspace((state) => state.connection === "online");
  const connection = useWorkspace((state) => state.connection);
  const scopeCwd = useWorkspace((state) => state.cwd);
  const scopeMode = useWorkspace((state) => state.workspaceMode);
  // 引导模式（设置 › 对话 › 队列）：运行中回车是插进当前回合，还是排到回合结束。
  const steerMode = useSteerMode();
  // 三个模式开关在 Pi 启动中就能点：开关值先落在本地，连上后 `ensureSessionModes` 推给 Pi（发送前还会再核对一次）。
  const live = useWorkspace((state) => state.connection === "online" || state.connection === "connecting");
  const runtimeTarget = useWorkspace((state) => state.runtimeTarget);
  /**
   * 空会话面（新建会话、主目录、项目里还没开过会话）背后没有 pi 进程，也没有绑定
   * 连接，输入框看到的永远是 `offline`。这里不能因此禁用：电脑端拿得到 pi 时，按下
   * 发送就是要现在起一条（`submit` 里做），页面本身不预先挂 runtime。
   *
   * 手机端不适用：那条进程由电脑端起，本地只能等它给连接。
   */
  const canStartConnection = runtimeTarget === "desktop" && Boolean(scopeCwd);
  const sendable = online || (canStartConnection && connection !== "connecting");
  const runtimePlatform = useWorkspace((state) => state.runtimePlatform);
  const multiAgent = useWorkspace((state) => state.multiAgentEnabled);
  const computerUse = useWorkspace((state) => state.computerUseEnabled);
  const browserUse = useWorkspace((state) => state.browserUseEnabled);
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
    if (!paths.length) return;
    void Promise.all(
      paths.map(async (path): Promise<Attachment> => {
        const name = attachmentNameFromPath(path);
        if (isImagePath(path)) {
          try {
            const file = await invoke<{ name: string; data: string; mimeType: string }>("read_file_attachment", { path });
            return { kind: "image", id: crypto.randomUUID(), name: file.name, mimeType: file.mimeType, blob: base64ToBlob(file.data, file.mimeType) };
          } catch { /* fall back to a path chip */ }
        }
        return { kind: "file", id: crypto.randomUUID(), name, path };
      }),
    ).then((next) =>
      setAttachments((current) => {
        // 同一个文件拖两次 / 粘两次只应挂一张卡片；图片按内容区分不了，不去重。
        const taken = new Set(current.flatMap((item) => (item.kind === "file" ? [item.path] : [])));
        return [...current, ...next.filter((item) => item.kind !== "file" || !taken.has(item.path))];
      }),
    ).catch(report);
  }, [setAttachments]);

  // A paste bubbles only through the receiving composer, even with other tabs kept mounted.
  const onPaste = async (event: ClipboardEvent<HTMLDivElement>) => {
    if (!visible || event.defaultPrevented || event.target !== draftRef.current?.element()) return;
    const desktop = runtimeTarget === "desktop";
    const files = Array.from(event.clipboardData?.files ?? []);
    const text = files.length === 0 ? (event.clipboardData?.getData("text/plain") ?? "") : "";
    // 只在没有文件时才读文本：有文件就是附件粘贴，文本是什么都不影响。
    const intent = pasteIntent({ files, text, desktop });
    if (intent.kind === "images") {
      event.preventDefault();
      addPrepared(setAttachments, intent.images);
      return;
    }
    // 视频 / PDF / zip：DOM 给了文件但没给路径，路径得问系统剪贴板。
    if (intent.kind === "files") {
      event.preventDefault();
      const paths = await invoke<string[]>("clipboard_file_paths").catch(() => [] as string[]);
      if (paths.length) {
        addFilePaths(paths);
        return;
      }
      // 拿不到路径（远程会话、权限），至少把图片的字节留下。
      const images = intent.files.filter((file) => file.type.startsWith("image/"));
      if (images.length) addPrepared(setAttachments, images);
      else toast.error("无法读取这个文件，请用 + 号从磁盘选择");
      return;
    }
    if (intent.kind === "native-clipboard") {
      event.preventDefault();
      const paths = await invoke<string[]>("clipboard_file_paths").catch(() => [] as string[]);
      if (paths.length) {
        addFilePaths(paths);
        return;
      }
      const image = await nativeClipboardImage();
      if (image) setAttachments((current) => [...current, image]);
      return;
    }
    // 大文本（>1000 字）不进 textarea，改成一张「粘贴的文本」卡片。
    if (pasteTooLarge(text)) {
      event.preventDefault();
      toast.error("粘贴内容太大了", { description: `上限 ${MAX_PASTE_CHARS.toLocaleString()} 字，请只粘需要的部分` });
      return;
    }
    if (isLargePaste(text)) {
      event.preventDefault();
      setAttachments((current) => [...current, pastedTextAttachment(text)]);
      return;
    }
    // Finder 可能只在 DOM 上给出文件名。保留原生插入，确认有路径才换成附件。
    if (!desktop || !couldBeFileReference(text)) return;
    const paths = await invoke<string[]>("clipboard_file_paths").catch(() => [] as string[]);
    if (!paths.length) return;
    addFilePaths(paths);
    updateComposerDraft(owner.key, (draft) => ({ ...draft, text: stripPastedSuffix(draft.text, text) }));
  };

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
      // 空会话面：按下发送才起 pi（页面本身不预先挂 runtime）。草稿先不动——起失败
      // 的话它还得留在框里。连上之后 `owner.key` 会被搬到这条会话名下，所以下面
      // 一律用它，而不是这次渲染时抓到的旧 key。
      let sendTarget = target;
      const startedConnection = !online;
      if (startedConnection) {
        if (!canStartConnection) return;
        try {
          await connect(scopeCwd, scopeMode);
        } catch (error) {
          report(error);
          return;
        }
        // 这条面还没有连接，`connect` 起出来的那条在**全局投影**里（这条面的 scope 仍旧
        // 是空的）。不把面绑过去的话，消息送出去了但面读的还是空投影——等于没发。
        sendTarget = workspaceStore.getState().connectionId || scopeCwd;
        bindEmptySurface(paneId, scopeCwd, sendTarget);
      }
      const stillOwnsTarget = () => {
        // 自己刚起的那条连接只存在于全局投影；已经绑定的面照旧读它自己的 scope。
        const state = startedConnection ? workspaceStore.getState() : workspace.getState();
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
      const message = encodeQuote(quote ?? { role: "assistant", text: "" }, buildPromptMessage(text, fileChips, pastes));
      const sentQuote = quote;
      if (sentQuote) setQuote(null);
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
      // 话已经发出去了，就先在会话里出现（pi 确认时原地替换；撤回或发送失败再消失）。
      // 没这一步，运行中发出的消息只会停在 composer 顶部那行排队条里，看着像“被收起来了”。
      const showPreview = showsOptimisticPreview(previewContent.length);
      if (showPreview) {
        applyLocalEvent(sendTarget, {
          type: "queued_preview",
          id: previewId,
          message: { role: "user", content: previewUserMessage(message, previewContent), timestamp: Date.now() },
        });
        onSubmitted();
      }
      try {
        const payload = await Promise.all(images.map(async (item) => ({ type: "image" as const, data: await encodeBlobToBase64(item.blob), mimeType: item.mimeType })));
        const assertTarget = () => {
          if (!stillOwnsTarget() || isSessionReplacing(sendTarget)) throw new Error("会话已切换，请返回原会话重试");
        };
        if (!running) {
          assertTarget();
          await ensureSessionModes(sendTarget);
        }
        assertTarget();
        // An Ask pane's connection carries its inbox item: the model gets the item
        // as reference data and the read-only rules, while the bubble the user sees
        // stays exactly what they typed (monocode's `inboxAskPrompt`).
        await sendPrompt({ type: "prompt", message: withInboxAsk(sendTarget, message), images: payload, ...(running ? { streamingBehavior } : {}) }, sendTarget, running, assertTarget);
        if (!showPreview && stillOwnsTarget()) onSubmitted();
        window.setTimeout(() => previewUrls.forEach((url) => URL.revokeObjectURL(url)), 15000);
      } catch (error) {
        previewUrls.forEach((url) => URL.revokeObjectURL(url));
        if (stillOwnsTarget()) {
          applyLocalEvent(sendTarget, { type: "queued_preview_revert", id: previewId });
          applyLocalEvent(sendTarget, { type: "prompt_settled" });
          if (sentQuote) setQuote(sentQuote);
        }
        updateComposerDraft(owner.key, (draft) => ({
          text: draftText + draft.text,
          attachments: [...attachmentsAtSend, ...draft.attachments],
        }));
        report(error);
      }
    },
    [canStartConnection, mentionLabels, online, onSubmitted, owner, quote, running, scopeCwd, scopeMode, target, workspace],
  );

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

  // 语音输入：录音 → speech.json 配置的转写端点 → 文字追加进草稿。没检测到人声
  // 是「再说一次」而不是故障，不给 report（那会再弹一个红色错误 toast）。
  const transcribeRecording = useCallback(async (blob: Blob) => {
    try {
      const heard = await transcribeAudio(await encodeBlobToBase64(blob), blob.type || "audio/webm");
      const { text: raw, noSpeech } = heard;
      if (noSpeech) {
        toast.warning("没听到你说话", { description: "点开后正常说一句话再点停止；仍然失败就检查系统麦克风输入设备", showTimestamp: false });
        return "";
      }
      const cleaned = await generateText([
        "Clean up a voice transcript. Reply with ONLY the cleaned text.",
        "Fix obvious recognition mistakes, drop filler, keep the user's meaning and language. Do not add anything they did not say.",
        "",
        raw,
      ].join("\n")).catch(() => null);
      return (cleaned || raw).trim();
    } catch (error) {
      report(error);
      toast.warning("语音转写失败", { description: error instanceof Error ? error.message : String(error) });
      return "";
    }
  }, []);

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

  return (
    <div className={`relative mx-auto w-full max-w-4xl ${centered ? "" : "p-1.5 pt-0"}`} data-session-composer>
      {asking && dialog ? <ExtensionDialog key={dialog.id} dialog={dialog} /> : null}
      {/* A question replaces the composer. A secret or other prompt is a section of the same box. */}
      <div className="relative overflow-visible" hidden={asking} inert={asking ? true : undefined}>
        {palette && !plusOpen ? (
          <div className="absolute inset-x-0 bottom-full z-30 mb-1">
            <ComposerPalette request={palette} onPick={insertPick} onClose={() => setPalette(null)} />
          </div>
        ) : null}
        <div
          ref={boxRef}
          data-composer-box
          onPaste={(event) => void onPaste(event)}
          className={`relative z-10 rounded-lg border bg-fill-weak backdrop-blur-sm ${fileDrag ? "border-accent/60" : "border-line has-focus:border-line-strong"}`}
        >
          {fileDrag ? (
            <div className="pointer-events-none absolute inset-0 z-20 grid place-items-center rounded-lg bg-accent/8 text-xs text-ink-2">拖放文件以附加</div>
          ) : null}
          {/* 排队 / 引导是盒子顶部的一行，不是工具栏下面的页脚，也不另画一张卡片浮在输入框上面。 */}
          {queueVisible ? (
            <MessageQueueView
              steering={queue.steering}
              followUp={queue.followUp}
              running={running}
              shown={shownQueue}
              onSteer={(text) => void steerFollowUp(text, target).catch(report)}
              onClear={() => void recallQueue(target).catch(report)}
            />
          ) : null}
          {dialog && !asking ? <ExtensionDialog key={dialog.id} dialog={dialog} embedded /> : null}
          {plan ? <ComposerTasks plan={plan} /> : null}
          <div className="flex min-w-0 items-center gap-2.5 overflow-hidden px-3 pt-2.5">
            {/* 新会话（首页）：头部带项目选择器，发送前就能切项目 / 不在文件夹里工作。
                会话开始后（centered=false）撤下选择器——中途切范围等于打断会话。 */}
            {centered ? <ProjectPicker disabled={running} /> : null}
            {/* 只显示当前 root 和分支，目录切换收在下拉菜单里。 */}
            <WorkspaceRoots key={project} projectFolder={project} homeDir={homeDir} hidePrimaryName={centered} />
            <div className="ml-auto flex shrink-0 items-center">
              <ContextMeter usage={context} compacting={compacting} />
            </div>
          </div>

          {quote ? <ComposerQuote text={quote.text} role={quote.role} onClear={() => setQuote(null)} /> : null}

          {attachments.length ? (
            <div className="flex flex-wrap gap-1.5 px-3 pt-2">
              {attachments.map((item) => (
                <AttachmentChip key={item.id} composerKey={composerKey} attachment={item} onRemove={() => setAttachments((current) => current.filter((entry) => entry.id !== item.id))} />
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

          <div className="flex items-center gap-1 px-2 pb-2">
            <div ref={plusRef} className="relative shrink-0">
              <ToolButton label="添加文件或选择模式" active={plusOpen} onClick={() => setPlusOpen((value) => !value)}>
                <Plus className="size-3.5" strokeWidth={1.5} />
              </ToolButton>
              {plusOpen ? (
                <Popover anchor={plusRef} side="top" align="start" width={250} onDismiss={() => setPlusOpen(false)} data-composer-plus className="p-1.5">
                  <p className="px-2 pb-1 pt-0.5 text-2xs font-medium uppercase tracking-wide text-ink-3">添加到消息</p>
                  <button
                    type="button"
                    className="flex w-full items-start gap-2.5 rounded-lg px-2 py-2 text-left text-ink-1 hover:bg-fill-strong"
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
                    className="flex w-full items-start gap-2.5 rounded-lg px-2 py-2 text-left text-ink-1 hover:bg-fill-strong disabled:cursor-not-allowed disabled:opacity-40"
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
                    disabled={!live || running}
                    className="flex w-full items-start gap-2.5 rounded-lg px-2 py-2 text-left text-ink-1 hover:bg-fill-strong disabled:cursor-not-allowed disabled:opacity-40"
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
                  {desktopMac ? (
                    <button
                      type="button"
                      disabled={!live || running}
                      className="flex w-full items-start gap-2.5 rounded-lg px-2 py-2 text-left text-ink-1 hover:bg-fill-strong disabled:cursor-not-allowed disabled:opacity-40"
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
                    disabled={!live || running}
                    className="flex w-full items-start gap-2.5 rounded-lg px-2 py-2 text-left text-ink-1 hover:bg-fill-strong disabled:cursor-not-allowed disabled:opacity-40"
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
                if (files) addPrepared(setAttachments, files);
                event.target.value = "";
              }}
            />
            <div className="composer-toolbar flex min-w-0 flex-1 items-center">
              <div className="flex shrink-0 items-center gap-1">
                <ModelPicker />
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              <ToolButton
                active={multiAgent}
                disabled={!live || running}
                label={running ? "任务运行中不可切换" : multiAgent ? "多 agent 协作（已开启）" : "开启多 agent 协作"}
                onClick={() =>
                  void setMultiAgentMode(!multiAgent)
                    .then(() => toast.success(multiAgent ? "已切回单线工作流" : "已开启多 agent：可以委派子 agent 并行处理"))
                    .catch(report)
                }
              >
                <Ungroup className="size-3.5" strokeWidth={1.75} />
              </ToolButton>
              <ToolButton
                active={browserUse}
                disabled={!live || running}
                label={running ? "任务运行中不可切换" : browserUse ? "浏览器操作（已开启）" : "开启浏览器操作"}
                onClick={() =>
                  void setBrowserUseMode(!browserUse)
                    .then(() => toast.success(browserUse ? "浏览器操作已关闭" : "浏览器操作已开启，可以直接给出网址和目标"))
                    .catch(report)
                }
              >
                <Globe className="size-3.5" strokeWidth={1.75} />
              </ToolButton>
              {desktopMac ? (
                <ToolButton
                  active={computerUse}
                  disabled={!live || running}
                  label={running ? "任务运行中不可切换" : computerUse ? "电脑操作（已开启）" : "开启电脑操作"}
                  onClick={() =>
                    void setComputerUseMode(!computerUse)
                      .then(() => toast.success(computerUse ? "电脑操作已关闭" : "电脑操作已开启，直接说要做什么即可"))
                      .catch(report)
                  }
                >
                  <CursorMagicSelection className="size-3.5" strokeWidth={1.75} />
                </ToolButton>
              ) : null}
              <SpeechInput
                title="语音输入"
                aria-label="语音输入"
                onAudioRecorded={transcribeRecording}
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
        </div>
      </div>
    </div>
  );
}
