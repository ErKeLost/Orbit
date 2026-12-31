import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { DisplayMessage, Part, PiMessage, Tool } from "../../lib/protocol";
import { formatTranscriptError, toolResultText, type Part as MessagePart, type ToolImage } from "../../lib/protocol";
import { getToolCodePresentation, MAX_CODE_PREVIEW_CHARS } from "../../lib/changes";
import { branchFromMessage, report } from "../../lib/rpc";
import { forkSession } from "../../lib/fork";
import { workspaceTabs } from "../shell/use-workspace-tabs";
import { Popover } from "../../shared/ui/Popover";
import {
  buildImageMenuItems,
  copyText,
  openContextMenu,
  type ContextMenuEntry,
} from "../../shared/ui/contextMenu";
import { useWorkspace } from "../../lib/store";
import { Markdown } from "../../components/Markdown";
import { CodeChange } from "../../components/LazyCodeChange";
import { WorkflowToolRow } from "./WorkflowCard";
import { InlineArtifact } from "../artifacts/ui/InlineArtifact";
import { GridReveal } from "../../shared/ui/GridReveal";
import { ImageActionsMenu } from "../../components/chat/ImageActions";
import { ImageLightbox } from "../../shared/ui/ImageLightbox";
import { ParallaxImage } from "../../shared/ui/ParallaxImage";
import { Shimmer } from "../../shared/ui/Shimmer";
import {
  Bot,
  Brain,
  Check,
  ChevronRight,
  CodeSimple,
  Copy,
  CursorMagicSelection,
  GitBranch,
  Quote,
  Loader,
  Minus,
  PenLine,
  RefreshCw,
  Search,
  Terminal,
  Wrench,
  X,
} from "../../shared/ui/icons";
import { FileTypeIcon } from "../shell/FileTypeIcon";
import { SiteLogo } from "./site-logo";
import { SourcesRow } from "./SourcesChip";
import { turnSources } from "./turn-sources";
import type { TranscriptGroup } from "./transcript-group";
import { WebSearchTool } from "./web-search";
import { useImageSrc } from "../../lib/media-src";
import { resultSites, urlHost, urlOrigin } from "./web-search-site";
import {
  buildTurnTimeline,
  formatWorkingDuration,
  workCategory,
  phaseTitle,
  projectTurn,
  proseSummary,
  isSearchWidget,
  isCodemodeCall,
  toolLabel,
  toolName,
  userImages,
  userText,
  type Phase,
  type TimelineSegment,
  type TurnStep,
} from "./turnModel";
import { splitQuotes } from "./quote";
import { QuoteCard } from "./QuoteCard";
import { setQuote } from "./quoteStore";
import { isTodoStep } from "./todos";
import { QuestionResult } from "./QuestionResult";
import { isPendingQuestion, isQuestionStep } from "./questionStep";

const clockFormatter = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });

/**
 * A read of an image returns its pixels plus a line of framing
 * (`Read image file [image/png]`), and flattened content adds `[图片]` where the
 * image was. Both are placeholders for something the preview already shows, so
 * they are dropped once the image is on screen.
 */
const IMAGE_RESULT_NOTE = /^(Read image file \[[^\]]*\]|\[图片\])$/
function withoutImageNotes(text: string) {
  const kept = text.split("\n").filter((line) => !IMAGE_RESULT_NOTE.test(line.trim()));
  return kept.join("\n").trim();
}
/** A tool that returned no pixels shares this, so the row allocates nothing. */
const EMPTY_IMAGES: ToolImage[] = [];

/**
 * 一条用户消息里能被 markdown 解析的正文上限。超过它就是一次大粘贴（/logs、
 * JSON、整份文件），解析成本按字符数爆炸，而读者在气泡里本来也只看开头，
 * 所以先按纯文本折叠，点「显示全部」才渲染剩下的。
 */
const HUGE_USER_MESSAGE_CHARS = 20_000;
const HUGE_USER_MESSAGE_PREVIEW_CHARS = 4_000;

/**
 * One image from a tool result. The bytes may still be in the session file
 * (`{session, at, ordinal}`, see `history::project`), so the source is resolved
 * here rather than in a `.map()` — the hook fetches only what is rendered.
 */
function PreviewImage({ image, path, label }: { image: ToolImage; path?: string; label: string }) {
  const src = useImageSrc(image);
  if (!src) {
    return <div aria-hidden className="h-24 w-32 animate-pulse rounded-xl border border-line bg-fill" />;
  }
  return (
    <ImageActionsMenu dataUrl={src} file={image.file} path={path}>
      <ParallaxImage
        intrinsic
        src={src}
        alt={label}
        loading="lazy"
        decoding="async"
        draggable={false}
        className="max-h-52 max-w-full rounded-xl object-contain"
      />
    </ImageActionsMenu>
  );
}
/** A read's path is only worth handing to the file manager when it is absolute. */
const isAbsolutePath = (path: string | undefined): path is string => Boolean(path && /^([/\\]|[A-Za-z]:)/.test(path));

function MessagePhoto({ src, alt, className, wrapperClassName }: { src: string; alt: string; className: string; wrapperClassName?: string }) {
  const [preview, setPreview] = useState(false);
  return (
    <>
      <button
        type="button"
        aria-label={`预览${alt}`}
        title="点击放大"
        className={`block min-w-0 cursor-zoom-in rounded-xl focus-visible:outline-2 focus-visible:outline-accent ${wrapperClassName ?? ""}`}
        onClick={(event) => {
          event.stopPropagation();
          setPreview(true);
        }}
        onContextMenu={(event) => {
          openContextMenu(event, {
            label: "图片操作",
            width: 216,
            items: buildImageMenuItems({ src, alt }),
          });
        }}
      >
        <ParallaxImage intrinsic={!wrapperClassName} src={src} alt={alt} decoding="async" draggable={false} className={className} />
      </button>
      {preview ? <ImageLightbox src={src} alt={alt} onClose={() => setPreview(false)} /> : null}
    </>
  );
}

const USER_PHOTO_SIZE = "aspect-square w-32 max-w-full shrink-0";

/** One attachment on a user message; the bytes may live in the session file. */
function UserPhoto({ part }: { part: MessagePart }) {
  const src = useImageSrc(part);
  if (!src) return <div aria-hidden className={`${USER_PHOTO_SIZE} animate-pulse rounded-xl bg-fill`} />;
  // Size the button so a row of attachments wraps at the chat bubble's edge.
  return <MessagePhoto src={src} alt="附件图片" className="h-full w-full rounded-xl object-cover" wrapperClassName={USER_PHOTO_SIZE} />;
}

/** An image that arrived inside the answer's prose (not a tool result). */
function InlineImage({ part }: { part: MessagePart }) {
  const src = useImageSrc(part);
  return src ? <MessagePhoto src={src} alt="会话图片" className="message-image my-1" /> : null;
}

function messageTime(message?: PiMessage) {
  const raw = message?.timestamp;
  if (typeof raw !== "number" || !Number.isFinite(raw)) return undefined;
  const ms = raw < 1e12 ? raw * 1000 : raw;
  return Math.abs(ms) <= 8.64e15 ? ms : undefined;
}

/* ---------------------------------------------------------------- fold rows */

/** Orbit `TurnRow`: animates a row into and out of the fold. */
function TurnRow({ folded, children, contentClassName = "pb-1" }: { folded: boolean; children: ReactNode | (() => ReactNode); contentClassName?: string }) {
  const [state, setState] = useState<"open" | "opening" | "closing" | "closed">(folded ? "closed" : "open");
  useLayoutEffect(() => {
    setState((current) => {
      if (folded) return current === "closed" || current === "closing" ? current : "closing";
      return current === "open" || current === "opening" ? current : "opening";
    });
  }, [folded]);
  useEffect(() => {
    if (state !== "opening" && state !== "closing") return;
    const timer = window.setTimeout(() => setState(folded ? "closed" : "open"), 350);
    return () => window.clearTimeout(timer);
  }, [state, folded]);
  if (folded && state === "closed") return null;
  return (
    <div
      className="zen-fold-item"
      data-fold-state={state}
      inert={folded}
      onAnimationEnd={(event) => {
        if (event.target === event.currentTarget) setState(folded ? "closed" : "open");
      }}
    >
      <div>
        <div className={contentClassName || undefined}>{typeof children === "function" ? children() : children}</div>
      </div>
    </div>
  );
}

