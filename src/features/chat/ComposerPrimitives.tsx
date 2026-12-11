import {
  useEffect,
  useMemo,
  useState,
  type ClipboardEvent,
  type ReactNode,
  type Ref,
} from "react";
import { applyFileDrag } from "../../lib/file-drag";
import { encodeBlobToBase64 } from "../../lib/image-encode";
import { invoke } from "../../lib/native";
import { useWorkspace } from "../../lib/store";
import { ImageLightbox } from "../../shared/ui/ImageLightbox";
import { Modal } from "../../shared/ui/Modal";
import { ParallaxImage } from "../../shared/ui/ParallaxImage";
import { toast } from "../../shared/ui/toast";
import { ArrowUp, CodeSimple, Plus, Square, X } from "../../shared/ui/icons";
import { FileTypeIcon } from "../shell/FileTypeIcon";
import { ALT_ENTER } from "./composerIO";
import {
  copyAttachmentTo,
  otherComposerTargets,
  type Attachment,
} from "./composerModel";

/** Orbit `AttachmentChip`. */
export function ComposerAttachmentChip({
  attachment,
  composerKey,
  onRemove,
}: {
  attachment: Attachment;
  composerKey: string;
  onRemove: () => void;
}) {
  const url = useMemo(
    () =>
      attachment.kind === "image" ? URL.createObjectURL(attachment.blob) : "",
    [attachment],
  );
  useEffect(
    () => () => {
      if (url) URL.revokeObjectURL(url);
    },
    [url],
  );
  const [preview, setPreview] = useState(false);
  const [dragPath, setDragPath] = useState(
    attachment.kind === "file" ? attachment.path : "",
  );
  const [copyOpen, setCopyOpen] = useState(false);
  const sessions = useWorkspace((state) => state.liveSessions);
  const targets = otherComposerTargets(composerKey, sessions);
  const image = attachment.kind === "image";
  useEffect(() => {
    if (attachment.kind !== "image") return;
    let cancelled = false;
    void encodeBlobToBase64(attachment.blob)
      .then((data) =>
        invoke<string>("stage_drag_file", { name: attachment.name, data }),
      )
      .then((path) => {
        if (!cancelled) setDragPath(path);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [attachment]);
  if (attachment.kind === "text") {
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
            <CodeSimple
              className="size-4 shrink-0 text-ink-3"
              strokeWidth={1.6}
            />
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
        className={`group relative flex min-w-0 items-center gap-1.5 rounded-md ${
          image ? "" : "bg-fill-strong py-0.5 pl-1 pr-1"
        }`}
        title={attachment.kind === "file" ? attachment.path : attachment.name}
        draggable={Boolean(dragPath)}
        onDragStart={(event) => {
          if (dragPath) applyFileDrag(event.dataTransfer, dragPath);
        }}
      >
        {image ? (
          <button
            type="button"
            aria-label={`全屏查看 ${attachment.name}`}
            onClick={() => setPreview(true)}
            className="shrink-0 cursor-zoom-in rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            <ParallaxImage
              src={url}
              alt=""
              draggable={false}
              className="size-9 rounded-lg object-cover"
            />
          </button>
        ) : (
          <>
            <span className="grid size-5 shrink-0 place-items-center">
              <FileTypeIcon name={attachment.name} isDir={false} size={16} />
            </span>
            <span className="min-w-0 max-w-[140px] truncate text-2xs leading-none text-ink-1">
              {attachment.name}
            </span>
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
            image
              ? "absolute -right-1 -top-1 size-5 bg-fill-strong opacity-100 shadow-sm backdrop-blur-sm"
              : "size-4 text-ink-3"
          }`}
        >
          <X className="size-3" strokeWidth={2} />
        </button>
        {copyOpen ? (
          <div className="absolute left-0 top-full z-30 mt-1 min-w-36 rounded-md border border-line bg-fill p-1 shadow-sm">
            {targets.length ? (
              targets.map((target) => (
                <button
                  key={target.key}
                  type="button"
                  className="block w-full truncate rounded px-2 py-1 text-left text-2xs text-ink-1 hover:bg-fill-strong"
                  onClick={() => {
                    copyAttachmentTo(target.key, attachment);
                    setCopyOpen(false);
                    toast.success(`已复制到 ${target.title}`, {
                      showTimestamp: false,
                    });
                  }}
                >
                  {target.title}
                </button>
              ))
            ) : (
              <p className="px-2 py-1 text-2xs text-ink-3">没有其他输入框</p>
            )}
          </div>
        ) : null}
      </div>
      {image && preview ? (
        <ImageLightbox
          src={url}
          alt={attachment.name}
          onClose={() => setPreview(false)}
        />
      ) : null}
    </>
  );
}

/** Orbit `ToolButton` — the square action chip in the composer toolbar row. */
export function ComposerToolButton({
  active,
  disabled,
  label,
  onClick,
  children,
}: {
  active?: boolean;
  disabled?: boolean;
  label: string;
  onClick?: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      disabled={disabled}
      onClick={onClick}
      className={`grid size-6.5 shrink-0 place-items-center rounded-md ${
        active
          ? "bg-selection-emphasis text-ink-1"
          : "bg-selection text-ink-3 hover:bg-selection-hover hover:text-ink-1"
      } disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-ink-3`}
    >
      {children}
    </button>
  );
}

/** Orbit `ComposerAction`: primary send / stop button shared across main and Team composers. */
export function ComposerAction({
  busy,
  steerMode,
  disabled,
  hasValue,
  onSend,
  onStop,
  stopLabel = "停止",
}: {
  busy: boolean;
  steerMode: boolean;
  disabled: boolean;
  hasValue: boolean;
  onSend: () => void;
  onStop: () => void;
  stopLabel?: string;
}) {
  if (disabled) {
    return (
      <button
        type="button"
        title="Send"
        aria-label="发送"
        disabled
        className="composer-send primary-action grid size-6.5 place-items-center rounded-md disabled:cursor-default"
      >
        <ArrowUp className="size-3.5" strokeWidth={2.25} />
      </button>
    );
  }
  if (busy) {
    return hasValue ? (
      <button
        type="button"
        title={
          steerMode
            ? `引导当前回复 (Enter) · 排队 (${ALT_ENTER})`
            : `排到本轮结束 (Enter) · 引导 (${ALT_ENTER})`
        }
        aria-label={steerMode ? "发送引导" : "发送排队"}
        onClick={onSend}
        className="composer-send primary-action grid size-6.5 place-items-center rounded-md"
      >
        <ArrowUp className="size-3.5" strokeWidth={2.25} />
      </button>
    ) : (
      <button
        type="button"
        title={stopLabel}
        aria-label={stopLabel}
        onClick={onStop}
        className="grid size-6.5 place-items-center rounded-control bg-ink-1 text-surface-canvas hover:bg-ink-1/90"
      >
        <Square className="size-2.5 fill-current" strokeWidth={0} />
      </button>
    );
  }
  return (
    <button
      type="button"
      title="Send"
      aria-label="发送"
      disabled={!hasValue}
      onClick={onSend}
      className="composer-send primary-action grid size-6.5 place-items-center rounded-md disabled:cursor-default"
    >
      <ArrowUp className="size-3.5" strokeWidth={2.25} />
    </button>
  );
}

/** Shared outer frame & `[data-composer-box]` glass card used by both main Composer and TeamComposer. */
export function ComposerBox({
  centered = false,
  hidden = false,
  beforeBox,
  palette,
  fileDrag = false,
  boxRef,
  onPaste,
  children,
}: {
  centered?: boolean;
  hidden?: boolean;
  beforeBox?: ReactNode;
  palette?: ReactNode;
  fileDrag?: boolean;
  boxRef?: Ref<HTMLDivElement>;
  onPaste?: (event: ClipboardEvent<HTMLDivElement>) => void;
  children: ReactNode;
}) {
  return (
    <div
      className={`relative mx-auto w-full max-w-4xl ${centered ? "" : "p-1.5 pt-0"}`}
      data-session-composer
    >
      {beforeBox}
      <div
        className="relative overflow-visible"
        hidden={hidden}
        inert={hidden ? true : undefined}
      >
        {palette ? (
          <div className="absolute inset-x-0 bottom-full z-30 mb-1">
            {palette}
          </div>
        ) : null}
        <div
          ref={boxRef}
          data-composer-box
          onPaste={onPaste}
          className={`relative z-10 rounded-lg border bg-fill-weak backdrop-blur-sm ${
            fileDrag
              ? "border-accent/60"
              : "border-line has-focus:border-line-strong"
          }`}
        >
          {fileDrag ? (
            <div className="pointer-events-none absolute inset-0 z-20 grid place-items-center rounded-lg bg-accent/8 text-xs text-ink-2">
              拖放文件以附加
            </div>
          ) : null}
          {children}
        </div>
      </div>
    </div>
  );
}