function useElapsed(startedAt: number | undefined, running: boolean) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [running]);
  return startedAt == null ? null : Math.max(0, now - startedAt);
}

/** The line a turn's work folds behind (Orbit `WorkFoldLine`). */
function WorkFoldLine({
  title,
  live,
  settle = false,
  expandable,
  open,
  onToggle,
}: {
  title: ReactNode;
  live: boolean;
  settle?: boolean;
  expandable: boolean;
  open: boolean;
  onToggle: () => void;
}) {
  const label = live ? (
    <span className="flex min-w-0 flex-1 items-center">{title}</span>
  ) : (
    <span className={`min-w-0 flex-1 truncate font-sans text-sm text-ink-3 transition-colors duration-200 group-hover:text-ink-1${settle ? " orbit-settle-in" : ""}`}>{title}</span>
  );
  const row = `flex w-full min-w-0 items-center gap-1.5 px-4 pb-1 pt-1.5 text-left${open ? " zen-fold-drop" : ""}`;
  // The caret leads the line, hugging the left edge like the rest of the turn.
  if (!expandable) {
    return (
      <div className={`group ${row}`} role={live ? "status" : undefined} aria-live={live ? "polite" : undefined}>
        <span aria-hidden className="size-3.5 shrink-0" />
        {label}
      </div>
    );
  }
  return (
    <button type="button" aria-expanded={open} aria-label={open ? "收起过程" : "展开过程"} onClick={onToggle} className={`group ${row}`}>
      <ChevronRight
        className={`size-3.5 shrink-0 text-ink-3 transition-transform ${open ? "rotate-90" : ""}`}
        strokeWidth={1.75}
      />
      {label}
    </button>
  );
}

/* -------------------------------------------------------------- phase rows */

function PhaseIcon({ kind, className = "" }: { kind: Phase["kind"]; className?: string }) {
  const props = { className: `size-3.5 shrink-0 text-ink-3 ${className}`, strokeWidth: 1.75 };
  if (kind === "edit") return <PenLine {...props} />;
  if (kind === "research") return <Search {...props} />;
  if (kind === "run") return <Terminal {...props} />;
  if (kind === "agent") return <Bot {...props} />;
  if (kind === "computer") return <CursorMagicSelection {...props} />;
  // 思考阶段也有自己的图标，和其它阶段一样常驻；hover 时才换成展开箭头。
  if (kind === "think") return <Brain {...props} />;
  if (kind === "other") return <Wrench {...props} />;
  return <Minus {...props} />;
}

function ThinkingRow({ step }: { step: TurnStep }) {
  const [open, setOpen] = useState(false);
  const full = (step.text ?? "").trim();
  const text = proseSummary(full) || "Thinking";
  // A short block's summary *is* its text, so an expand affordance would print
  // the same words twice. Only a block that actually has more to show gets one.
  const expandable = full !== text;
  const pulse = step.live ? "zen-thinking-pulse" : "";
  const label = (
    <span className={`min-w-0 flex-1 truncate font-sans text-sm text-ink-3 transition-colors duration-200 group-hover:text-ink-2 ${pulse}`}>{text}</span>
  );
  return (
    <div className="flex min-w-0 flex-col">
      {expandable ? (
        <button
          type="button"
          aria-expanded={open}
          aria-label={open ? "收起思考" : `展开思考：${text}`}
          onClick={() => setOpen((value) => !value)}
          className="group flex min-w-0 items-center gap-1.5 py-1 text-left"
        >
          {label}
        </button>
      ) : (
        <div className="flex min-w-0 items-center gap-1.5 py-1">{label}</div>
      )}
      {open && expandable ? (
        <div className="orbit-expand-in min-w-0 pb-2">
          <Markdown className="agent-reasoning" content={full} links="panel" />
        </div>
      ) : null}
    </div>
  );
}

function NoteRow({ step }: { step: TurnStep }) {
  const [open, setOpen] = useState(false);
  const full = (step.text ?? "").trim();
  const text = proseSummary(full);
  const expandable = Boolean(text) && full !== text;
  const label = (
    <span className="min-w-0 flex-1 truncate font-sans text-sm text-ink-3 transition-colors duration-200 group-hover:text-ink-2">{text}</span>
  );
  return (
    <div className="flex min-w-0 flex-col">
      {expandable ? (
        <button type="button" aria-expanded={open} onClick={() => setOpen((value) => !value)} className="group flex min-w-0 items-center gap-1.5 py-1 text-left">
          {label}
        </button>
      ) : (
        <div className="flex min-w-0 items-center gap-1.5 py-1">{label}</div>
      )}
      {open && expandable ? (
        <div className="orbit-expand-in min-w-0 pb-2">
          <Markdown content={full} links="panel" />
        </div>
      ) : null}
    </div>
  );
}

/**
 * 写产物的工具调用，直接用**卡片**呈现。
 *
 * 它是这一行的结果本身：一排「已保存到产物」的文字对读者没有意义，他要的是
 * 点一下就能看见那页东西。失败的调用仍然走普通工具行——那时候可疑的是参数。
 */
function ArtifactToolRow({ part, tool }: { part: Part; tool: Tool }) {
  const args = part.arguments as { id?: unknown; kind?: unknown; title?: unknown } | undefined;
  const id = typeof tool.details?.id === "string" ? tool.details.id : typeof args?.id === "string" ? args.id : "";
  if (!id) return null;
  const kind = args?.kind === "html" ? "html" : "document";
  const title =
    typeof tool.details?.title === "string"
      ? tool.details.title
      : typeof args?.title === "string"
        ? args.title
        : id;
  return (
    <div className="flex min-w-0 flex-col py-1">
      <InlineArtifact card={{ id, kind, title }} />
    </div>
  );
}

/** A tool call in Orbit's "<Verb> <file chip>" form; opens onto its result. */
const ToolRow = memo(function ToolRow({ part, tools }: { part: Part; tools: Record<string, Tool> }) {
  const tool = tools[part.id ?? ""];
  const name = toolName(part, tools);
  const codemode = isCodemodeCall(part, tools);
  const script = codemode && typeof part.arguments?.code === "string" ? part.arguments.code : undefined;
  const [open, setOpen] = useState(false);
  const { action, target, file, web, href } = toolLabel(part, tools);
  // A fetch names one site: its logo leads the row. A search only knows its
  // query, so the *returned* sites' logos are appended once the result lands.
  const siteOrigin = web && href ? urlOrigin(href) : undefined;
  const siteHost = web && href ? urlHost(href) : undefined;
  const failed = Boolean(tool?.isError);
  const running = Boolean(tool?.running);
  const rawResult = useMemo(() => toolResultText(tool?.result), [tool?.result]);
  // Reads of images, PDFs, exports: anything the tool handed back as pixels is
  // shown here rather than described. Only the image tool renders its own card.
  // (Not memoized: the compiler gives up on the whole row when a memo's deps are
  // narrower than the value it reads, and the data URLs are cached by object.)
  const previews = failed ? EMPTY_IMAGES : tool?.images ?? EMPTY_IMAGES;
  // 状态行的小缩略图也用同一套解析：历史图片的字节在会话文件里。
  const firstPreview = useImageSrc(previews[0]);
  const resultText = previews.length ? withoutImageNotes(rawResult) : rawResult;
  const previewPath = typeof part.arguments?.path === "string" && isAbsolutePath(part.arguments.path) ? part.arguments.path : undefined;
  const searched = useMemo(() => (web && !href && !failed ? resultSites(resultText) : []), [web, href, failed, resultText]);
  const request = useMemo(() => part.argsText ?? JSON.stringify(part.arguments ?? {}), [part.argsText, part.arguments]);
  const code = useMemo(
    () => (open && !failed ? getToolCodePresentation(name, part.arguments ?? {}, resultText, tool?.details) : {}),
    [open, failed, name, part.arguments, resultText, tool?.details],
  );
  const fileName = target.split(/[\\/]/).filter(Boolean).at(-1) ?? target;
  const actionTone = failed ? "text-negative" : "text-ink-3";
  const targetTone = failed ? "text-negative" : "text-ink-2";
  const patch = failed ? undefined : tool?.details?.patch;
  // patch 的增删行数扫两遍全量 diff：流式时这一行每帧重渲染，没必要重算。
  const { additions, deletions } = useMemo(() => {
    if (!patch) return { additions: 0, deletions: 0 };
    let add = 0;
    let del = 0;
    for (const line of patch.split("\n")) {
      if (/^\+(?!\+\+)/.test(line)) add += 1;
      else if (/^-(?!--)/.test(line)) del += 1;
    }
    return { additions: add, deletions: del };
  }, [patch]);
  return (
    <div className="flex min-w-0 flex-col">
      <button
        type="button"
        aria-expanded={open}
        aria-label={`${failed ? "失败的" : ""}工具调用：${action} ${target}`}
        onClick={() => setOpen((value) => !value)}
        className="group flex min-w-0 items-center gap-1.5 py-1 text-left"
      >
        <span className="zen-step-icon grid size-3.5 shrink-0 place-items-center">
          {running ? (
            <Loader className="size-3.5 shrink-0 animate-spin text-ink-3" strokeWidth={1.75} />
          ) : codemode ? (
            <CodeSimple className={`size-3.5 shrink-0 ${failed ? "text-negative/70" : ""}`} strokeWidth={1.75} />
          ) : (
            <PhaseIcon kind={workCategory(name)} className={failed ? "text-negative/70" : ""} />
          )}
        </span>
        <span className="flex min-w-0 flex-1 items-center gap-1.5 font-mono text-ui">
          <span className={`shrink-0 font-sans text-sm ${actionTone}`}>{action}</span>
          {target || web ? (
            web && href ? (
              <span className={`-my-0.5 flex min-w-0 max-w-full items-center gap-1 rounded bg-fill px-1 py-0.5 group-hover:bg-fill-strong ${targetTone}`} title={siteHost ? `${siteHost} · ${target}` : target}>
                {siteOrigin ? <SiteLogo origin={siteOrigin} /> : null}
                {siteHost ? <span className="shrink-0 font-sans text-2xs text-ink-3">{siteHost}</span> : null}
                {target ? <span className="min-w-0 truncate">{target}</span> : null}
              </span>
            ) : file ? (
              <span className={`-my-0.5 flex min-w-0 max-w-full items-center gap-1 rounded bg-fill px-1 py-0.5 group-hover:bg-fill-strong ${targetTone}`} title={target}>
                {firstPreview ? (
                  <ParallaxImage deferUntilHover src={firstPreview} alt="" className="size-4 shrink-0 rounded-xs object-cover" draggable={false} />
                ) : (
                  <FileTypeIcon name={fileName} isDir={false} />
                )}
                <span className="min-w-0 truncate">{target}</span>
              </span>
            ) : (
              <span className={`flex min-w-0 flex-1 items-center pl-1 ${targetTone}`} title={target}>
                <span className="min-w-0 truncate">{target}</span>
              </span>
            )
          ) : null}
          {searched.length ? (
            <span className="flex shrink-0 items-center gap-1 pl-0.5" title={searched.join(" · ")}>
              {searched.map((host) => <SiteLogo key={host} origin={`https://${host}`} />)}
            </span>
          ) : null}
          {additions || deletions ? (
            <span className="shrink-0 font-sans text-2xs font-semibold tabular-nums">
              <span className="text-diff-add-fg">+{additions}</span> <span className="text-diff-del-fg">-{deletions}</span>
            </span>
          ) : null}
        </span>
        {!running && typeof tool?.durationMs === "number" && tool.durationMs >= 1000 ? (
          <span className="shrink-0 font-sans text-2xs tabular-nums text-ink-3" title={`工具执行耗时 ${tool.durationMs} ms`}>
            {(tool.durationMs / 1000).toFixed(1)}s
          </span>
        ) : null}
        {failed ? <X className="size-3.5 shrink-0 text-negative" strokeWidth={2} /> : null}
        <ChevronRight className={`size-3.5 shrink-0 text-ink-3 opacity-0 transition-[opacity,transform] group-hover:opacity-100 ${open ? "rotate-90 opacity-100" : ""}`} strokeWidth={1.75} />
      </button>
      {previews.length ? (
        <div className="orbit-expand-in flex flex-wrap gap-1.5 py-1 pl-5">
          {previews.map((image, index) => (
            <PreviewImage key={`${part.id ?? "preview"}-${index}`} image={image} path={previewPath} label={`${fileName} 预览`} />
          ))}
        </div>
      ) : null}
      {open && codemode ? <div className="orbit-expand-in"><CodemodeDetail script={script} output={resultText} running={running} tone={failed ? "text-negative/80" : "text-ink-2"} /></div> : null}
      {open && !codemode ? (
        <div className="orbit-expand-in min-w-0 pb-1.5">
          {code.request ? <CodeChange change={code.request} compact /> : null}
          {!code.request && !code.result ? (
            <pre className="mt-1 max-h-64 min-w-0 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-fill-weak px-2.5 py-2 font-mono text-xs leading-5 text-ink-2">{request}</pre>
          ) : null}
          {code.result && !running ? <CodeChange change={code.result} compact /> : null}
          {!code.result && !previews.length && (resultText || !running) ? (
            <pre
              className={`mt-1 max-h-72 min-w-0 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-fill-weak px-2.5 py-2 font-mono text-xs leading-5 ${
                failed ? "text-negative/80" : "text-ink-2"
              }`}
            >
              {resultText || "未返回输出"}
            </pre>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}, (previous, next) => {
  // 工具批量更新会换掉整张 tools map；这一行只看自己的那条工具对象。
  if (previous.part !== next.part) return false;
  const id = previous.part.id ?? "";
  return previous.tools[id] === next.tools[id];
});

const CODEMODE_RESULT_HEADER = /^Script (?:completed|failed)\nWall time [\d.]+ seconds\nOutput:\n/;

/**
 * An opened codemode row: the script as highlighted JavaScript, then its output
 * without pi's "Script completed / Wall time" header, which the row's own
 * status and timer already say.
 */
function CodemodeDetail({ script, output, running, tone }: { script?: string; output: string; running: boolean; tone: string }) {
  const body = output.replace(CODEMODE_RESULT_HEADER, "").replace(/^\n+/, "");
  return (
    <div className="min-w-0 pb-1.5">
      {script !== undefined ? (
        script.length <= MAX_CODE_PREVIEW_CHARS ? (
          <CodeChange change={{ kind: "file", contents: script, name: "script.js", label: false }} compact />
        ) : (
          <pre className="mt-1 max-h-64 min-w-0 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-fill-weak px-2.5 py-2 font-mono text-xs leading-5 text-ink-2">{script}</pre>
        )
      ) : null}
      {!running ? (
        <pre className={`mt-1 max-h-72 min-w-0 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-fill-weak px-2.5 py-2 font-mono text-xs leading-5 ${tone}`}>{body || "未返回输出"}</pre>
      ) : null}
    </div>
  );
}

function GeneratedImageStep({ part, tools }: { part: Part; tools: Record<string, Tool> }) {
  const tool = tools[part.id ?? ""];
  const prompt = typeof part.arguments?.prompt === "string" ? part.arguments.prompt : undefined;
  const aspectArg = typeof part.arguments?.aspect === "string" ? /^(\d+):(\d+)$/.exec(part.arguments.aspect) : null;
  const parsedAspect = aspectArg ? Number(aspectArg[1]) / Number(aspectArg[2]) : NaN;
  const knownAspect = Number.isFinite(parsedAspect) && parsedAspect > 0 ? parsedAspect : undefined;
  const images = tool?.images ?? EMPTY_IMAGES;
  if (tool?.isError) return <ToolRow part={part} tools={tools} />;
  return (
    <div className="tool-image-generation">
      {images.length === 0 ? (
        <GeneratedImage src={null} knownAspect={knownAspect} prompt={prompt} />
      ) : (
        images.map((image, index) => (
          <GeneratedImageItem
            key={`${part.id ?? "image"}-${index}`}
            image={image}
            path={tool?.image?.paths?.[index]}
            knownAspect={knownAspect}
            prompt={index === 0 ? prompt : undefined}
          />
        ))
      )}
    </div>
  );
}

/** Resolves one generated image (possibly still in the session file) and wraps it. */
function GeneratedImageItem({
  image,
  path,
  knownAspect,
  prompt,
}: {
  image: ToolImage;
  path?: string;
  knownAspect?: number;
  prompt?: string;
}) {
  const src = useImageSrc(image);
  return (
    <ImageActionsMenu dataUrl={src ?? null} file={image.file} path={path} prompt={prompt}>
      <GeneratedImage src={src ?? null} knownAspect={knownAspect} prompt={prompt} />
    </ImageActionsMenu>
  );
}

function GeneratedImage({ src, knownAspect, prompt }: { src: string | null; knownAspect?: number; prompt?: string }) {
  const [measured, setMeasured] = useState<{ src: string; aspect: number }>();
  const aspect = (measured?.src === src ? measured.aspect : undefined) ?? knownAspect ?? 1;
  // 限宽展示：横向图不超 416px，竖向图按比例收窄（高度不超 416px）。
  const factor = Math.min(Math.max(aspect, 0.4), 1);
  const width = `min(100%, ${Math.round(416 * factor)}px)`;
  if (!src) return <GridReveal aspect={aspect} caption={prompt} style={{ width }} />;

  return (
    <ParallaxImage
      src={src}
      alt={prompt ?? "生成的图片"}
      decoding="async"
      draggable={false}
      className="block rounded-2xl bg-muted object-contain [corner-shape:squircle]"
      style={{ width, aspectRatio: aspect }}
      onImageLoad={({ naturalWidth, naturalHeight }) => {
        if (naturalWidth && naturalHeight) setMeasured({ src, aspect: naturalWidth / naturalHeight });
      }}
    />
  );
}

function StepRow({ step, tools }: { step: TurnStep; tools: Record<string, Tool> }) {
  if (step.kind === "think") return <ThinkingRow step={step} />;
  if (step.kind === "note") return <NoteRow step={step} />;
  if (step.kind === "image" && step.part?.type === "toolCall") return <GeneratedImageStep part={step.part} tools={tools} />;
  if (step.kind === "image" && step.part) return <InlineImage part={step.part} />;
  if (step.part) {
    if (isTodoStep(step, tools)) return null;
    if (isQuestionStep(step, tools) && step.part) {
      if (isPendingQuestion(step, tools)) return null;
      const questionTool = tools[step.part.id ?? ""];
      if (questionTool?.isError && !String(questionTool.result ?? "").includes("dismissed this question")) return <ToolRow part={step.part} tools={tools} />;
      return <QuestionResult part={step.part} tool={questionTool} />;
    }
    // 产物写完就是那张卡片；还在跑或者失败的时候仍然是一行工具调用。
    const tool = tools[step.part.id ?? ""];
    if (isSearchWidget(step.part, tools)) {
      return (
        <div className="py-1">
          <WebSearchTool part={step.part} tools={tools} />
        </div>
      );
    }
    if (toolName(step.part, tools) === "write_artifact" && tool && !tool.running && !tool.isError)
      return <ArtifactToolRow part={step.part} tool={tool} />;
    if (toolName(step.part, tools) === "run_workflow")
      return <WorkflowToolRow part={step.part} tools={tools} />;
    return <ToolRow part={step.part} tools={tools} />;
  }
  return null;
}

/**
 * A work group in the ordered timeline. It is only the tool/thinking batch —
 * it never owns assistant prose. The summary row stays visible while the group
 * is in the timeline; its individual steps (tools, thinking) open/close on
 * their own (global fold + per-group toggle), without affecting prose.
 */
const PhaseGroup = memo(function PhaseGroup({ phase, tools, live, defaultOpen = false }: { phase: Phase; tools: Record<string, Tool>; live: boolean; defaultOpen?: boolean }) {
  const [override, setOverride] = useState<boolean | null>(null);
  const hasWorkflow = phase.steps.some((step) => step.part && toolName(step.part, tools) === "run_workflow");
  const hasCodemode = phase.steps.some((step) => isCodemodeCall(step.part, tools));
  // The turn's fold (AssistantTurn's TurnRow) wraps the whole rail, so the group
  // keeps its own layout while that wrapper animates it shut.
  if (phase.steps.length === 1 && phase.kind !== "think" && !phase.headline) {
    if (isPendingQuestion(phase.steps[0], tools)) return null;
    if (isQuestionStep(phase.steps[0], tools)) return <div className="zen-phase-group min-w-0"><StepRow step={phase.steps[0]} tools={tools} /></div>;
    return (
      <div className="zen-phase-group flex min-w-0 items-start gap-1.5">
        <PhaseIcon kind={phase.kind} className="mt-[7px]" />
        <div className="min-w-0 flex-1">
          <StepRow step={phase.steps[0]} tools={tools} />
        </div>
      </div>
    );
  }
  if (phase.steps.length === 0 && phase.headline?.text) {
    return (
      <div className="zen-phase-group flex min-w-0 items-start gap-1.5">
        <PhaseIcon kind={phase.kind} className="mt-[7px]" />
        <div className="min-w-0 flex-1">
          <Markdown content={phase.headline.text} animated={phase.headline.live === true} links="panel" />
        </div>
      </div>
    );
  }
  // Auto-open workflow/codemode groups; handing the user their own toggle
  // also keeps a settled turn light on long conversations.
  const open = override ?? (defaultOpen || hasWorkflow || hasCodemode);
  const title = phaseTitle(phase, tools, live);
  const label = live ? (
    <Shimmer className="min-w-0 truncate font-sans text-sm" duration={1.6}>{title}</Shimmer>
  ) : (
    <span className="min-w-0 flex-1 truncate font-sans text-sm text-ink-3 transition-colors duration-200 group-hover:text-ink-1">{title}</span>
  );
  return (
    <div className="zen-phase-group flex min-w-0 flex-col">
      <button
        type="button"
        aria-expanded={open}
        aria-label={open ? `收起 ${title} 的步骤` : `展开 ${title} 的步骤`}
        onClick={() => setOverride(!open)}
        className="group flex w-full min-w-0 items-center gap-1.5 py-1 text-left"
      >
        <span className="relative flex size-3.5 shrink-0 items-center justify-center">
          <PhaseIcon kind={phase.kind} className="group-hover:opacity-0" />
          <ChevronRight
            className={`absolute size-3.5 text-ink-3 opacity-0 transition-transform duration-200 group-hover:opacity-100 ${open ? "rotate-90" : ""}`}
            strokeWidth={1.75}
          />
        </span>
        {label}
      </button>
      <div className="zen-phase-body" data-open={open}>
        {open ? (
          <div className={live ? "zen-phase-live" : undefined}>
            <div className="flex min-w-0 flex-col">
              {phase.steps.map((step) => (
                <div key={step.key} className="zen-phase-step">
                  <StepRow step={step} tools={tools} />
                </div>
              ))}
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}, (previous, next) => {
  // 流式期间每个 token 都会重建整条 timeline；内容没变的旧阶段行直接跳过重渲染。
  if (previous.live !== next.live || previous.defaultOpen !== next.defaultOpen) return false;
  const a = previous.phase;
  const b = next.phase;
  if (a.key !== b.key || a.kind !== b.kind) return false;
  if (a.headline?.key !== b.headline?.key || a.headline?.text !== b.headline?.text || a.headline?.live !== b.headline?.live) return false;
  if (a.steps.length !== b.steps.length) return false;
  for (let index = 0; index < a.steps.length; index += 1) {
    const before = a.steps[index]!;
    const after = b.steps[index]!;
    if (before.key !== after.key || before.kind !== after.kind || before.text !== after.text || before.part !== after.part || before.live !== after.live) return false;
    // 工具状态按 id 比较：工具批量更新会换整张 map，但其它行的工具对象引用没变。
    const id = before.part?.id ?? "";
    if (id && previous.tools[id] !== next.tools[id]) return false;
  }
  return true;
});

/**
 * Ordered timeline: prose paragraphs and work groups in the order they
 * happened. Work lives inside the turn's single fold; the final answer is
 * rendered by its own timeline outside it. When the fold closes, narration
 * prose folds with the work groups and only the answer stays on screen.
 */
const ActivityPhases = memo(function ActivityPhases({
  timeline,
  tools,
  done,
  defaultOpen = false,
  onContextMenuItems,
}: {
  timeline: TimelineSegment[];
  tools: Record<string, Tool>;
  done: boolean;
  defaultOpen?: boolean;
  /** Context menu for assistant prose segments (the final answer carries copy/branch/quote). */
  onContextMenuItems?: () => ContextMenuEntry[];
}) {
  const lastWorkIndex = useMemo(() => {
    for (let index = timeline.length - 1; index >= 0; index -= 1) {
      if (timeline[index]?.kind === "work") return index;
    }
    return -1;
  }, [timeline]);
  return (
    <div className="flex min-w-0 flex-col gap-1 px-4">
      {timeline.map((segment, index) => segment.kind === "work" ? (
        <PhaseGroup
          key={segment.key}
          phase={segment.phase}
          tools={tools}
          live={!done && index === lastWorkIndex}
          defaultOpen={defaultOpen}
        />
      ) : segment.step.kind === "note" ? (
        <div
          key={segment.key}
          data-selectable-agent-response={segment.step.key}
          data-chat-message={segment.step.key}
          data-chat-message-role="assistant"
          className={`min-w-0 text-ink-1 ${segment.answer ? "pt-3" : "py-1"}`}
        >
          {/* 只给正在流式输出的尾部正文挂动画：历史旁白不能因为 answered 翻转
              被重新标成 streaming（会重挂载 Markdown 并重播入场动画）。 */}
          <Markdown content={segment.step.text ?? ""} animated={segment.step.live === true} links="panel" contextMenuItems={segment.answer ? onContextMenuItems : undefined} />
        </div>
      ) : segment.step.part ? (
        <div key={segment.key} className="px-0 py-1">
          <StepRow step={segment.step} tools={tools} />
        </div>
      ) : null)}
    </div>
  );
});

/**
 * Compatibility wrapper for callers/tests that still hand `ActivityPhases`
 * raw work steps instead of a projected timeline.
 */
export function WorkSteps({ steps, tools, done, openSteps = false }: {
  steps: TurnStep[];
  tools: Record<string, Tool>;
  done: boolean;
  openSteps?: boolean;
}) {
  const timeline = useMemo(() => buildTurnTimeline(steps, tools), [steps, tools]);
  return <ActivityPhases timeline={timeline} tools={tools} done={done} defaultOpen={openSteps} />;
}

/* ---------------------------------------------------------------- footers */

function CopyButton({ text, label = "复制回复" }: { text: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | null>(null);
  useEffect(() => () => { if (timer.current != null) window.clearTimeout(timer.current); }, []);
  return (
    <button
      type="button"
      title={copied ? "已复制" : label}
      aria-label={copied ? "已复制" : label}
      className="-ml-1 rounded-sm p-1 text-ink-3 transition-[background-color,color] duration-150 hover:bg-hover hover:text-ink-1 active:bg-hover-strong"
      onClick={(event) => {
        event.stopPropagation();
        void navigator.clipboard.writeText(text).then(() => {
          setCopied(true);
          if (timer.current != null) window.clearTimeout(timer.current);
          timer.current = window.setTimeout(() => setCopied(false), 2000);
        }).catch(() => undefined);
      }}
    >
      {copied ? <Check className="size-3.5" strokeWidth={1.75} /> : <Copy className="size-3.5" strokeWidth={1.75} />}
    </button>
  );
}

function BranchButton({ message }: { message: PiMessage }) {
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const runtimeTarget = useWorkspace((state) => state.runtimeTarget);
  const sessionFile = useWorkspace((state) => state.state?.sessionFile ?? "");
  const cwd = useWorkspace((state) => state.cwd);
  const canInPlace = useWorkspace((state) => state.connection === "online" && !state.transcript.running && !state.transcript.compacting);
  const canDesktopFork = runtimeTarget === "desktop" && Boolean(sessionFile && cwd);

  const runFork = async (mode: "same_cwd" | "worktree") => {
    setOpen(false);
    setBusy(true);
    try {
      const result = await forkSession({
        sourcePath: sessionFile,
        cwd,
        mode,
        uptoTimestamp: typeof message.timestamp === "number" ? message.timestamp : undefined,
        uptoRole: message.role,
        copyUncommitted: true,
      });
      await workspaceTabs.openSession({ path: result.sessionPath, cwd: result.cwd });
    } catch (error) {
      report(error);
    } finally {
      setBusy(false);
    }
  };

  return (
    <span className="relative inline-flex">
      <button
        ref={buttonRef}
        type="button"
        title={busy ? "正在创建分支" : "分叉会话（当前目录 / Git Worktree）"}
        aria-label={busy ? "正在创建分支" : "分支到新聊天"}
        disabled={(!canDesktopFork && !canInPlace) || busy}
        className="rounded-sm p-1 text-ink-3 transition-[background-color,color] duration-150 hover:bg-hover hover:text-ink-1 active:bg-hover-strong disabled:opacity-40 disabled:hover:bg-transparent"
        onClick={() => {
          if (canDesktopFork) {
            setOpen((prev) => !prev);
          } else {
            setBusy(true);
            void branchFromMessage(message).catch(report).finally(() => setBusy(false));
          }
        }}
      >
        <GitBranch className="size-3.5" strokeWidth={1.75} />
      </button>
      {open ? (
        <Popover anchor={buttonRef} side="top" align="start" width={236} onDismiss={() => setOpen(false)} className="p-1.5">
          <button
            type="button"
            onClick={() => void runFork("same_cwd")}
            className="flex w-full flex-col items-start rounded-control px-2.5 py-1.5 text-left transition-colors duration-120 hover:bg-hover"
          >
            <span className="text-xs font-medium text-ink-1">在当前目录分叉</span>
            <span className="text-2xs text-ink-3">新标签打开，保留至此轮历史</span>
          </button>
          <button
            type="button"
            onClick={() => void runFork("worktree")}
            className="flex w-full flex-col items-start rounded-control px-2.5 py-1.5 text-left transition-colors duration-120 hover:bg-hover"
          >
            <span className="text-xs font-medium text-ink-1">在新 Git Worktree 中分叉</span>
            <span className="text-2xs text-ink-3">独立检出并复制当前未提交改动</span>
          </button>
          {canInPlace ? (
            <>
              <div role="separator" className="my-1 h-px bg-stroke" />
              <button
                type="button"
                onClick={() => {
                  setOpen(false);
                  setBusy(true);
                  void branchFromMessage(message).catch(report).finally(() => setBusy(false));
                }}
                className="flex w-full flex-col items-start rounded-control px-2.5 py-1.5 text-left transition-colors duration-120 hover:bg-hover"
              >
                <span className="text-2xs text-ink-2">原地切换分支（Pi 原生）</span>
              </button>
            </>
          ) : null}
        </Popover>
      ) : null}
    </span>
  );
}

/** Orbit `TurnDuration`: copy · branch · • model worked for · • time. */
function TurnFooter({
  copyText,
  last,
  label,
  labelHidden,
  completedAt,
  className,
}: {
  copyText: string;
  last?: PiMessage;
  label: string;
  labelHidden: boolean;
  completedAt?: number;
  className?: string;
}) {
  const dot = <span aria-hidden className="size-[3px] shrink-0 rounded-full bg-fill-strong" />;
  return (
    <div aria-label={label} className={`flex w-full min-w-0 max-w-full items-center gap-2.5 overflow-hidden px-4 pb-3 pt-1 font-sans text-sm text-ink-3${className ? ` ${className}` : ""}`}>
      <span className="flex shrink-0 items-center gap-1">
        {copyText ? (
          <button
            type="button"
            title="引用"
            aria-label="引用这条回复"
            className="rounded-sm p-1 text-ink-3 transition-[background-color,color] duration-150 hover:bg-hover hover:text-ink-1 active:bg-hover-strong"
            onClick={() => setQuote({ role: "assistant", text: copyText })}
          >
            <Quote className="size-3.5" strokeWidth={1.75} />
          </button>
        ) : null}
        {copyText ? <CopyButton text={copyText} /> : <Check className="size-3.5" strokeWidth={1.75} />}
        {last ? <BranchButton message={last} /> : null}
      </span>
      {labelHidden ? null : (
        <span className="flex min-w-0 items-center gap-2.5">
          {dot}
          <span className="min-w-0 truncate" title={label}>{label}</span>
        </span>
      )}
      {completedAt != null ? (
        <span className="flex shrink-0 items-center gap-2.5">
          {dot}
          <span className="shrink-0 whitespace-nowrap text-ink-3 tabular-nums">{clockFormatter.format(new Date(completedAt))}</span>
        </span>
      ) : null}
    </div>
  );
}

/* ---------------------------------------------------------------- messages */

/** 估算单行视觉宽度（中文/全角按 2 列算），避免 40 字中文折成两行却仍挂 `rounded-full` 变大药丸。 */
function visualTextWidth(value: string): number {
  let width = 0;
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    width += code >= 0x1100 && (
      code <= 0x115f ||
      code === 0x2329 ||
      code === 0x232a ||
      (code >= 0x2e80 && code <= 0xa4cf && code !== 0x303f) ||
      (code >= 0xac00 && code <= 0xd7a3) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xfe10 && code <= 0xfe19) ||
      (code >= 0xfe30 && code <= 0xfe6f) ||
      (code >= 0xff00 && code <= 0xff60) ||
      (code >= 0xffe0 && code <= 0xffe6) ||
      code >= 0x20000
    )
      ? 2
      : 1;
  }
  return width;
}

/** Orbit `UserMessageBlock` in its chat layout. */
const UserMessage = memo(function UserMessage({ item }: { item: DisplayMessage }) {
  const timestamp = messageTime(item.message);
  const split = splitQuotes(userText(item.message));
  const text = split.body;
  const quotes = split.quotes;
  const quotedText = quotes.map((quote) => quote.text).join("\n");
  const photos = userImages(item.message);
  const [expanded, setExpanded] = useState(false);
  const [clamped, setClamped] = useState(false);
  const textRef = useRef<HTMLDivElement | null>(null);
  const singleLine = !text.includes("\n") && visualTextWidth(text) < 42;
  // 大粘贴不走 markdown：既避免解析整段大文本，也避免把几十万个节点塞进气泡。
  const huge = text.length > HUGE_USER_MESSAGE_CHARS;
  const shown = huge && !expanded ? `${text.slice(0, HUGE_USER_MESSAGE_PREVIEW_CHARS)}\n…` : text;
  const userMenuItems = useCallback((): ContextMenuEntry[] => {
    const items: ContextMenuEntry[] = [];
    // 解析放回调里：打开菜单才做一次，且不让 memo 依赖 render 期新建的数组。
    const { quotes: sent, body } = splitQuotes(userText(item.message));
    const quoted = sent.map((quote) => quote.text).join("\n");
    if (body || quoted) {
      items.push({
        label: "引用这条消息",
        icon: <Quote strokeWidth={1.75} />,
        onSelect: () => setQuote({ role: "user", text: [quoted, body].filter(Boolean).join("\n") }),
      });
    }
    return items;
  }, [item]);
  useLayoutEffect(() => {
    const el = textRef.current;
    if (el) setClamped(el.scrollHeight > el.clientHeight + 1);
  }, [text]);
  return (
    <div data-prompt-anchor={item.id} className="user-message-row group/usermsg flex flex-col items-end overflow-visible pl-14 pr-4 pt-4">
      <div className="user-message-hover-zone flex w-fit min-w-0 max-w-full flex-col items-end overflow-visible">
        {quotes.length ? (
          <div className="mb-1.5 flex max-w-full flex-wrap justify-end gap-1.5">
            {quotes.map((quote, index) => (
              <QuoteCard key={`${index}:${quote.text}`} text={quote.text} lines={4} />
            ))}
          </div>
        ) : null}
        {photos.length ? (
          <div className="mb-1 flex max-w-full flex-wrap justify-end gap-1.5">
            {photos.map((photo, index) => (
              <UserPhoto key={`${photo.id ?? "photo"}-${index}`} part={photo} />
            ))}
          </div>
        ) : null}
        {text ? (
          <div
            data-chat-message={item.id}
            data-chat-message-role="user"
            className={`user-message-bubble relative w-fit min-w-0 max-w-[min(100%,34rem)] border border-line bg-surface-card px-4 py-2 font-sans text-ink-1 transition-[background-color,border-color,box-shadow] duration-200 dark:bg-surface-raised ${
              singleLine ? "rounded-full" : "rounded-xl"
            }`}
          >
            {/* 提示词按 markdown 渲染：读者自己写的列表、代码块、链接、表格在气泡里
                就应该是它们的样子。折叠仍然靠高度裁切——markdown 的块级子元素让
                `-webkit-line-clamp` 数不准行，`max-h` + `scrollHeight` 测得到。 */}
            <div
              ref={textRef}
              data-selectable-agent-response={item.id}
              className={`user-message-markdown min-w-0 break-words ${expanded ? "" : "max-h-20 overflow-hidden"}`}
            >
              {huge ? (
                <pre
                  onContextMenu={(event) => {
                    openContextMenu(event, {
                      label: "用户消息操作",
                      width: 224,
                      items: [
                        { label: "复制消息", icon: <Copy strokeWidth={1.75} />, onSelect: () => copyText(text, "已复制消息") },
                        ...userMenuItems(),
                      ],
                    });
                  }}
                  className="min-w-0 whitespace-pre-wrap break-words font-sans text-ui leading-5 text-ink-1"
                >
                  {shown}
                </pre>
              ) : (
                <Markdown content={text} links="panel" contextMenuItems={userMenuItems} />
              )}
            </div>
            {clamped && !expanded ? (
              <button type="button" className="mt-1 text-xs text-ink-3 hover:text-ink-1" onClick={() => setExpanded(true)}>
                显示全部
              </button>
            ) : null}
          </div>
        ) : null}
        <div className="user-message-actions flex h-6 shrink-0 items-center gap-1 pt-1 text-ink-3">
          {text || quotedText ? (
            <button
              type="button"
              title="引用"
              aria-label="引用"
              className="rounded-sm p-1 transition-[background-color,color] duration-150 hover:bg-hover hover:text-ink-1 active:bg-hover-strong"
              onClick={() => setQuote({ role: "user", text: [quotedText, text].filter(Boolean).join("\n") })}
            >
              <Quote className="size-3.5" strokeWidth={1.75} />
            </button>
          ) : null}
          {text ? <CopyButton text={text} label="复制消息" /> : null}
          {timestamp !== undefined ? (
            <time className="shrink-0 whitespace-nowrap text-xs text-ink-3 tabular-nums" dateTime={new Date(timestamp).toISOString()}>
              {clockFormatter.format(new Date(timestamp))}
            </time>
          ) : null}
        </div>
      </div>
    </div>
  );
});

function BashExecution({ message }: { message: PiMessage }) {
  const status = message.cancelled ? "已取消" : message.exitCode === 0 ? "完成" : message.exitCode == null ? "" : `退出 ${message.exitCode}`;
  const command = message.command ?? "";
  const output = message.output ?? "";
  return (
    <div
      className="px-4 py-1"
      onContextMenu={(event) => {
        const items: ContextMenuEntry[] = [];
        if (command) {
          items.push({
            label: "复制命令",
            icon: <Terminal strokeWidth={1.75} />,
            onSelect: () => copyText(command, "已复制命令"),
          });
        }
        if (output) {
          items.push({
            label: "复制输出",
            icon: <Copy strokeWidth={1.75} />,
            onSelect: () => copyText(output, "已复制输出"),
          });
        }
        if (command || output) {
          const full = [command ? `$ ${command}` : "", output].filter(Boolean).join("\n");
          items.push(
            { type: "separator" },
            {
              label: "复制命令与输出",
              icon: <Copy strokeWidth={1.75} />,
              onSelect: () => copyText(full, "已复制命令与输出"),
            },
            {
              label: "引用到对话",
              icon: <Quote strokeWidth={1.75} />,
              onSelect: () => setQuote({ role: "assistant", text: `\`\`\`sh\n${full}\n\`\`\`` }),
            },
          );
        }
        openContextMenu(event, { label: "命令执行操作", width: 224, items });
      }}
    >
      <div className="overflow-hidden rounded-card border border-line bg-fill-weak">
        <div className="flex h-8 items-center gap-2 border-b border-stroke px-2.5 font-mono text-xs">
          <Terminal className="size-3.5 shrink-0 text-ink-3" strokeWidth={1.75} />
          <code className="min-w-0 flex-1 truncate text-ink-1">{command}</code>
          {status ? <span className="shrink-0 text-2xs text-ink-3">{status}</span> : null}
        </div>
        <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words px-2.5 py-2 font-mono text-xs leading-5 text-ink-2">{output}</pre>
      </div>
    </div>
  );
}

function CompactionNotice({ message }: { message: PiMessage }) {
  const [open, setOpen] = useState(false);
  const summary = (message.summary || (typeof message.content === "string" ? message.content : "")).trim();
  return (
    <div className="flex items-center gap-3 px-4 py-3">
      <span className="h-px flex-1 bg-stroke" />
      <button type="button" disabled={!summary} onClick={() => setOpen((value) => !value)} className="flex shrink-0 items-center gap-1.5 text-xs text-ink-3 hover:text-ink-2 disabled:hover:text-ink-3">
        <RefreshCw className="size-3" strokeWidth={1.75} />
        上下文已压缩
      </button>
      <span className="h-px flex-1 bg-stroke" />
      {open && summary ? (
        <div className="basis-full">
          <Markdown className="agent-reasoning" content={summary} links="panel" />
        </div>
      ) : null}
    </div>
  );
}

export function ErrorRow({ error }: { error: string }) {
  const formatted = formatTranscriptError(error);
  return (
    <div
      role="alert"
      onContextMenu={(event) => {
        openContextMenu(event, {
          label: "错误消息操作",
          width: 220,
          items: [
            { label: "复制错误信息", icon: <Copy strokeWidth={1.75} />, onSelect: () => copyText(formatted, "已复制错误信息") },
            { label: "引用错误到对话", icon: <Quote strokeWidth={1.75} />, onSelect: () => setQuote({ role: "assistant", text: formatted }) },
          ],
        });
      }}
      className="mx-4 my-1 min-w-0 overflow-hidden rounded-lg border border-negative/25 bg-negative/8 px-3 py-2 text-ui leading-relaxed break-words text-negative [overflow-wrap:anywhere]"
    >
      {formatted}
    </div>
  );
}

type AssistantTurnProps = {
  items: DisplayMessage[];
  tools: Record<string, Tool>;
  streaming: boolean;
  startedAt?: number;
  elapsedMs?: number;
  activity?: ReactNode;
};

/** One answered turn in Orbit's layout: fold line, work, answer, footer. */
const AssistantTurn = memo(
  function AssistantTurn({ items, tools, streaming, startedAt, elapsedMs, activity }: AssistantTurnProps) {
    const turn = useMemo(() => projectTurn(items, tools, streaming), [items, tools, streaming]);
    const [workOverride, setWorkOverride] = useState<boolean | null>(null);
    const liveElapsed = useElapsed(startedAt, streaming);
    // A one-shot settle class: the footer, sources and fold label fade into
    // place when the stream ends, never when history mounts.
    const previousStreaming = useRef(streaming);
    const [settledPulse, setSettledPulse] = useState(false);
    useEffect(() => {
      const wasStreaming = previousStreaming.current;
      previousStreaming.current = streaming;
      if (!wasStreaming || streaming) return;
      setSettledPulse(true);
      const timer = window.setTimeout(() => setSettledPulse(false), 700);
      return () => window.clearTimeout(timer);
    }, [streaming]);
    // A search is the pages it found, not a step in the fold. The fold closes
    // when the turn settles, and the results would go with it. The plan lives
    // on the composer, not in this turn.
    const searches = useMemo(() => turn.work.filter((step) => step.part && isSearchWidget(step.part, tools)), [turn.work, tools]);
    const workTimeline = useMemo(() => buildTurnTimeline(turn.work, tools), [turn.work, tools]);
    // Final answer segments take the `answer` styling; work steps and prose
    // keys are disjoint, so pass the answer keys only to mark trailing prose.
    const answerTimeline = useMemo(() => {
      const answerKeys = new Set(turn.answer.filter((step) => step.kind === "note").map((step) => step.key));
      return buildTurnTimeline(turn.answer, tools, answerKeys);
    }, [turn.answer, tools]);
    const hasFold = workTimeline.length > 0 || Boolean(activity);
    const hasWork = hasFold;
    const answered = turn.answer.length > 0;
    // The whole turn folds behind the "worked for" line: narration and work
    // share one rail. While a turn is running the fold opens on its own — that
    // is the progress the reader is watching — and once it settles the whole
    // rail closes, leaving only the final answer. The reader's own toggle wins.
    const workOpen = workOverride ?? streaming;
    const duration = elapsedMs ?? (streaming ? liveElapsed : null);
    const foldTitle = streaming ? (
      <Shimmer className="min-w-0 truncate font-sans text-sm" duration={1.6}>
        {formatWorkingDuration(liveElapsed, undefined, false)}
      </Shimmer>
    ) : (
      formatWorkingDuration(duration, undefined, true)
    );
    const answerText = turn.answer.flatMap((step) => (step.kind === "note" && step.text ? [step.text] : [])).join("\n\n");
    const lastMessage = turn.last?.message;
    const assistantMenuItems = useCallback((): ContextMenuEntry[] => {
      const items: ContextMenuEntry[] = [];
      if (answerText) {
        items.push({
          label: "引用这条回复",
          icon: <Quote strokeWidth={1.75} />,
          onSelect: () => setQuote({ role: "assistant", text: answerText }),
        });
      }
      if (!streaming && lastMessage) {
        const ws = useWorkspace.getState();
        const sessionFile = ws.state?.sessionFile ?? "";
        const canDesktopFork = ws.runtimeTarget === "desktop" && Boolean(sessionFile && ws.cwd);
        if (canDesktopFork) {
          const runFork = (mode: "same_cwd" | "worktree") => {
            void forkSession({
              sourcePath: sessionFile,
              cwd: ws.cwd,
              mode,
              uptoTimestamp: typeof lastMessage.timestamp === "number" ? lastMessage.timestamp : undefined,
              uptoRole: lastMessage.role,
              copyUncommitted: true,
            })
              .then((result) => workspaceTabs.openSession({ path: result.sessionPath, cwd: result.cwd }))
              .catch(report);
          };
          items.push(
            { type: "separator" },
            {
              label: "在此处分叉会话",
              icon: <GitBranch strokeWidth={1.75} />,
              onSelect: () => runFork("same_cwd"),
            },
            {
              label: "在新 Git Worktree 中分叉",
              icon: <GitBranch strokeWidth={1.75} />,
              onSelect: () => runFork("worktree"),
            },
          );
        }
      }
      return items;
    }, [answerText, lastMessage, streaming]);
    // What the turn read on the web. The work fold that used to hold these rows
    // is shut once the answer lands, so the sources are re-listed under it.
    const sources = useMemo(() => turnSources([...turn.work, ...turn.answer], tools), [turn.work, turn.answer, tools]);
    const lastTime = messageTime(turn.last?.message) ?? (startedAt != null && duration != null && Math.abs(startedAt + duration) <= 8.64e15 ? startedAt + duration : undefined);

    if (turn.specials.length && !turn.work.length && !turn.answer.length) {
      return (
        <div className="transcript-turn flex min-w-0 flex-col">
          {turn.specials.map((item) =>
            item.message.role === "bashExecution" ? <BashExecution key={item.id} message={item.message} /> : <CompactionNotice key={item.id} message={item.message} />,
          )}
        </div>
      );
    }

    return (
      <div className={`transcript-turn flex min-w-0 flex-col${streaming ? " transcript-turn-live" : ""}`}>
        {turn.specials.map((item) =>
          item.message.role === "bashExecution" ? <BashExecution key={item.id} message={item.message} /> : <CompactionNotice key={item.id} message={item.message} />,
        )}
        {hasFold || streaming ? (
          <TurnRow folded={false}>
            <WorkFoldLine title={foldTitle} live={streaming} settle={settledPulse} expandable={hasFold} open={workOpen && hasFold} onToggle={() => setWorkOverride(!workOpen)} />
          </TurnRow>
        ) : null}
        {hasFold ? (
          <TurnRow folded={!workOpen}>
            {() => (
              <div className="zen-fold-rail zen-fold-tail flow-root pl-5">
                <ActivityPhases timeline={workTimeline} tools={tools} done={!streaming || answered} onContextMenuItems={assistantMenuItems} />
                {activity}
              </div>
            )}
          </TurnRow>
        ) : null}
        {answerTimeline.length ? (
          <ActivityPhases timeline={answerTimeline} tools={tools} done={!streaming || answered} onContextMenuItems={assistantMenuItems} />
        ) : turn.answer.length ? (
          turn.answer.map((step) =>
            step.kind === "note" ? (
              <div
                key={step.key}
                data-selectable-agent-response={streaming ? undefined : step.key}
                data-chat-message={step.key}
                data-chat-message-role="assistant"
                className="min-w-0 px-4 pb-1 pt-3 text-ink-1"
              >
                <Markdown content={step.text ?? ""} animated={streaming && step.live} links="panel" contextMenuItems={assistantMenuItems} />
              </div>
            ) : (
              <div key={step.key} className="px-4 py-1">
                <StepRow step={step} tools={tools} />
              </div>
            ),
          )
        ) : null}
        {searches.length ? (
          <div className="flex min-w-0 flex-col gap-2 px-4 pt-1.5 pb-1">
            {searches.map((step) => (step.part ? <WebSearchTool key={step.key} part={step.part} tools={tools} /> : null))}
          </div>
        ) : null}
        {turn.images.length ? (
          <div className="flex min-w-0 flex-col px-4 pb-1">
            {turn.images.map((step) => (
              <GeneratedImageStep key={step.key} part={step.part!} tools={tools} />
            ))}
          </div>
        ) : null}
        {turn.last?.message.errorMessage && !streaming ? <ErrorRow error={turn.last.message.errorMessage} /> : null}
        {!streaming ? <SourcesRow sources={sources} className={settledPulse ? "orbit-settle-in" : undefined} /> : null}
        {!streaming && (answered || hasWork) ? (
          <TurnFooter
            copyText={answerText}
            last={turn.last?.message}
            label={formatWorkingDuration(duration, undefined, true)}
            labelHidden={hasFold}
            completedAt={lastTime}
            className={settledPulse ? "orbit-settle-in" : undefined}
          />
        ) : null}
      </div>
    );
  },
  (previous, next) => {
    if (
      previous.streaming !== next.streaming ||
      previous.elapsedMs !== next.elapsedMs ||
      previous.startedAt !== next.startedAt ||
      previous.activity !== next.activity ||
      previous.items.length !== next.items.length ||
      previous.items.some((item, index) => item !== next.items[index])
    )
      return false;
    if (previous.tools === next.tools) return true;
    // Settled turns only re-render when one of their own tools changed.
    for (const item of previous.items) {
      const content = item.message.content;
      if (!Array.isArray(content)) continue;
      for (const part of content) if (part.type === "toolCall" && previous.tools[part.id ?? ""] !== next.tools[part.id ?? ""]) return false;
    }
    return true;
  },
);

const EMPTY_TOOL_IDS: readonly string[] = [];
const messageToolIdsCache = new WeakMap<DisplayMessage, readonly string[]>();

function toolIdsOfMessage(item: DisplayMessage): readonly string[] {
  const cached = messageToolIdsCache.get(item);
  if (cached) return cached;
  const content = item.message.content;
  if (!Array.isArray(content)) {
    messageToolIdsCache.set(item, EMPTY_TOOL_IDS);
    return EMPTY_TOOL_IDS;
  }
  let ids: string[] | null = null;
  for (const part of content) {
    if (part.type === "toolCall") {
      if (!ids) ids = [];
      ids.push(part.id ?? "");
    }
  }
  const result = ids ?? EMPTY_TOOL_IDS;
  messageToolIdsCache.set(item, result);
  return result;
}

function sameGroupTools(items: readonly DisplayMessage[], previous: Record<string, Tool>, next: Record<string, Tool>): boolean {
  if (previous === next) return true;
  for (const item of items) {
    const ids = toolIdsOfMessage(item);
    for (let i = 0; i < ids.length; i += 1) {
      const id = ids[i]!;
      if (previous[id] !== next[id]) return false;
    }
  }
  return true;
}

export const TranscriptGroupView = memo(
  function TranscriptGroupView({
    group,
    tools,
    streaming,
    activity,
  }: {
    group: TranscriptGroup;
    tools: Record<string, Tool>;
    streaming: boolean;
    activity?: ReactNode;
  }) {
    const first = group.items[0];
    if (first?.message.role === "user") {
      // The turn that owns the newest prompt reserves a pane of height, so the
      // prompt sits at the top with room for the answer below it (Orbit keeps
      // prompt and answer in one turn; our groups are per message).
      return (
        <div className="transcript-turn flex min-w-0 flex-col">
          {group.items.map((item) => (
            <UserMessage key={item.id} item={item} />
          ))}
        </div>
      );
    }
    return (
      <AssistantTurn
        items={group.items}
        tools={tools}
        streaming={streaming}
        startedAt={group.startedAt}
        elapsedMs={group.elapsedMs}
        activity={activity}
      />
    );
  },
  (previous, next) => {
    if (previous.streaming !== next.streaming || previous.activity !== next.activity) return false;
    const prevGroup = previous.group;
    const nextGroup = next.group;
    if (
      prevGroup !== nextGroup &&
      (prevGroup.id !== nextGroup.id ||
        prevGroup.startedAt !== nextGroup.startedAt ||
        prevGroup.elapsedMs !== nextGroup.elapsedMs ||
        prevGroup.items.length !== nextGroup.items.length ||
        prevGroup.items.some((item, index) => item !== nextGroup.items[index]))
    ) {
      return false;
    }
    // 用户消息不依赖 transcript.tools，工具流式更新绝不应触发任何历史用户消息重绘。
    if (nextGroup.items[0]?.message.role === "user") return true;
    return sameGroupTools(nextGroup.items, previous.tools, next.tools);
  },
);

/** "Working…" before the first token arrives (Orbit `InitialThinking`). */
export function InitialWorking({ startedAt, compacting }: {
  startedAt?: number | null;
  compacting: boolean;
}) {
  const elapsed = useElapsed(startedAt ?? undefined, !compacting && startedAt != null);
  const status = compacting ? "正在压缩上下文" : formatWorkingDuration(elapsed, undefined, false);
  return (
    <div
      className="flex w-full min-w-0 items-center gap-1.5 px-4 py-1"
      role="status"
      aria-live="polite"
      data-context-compacting={compacting ? "" : undefined}
    >
      <Shimmer className="min-w-0 truncate font-sans text-sm" duration={1.6}>
        {status}
      </Shimmer>
    </div>
  );
}

/**
 * 会话加载中的骨架屏（`transcript.loading`）。形状照着对话走：一段提问加一段回答。
 * 切换会话时先把位置占住，hydrate 上来再换内容，不会先把上一个会话的内容留在原地
 * 再突然抽掉。
 *
 * 占位块是静态的：桌面端本地读取很快，呼吸/渐隐动画只会把一次几十毫秒的加载
 * 放大成一次看得见的重绘，也白白让合成器在加载期间一直跑。
 */
export function TranscriptSkeleton() {
  // 每段宽度差一点，避免像同一行复制了三遍。
  const blocks = [
    { ask: "w-[38%]", lines: ["w-full", "w-[92%]", "w-[74%]"] },
    { ask: "w-[26%]", lines: ["w-full", "w-[81%]", "w-[95%]", "w-[58%]"] },
  ];
  return (
    <div
      data-transcript-skeleton
      role="status"
      aria-busy="true"
      aria-live="polite"
      className="mx-auto flex w-full min-w-0 max-w-3xl flex-col gap-6 px-4 pt-6"
    >
      <span className="sr-only">正在加载会话…</span>
      {blocks.map((block) => (
        <div key={block.ask} className="flex min-w-0 flex-col gap-2">
          <div className={`h-4 rounded-md bg-fill ${block.ask}`} />
          {block.lines.map((width) => (
            <div key={width} className={`h-3.5 rounded-md bg-fill ${width}`} />
          ))}
        </div>
      ))}
      <div className="h-4 w-[31%] rounded-md bg-fill" />
    </div>
  );
}
