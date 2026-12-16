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
  Check,
  ChevronRight,
  CircleAlert,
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
  buildPhases,
  formatWorkingDuration,
  isNarration,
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
  type TurnStep,
} from "./turnModel";
import { splitQuote } from "./quote";
import { QuoteCard } from "./QuoteCard";
import { setQuote } from "./quoteStore";
import { isTodoStep } from "./todos";
import { QuestionResult } from "./QuestionResult";
import { isPendingQuestion, isQuestionStep } from "./questionStep";
import { isOperationAbortedResult, parseWorkspaceBusyText, workspaceBusyForItems, type WorkspaceBusyInfo } from "./workspaceBusy";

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
function TurnRow({ folded, children }: { folded: boolean; children: ReactNode | (() => ReactNode) }) {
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
        <div className="pb-1">{typeof children === "function" ? children() : children}</div>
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
  expandable,
  open,
  onToggle,
}: {
  title: ReactNode;
  live: boolean;
  expandable: boolean;
  open: boolean;
  onToggle: () => void;
}) {
  const label = live ? (
    title
  ) : (
    <span className="min-w-0 flex-1 truncate font-sans text-sm text-ink-3 transition-colors duration-200 group-hover:text-ink-1">{title}</span>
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
  if (kind === "think") return null;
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
        <div className="min-w-0 pb-2">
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
        <div className="min-w-0 pb-2">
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
function ToolRow({ part, tools, workspaceBusy = false }: { part: Part; tools: Record<string, Tool>; workspaceBusy?: boolean }) {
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
  const rawResult = toolResultText(tool?.result);
  const busyInfo = parseWorkspaceBusyText(rawResult);
  const stoppedByContention = Boolean(busyInfo) || (workspaceBusy && isOperationAbortedResult(rawResult));
  const result = busyInfo
    ? `当前工作区被其他 Session 占用，本轮运行已终止，请稍后重试。\n${busyInfo.message}`
    : stoppedByContention
      ? "因工作区被其他 Session 占用，本轮运行已终止；此工具未执行。"
      : undefined;
  // Reads of images, PDFs, exports: anything the tool handed back as pixels is
  // shown here rather than described. Only the image tool renders its own card.
  // (Not memoized: the compiler gives up on the whole row when a memo's deps are
  // narrower than the value it reads, and the data URLs are cached by object.)
  const previews = failed ? EMPTY_IMAGES : tool?.images ?? EMPTY_IMAGES;
  // 状态行的小缩略图也用同一套解析：历史图片的字节在会话文件里。
  const firstPreview = useImageSrc(previews[0]);
  const resultText = result ?? (previews.length ? withoutImageNotes(rawResult) : rawResult);
  const previewPath = typeof part.arguments?.path === "string" && isAbsolutePath(part.arguments.path) ? part.arguments.path : undefined;
  const searched = useMemo(() => (web && !href && !failed ? resultSites(resultText) : []), [web, href, failed, resultText]);
  const request = useMemo(() => part.argsText ?? JSON.stringify(part.arguments ?? {}), [part.argsText, part.arguments]);
  const code = useMemo(
    () => (open && !failed ? getToolCodePresentation(name, part.arguments ?? {}, resultText, tool?.details) : {}),
    [open, failed, name, part.arguments, resultText, tool?.details],
  );
  const fileName = target.split(/[\\/]/).filter(Boolean).at(-1) ?? target;
  const actionTone = stoppedByContention ? "text-warning" : failed ? "text-negative" : "text-ink-3";
  const targetTone = stoppedByContention ? "text-warning" : failed ? "text-negative" : "text-ink-2";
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
        aria-label={`${stoppedByContention ? "被工作区并发拦截的" : failed ? "失败的" : ""}工具调用：${action} ${target}`}
        onClick={() => setOpen((value) => !value)}
        className="group flex min-w-0 items-center gap-1.5 py-1 text-left"
      >
        <span className="grid size-3.5 shrink-0 place-items-center">
          {running ? (
            <Loader className="size-3.5 shrink-0 animate-spin text-ink-3" strokeWidth={1.75} />
          ) : codemode ? (
            <CodeSimple className={`size-3.5 shrink-0 ${stoppedByContention ? "text-warning/80" : failed ? "text-negative/70" : ""}`} strokeWidth={1.75} />
          ) : (
            <PhaseIcon kind={workCategory(name)} className={stoppedByContention ? "text-warning/80" : failed ? "text-negative/70" : ""} />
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
          {stoppedByContention ? (
            <span className={`shrink-0 rounded px-1 font-sans text-2xs ${busyInfo ? "bg-warning/15 text-warning" : "bg-fill-strong text-ink-3"}`}>
              {busyInfo ? "WORKSPACE_BUSY" : "并发终止"}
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
        {failed ? (stoppedByContention ? <CircleAlert className="size-3.5 shrink-0 text-warning" strokeWidth={1.75} /> : <X className="size-3.5 shrink-0 text-negative" strokeWidth={2} />) : null}
        <ChevronRight className={`size-3.5 shrink-0 text-ink-3 opacity-0 transition-[opacity,transform] group-hover:opacity-100 ${open ? "rotate-90 opacity-100" : ""}`} strokeWidth={1.75} />
      </button>
      {previews.length ? (
        <div className="flex flex-wrap gap-1.5 py-1 pl-5">
          {previews.map((image, index) => (
            <PreviewImage key={`${part.id ?? "preview"}-${index}`} image={image} path={previewPath} label={`${fileName} 预览`} />
          ))}
        </div>
      ) : null}
      {open && codemode ? <CodemodeDetail script={script} output={resultText} running={running} tone={stoppedByContention ? "text-warning/90" : failed ? "text-negative/80" : "text-ink-2"} /> : null}
      {open && !codemode ? (
        <div className="min-w-0 pb-1.5">
          {code.request ? <CodeChange change={code.request} compact /> : null}
          {!code.request && !code.result ? (
            <pre className="mt-1 max-h-64 min-w-0 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-fill-weak px-2.5 py-2 font-mono text-xs leading-5 text-ink-2">{request}</pre>
          ) : null}
          {code.result && !running ? <CodeChange change={code.result} compact /> : null}
          {!code.result && !previews.length && (resultText || !running) ? (
            <pre
              className={`mt-1 max-h-72 min-w-0 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-fill-weak px-2.5 py-2 font-mono text-xs leading-5 ${
                stoppedByContention ? "text-warning/90" : failed ? "text-negative/80" : "text-ink-2"
              }`}
            >
              {resultText || "未返回输出"}
            </pre>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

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

function StepRow({ step, tools, workspaceBusy = false }: { step: TurnStep; tools: Record<string, Tool>; workspaceBusy?: boolean }) {
  if (step.kind === "think") return <ThinkingRow step={step} />;
  if (step.kind === "note") return <NoteRow step={step} />;
  if (step.kind === "image" && step.part?.type === "toolCall") return <GeneratedImageStep part={step.part} tools={tools} />;
  if (step.kind === "image" && step.part) return <InlineImage part={step.part} />;
  if (step.part) {
    if (isTodoStep(step, tools)) return null;
    if (isQuestionStep(step, tools) && step.part) {
      if (isPendingQuestion(step, tools)) return null;
      const questionTool = tools[step.part.id ?? ""];
      if (questionTool?.isError && !String(questionTool.result ?? "").includes("dismissed this question")) return <ToolRow part={step.part} tools={tools} workspaceBusy={workspaceBusy} />;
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
    return <ToolRow part={step.part} tools={tools} workspaceBusy={workspaceBusy} />;
  }
  return null;
}

/**
 * Orbit `ActivityPhaseGroup`. A phase row is the second level: the headline is
 * the agent's own narration, or a tally of what this phase is doing. Its steps
 * (Run rows, thinking text) are the third level and stay folded until the
 * reader opens them — during a run too: the streaming prose lives in the answer
 * area, so nothing is hidden by keeping detail shut. The reader's own toggle
 * still wins.
 *
 * 叙述（模型自己写给用户的正文）是它引出的那几步的标题行：整段 markdown 站在
 * rail 上，不截成一行摘要；回合结束、折叠区收起后它也留着，收掉的只是工具行。
 * 正文不能包在 <button> 里——它要能选、能复制——所以展开步骤的开关是旁边那个
 * 图标，鼠标悬停在整行上会变成箭头。
 */
function PhaseGroup({ phase, tools, live, foldOpen, defaultOpen = false, workspaceBusy = false }: { phase: Phase; tools: Record<string, Tool>; live: boolean; /** 折叠区是否展开（运行中总是展开）：摘要行和步骤都显示；收起时 rail 上只留叙述。 */ foldOpen: boolean; defaultOpen?: boolean; workspaceBusy?: boolean }) {
  const [override, setOverride] = useState<boolean | null>(null);
  const hasWorkflow = phase.steps.some((step) => step.part && toolName(step.part, tools) === "run_workflow");
  // 默认只开第二层：阶段行（"正在运行 7 条命令"）一眼可见，具体每一步
  // （Run 命令、思考原文）收在它下面，要点一下才展开；多阶段编排工作流直接展开
  // 子 Agent 列表，让用户一眼看到每个可点击的独立子会话。codemode 同理：每一次
  // 调用都是一段有标题的脚本（「Run code 核查 Gemini API 条款」），默认摊开。
  const hasCodemode = phase.steps.some((step) => isCodemodeCall(step.part, tools));
  // Auto-open workflow/codemode phases only while the work fold itself is open;
  // settled turns keep their fold shut and must not mount every codemode script
  // (or step row) just because narration keeps the rail mounted. A manual
  // toggle on a narration row can still open that phase from the closed fold.
  const open = override ?? (foldOpen && (defaultOpen || hasWorkflow || hasCodemode));
  const title = phaseTitle(phase, tools, live);
  const headline = phase.headline;
  const narration = headline && isNarration(headline) ? (headline.text ?? "").trim() : "";

  // 折叠区收起后，rail 上只留模型自己写的叙述；摘要行（「运行了 6 条命令」）
  // 跟工具行一起收进「Worked for…」。
  if (!foldOpen && !narration) return null;

  if (!headline && phase.steps.length === 1) {
    if (isPendingQuestion(phase.steps[0], tools)) return null;
    if (isQuestionStep(phase.steps[0], tools)) return <StepRow step={phase.steps[0]} tools={tools} workspaceBusy={workspaceBusy} />;
    return (
      <div className="flex min-w-0 items-start gap-1.5">
        <PhaseIcon kind={phase.kind} className="mt-[7px]" />
        <div className="min-w-0 flex-1">
          <StepRow step={phase.steps[0]} tools={tools} workspaceBusy={workspaceBusy} />
        </div>
      </div>
    );
  }
  if (headline && narration) {
    const hasSteps = phase.steps.length > 0;
    return (
      <div className="flex min-w-0 flex-col">
        <div className="group flex min-w-0 items-start gap-1.5 py-1">
          {hasSteps ? (
            <button
              type="button"
              aria-expanded={open}
              aria-label={open ? "收起这段叙述之后的步骤" : "展开这段叙述之后的步骤"}
              onClick={() => setOverride(!open)}
              className="relative mt-[5px] flex size-[22px] shrink-0 items-center justify-center"
            >
              <PhaseIcon kind={phase.kind} className="group-hover:opacity-0" />
              <ChevronRight
                className={`absolute size-3.5 text-ink-3 opacity-0 transition-transform duration-200 group-hover:opacity-100 ${open ? "rotate-90" : ""}`}
                strokeWidth={1.75}
              />
            </button>
          ) : (
            <PhaseIcon kind={phase.kind} className="mt-[9px]" />
          )}
          {/* 和回答区同一套 24px 行高，图标对齐第一行的中线（py-1 + 12px）。 */}
          <div
            data-selectable-agent-response={headline.key}
            data-chat-message={headline.key}
            data-chat-message-role="assistant"
            className="min-w-0 flex-1"
          >
            <Markdown content={narration} links="panel" />
          </div>
        </div>
        {hasSteps ? (
          <div className="zen-phase-body" data-open={open}>
            {open ? (
              <div className={live ? "zen-phase-live" : undefined}>
                <div className="flex min-w-0 flex-col">
                  {phase.steps.map((step) => (
                    <div key={step.key} className="zen-phase-step">
                      <StepRow step={step} tools={tools} workspaceBusy={workspaceBusy} />
                    </div>
                  ))}
                </div>
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    );
  }
  const label = live ? (
    <Shimmer className="min-w-0 truncate font-sans text-sm" duration={1.6}>{title}</Shimmer>
  ) : (
    <span className="min-w-0 flex-1 truncate font-sans text-sm text-ink-3 transition-colors duration-200 group-hover:text-ink-1">{title}</span>
  );
  // The label already shows `proseSummary` of the headline. Repeating the same
  // words underneath is only worth it when the headline is longer than its
  // summary.
  const headlineDetail = phase.headline?.text && phase.headline.text.trim() !== title ? phase.headline.text : undefined;
  if (phase.steps.length === 0) {
    // A phase that is nothing but prose has nothing to disclose: the label is the
    // same text (`proseSummary` of it), so rendering a label *and* a body printed
    // the same paragraph twice. Show it once, the way a lone step is shown.
    return (
      <div className="flex min-w-0 items-start gap-1.5">
        <PhaseIcon kind={phase.kind} className="mt-[7px]" />
        <div className="min-w-0 flex-1">
          {phase.headline?.text ? <Markdown content={phase.headline.text} animated={live} links="panel" /> : null}
        </div>
      </div>
    );
  }
  return (
    <div className="flex min-w-0 flex-col">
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
              {open && headlineDetail ? (
                <div className="zen-phase-step py-1">
                  <Markdown content={headlineDetail} animated={live} links="panel" />
                </div>
              ) : null}
              {phase.steps.map((step) => (
                <div key={step.key} className="zen-phase-step">
                  <StepRow step={step} tools={tools} workspaceBusy={workspaceBusy} />
                </div>
              ))}
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}

export const ActivityPhases = memo(function ActivityPhases({
  steps,
  tools,
  done,
  openSteps = false,
  foldOpen = true,
  workspaceBusy = false,
}: {
  steps: TurnStep[];
  tools: Record<string, Tool>;
  done: boolean;
  /** 直接展开每条阶段里的步骤（内容规则的测试用；界面默认只开到第二层，含 codemode 或编排工作流的阶段除外）。 */
  openSteps?: boolean;
  /** 折叠区是否展开；收起时 rail 上只留叙述行。 */
  foldOpen: boolean;
  workspaceBusy?: boolean;
}) {
  const phases = useMemo(() => buildPhases(steps, tools), [steps, tools]);
  return (
    <div className="flex min-w-0 flex-col gap-1 px-4">
      {phases.map((phase, index) => (
        <PhaseGroup key={phase.key || index} phase={phase} tools={tools} live={!done && index === phases.length - 1} defaultOpen={openSteps} foldOpen={foldOpen} workspaceBusy={workspaceBusy} />
      ))}
    </div>
  );
});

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
      className="-ml-1 rounded-md p-1 text-ink-3 hover:bg-fill-strong hover:text-ink-2"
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
        className="rounded-md p-1 text-ink-3 hover:bg-fill-strong hover:text-ink-2 disabled:opacity-40 disabled:hover:bg-transparent"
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
        <Popover anchor={buttonRef} side="top" align="start" width={228} onDismiss={() => setOpen(false)} className="p-1">
          <button
            type="button"
            onClick={() => void runFork("same_cwd")}
            className="flex w-full flex-col items-start rounded-lg px-2.5 py-1.5 text-left hover:bg-fill-strong"
          >
            <span className="text-xs font-medium text-ink-1">在当前目录分叉</span>
            <span className="text-2xs text-ink-3">新标签打开，保留至此轮历史</span>
          </button>
          <button
            type="button"
            onClick={() => void runFork("worktree")}
            className="flex w-full flex-col items-start rounded-lg px-2.5 py-1.5 text-left hover:bg-fill-strong"
          >
            <span className="text-xs font-medium text-ink-1">在新 Git Worktree 中分叉</span>
            <span className="text-2xs text-ink-3">独立检出并复制当前未提交改动</span>
          </button>
          {canInPlace ? (
            <button
              type="button"
              onClick={() => {
                setOpen(false);
                setBusy(true);
                void branchFromMessage(message).catch(report).finally(() => setBusy(false));
              }}
              className="mt-0.5 flex w-full flex-col items-start border-t border-line/60 px-2.5 pb-1 pt-1.5 text-left hover:bg-fill-strong"
            >
              <span className="text-2xs text-ink-2">原地切换分支（Pi 原生）</span>
            </button>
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
}: {
  copyText: string;
  last?: PiMessage;
  label: string;
  labelHidden: boolean;
  completedAt?: number;
}) {
  const dot = <span aria-hidden className="size-[3px] shrink-0 rounded-full bg-fill-strong" />;
  return (
    <div aria-label={label} className="flex w-full min-w-0 max-w-full items-center gap-2.5 overflow-hidden px-4 pb-3 pt-1 font-sans text-sm text-ink-3">
      <span className="flex shrink-0 items-center gap-1">
        {copyText ? (
          <button
            type="button"
            title="引用"
            aria-label="引用这条回复"
            className="rounded-md p-1 text-ink-3 hover:bg-fill-strong hover:text-ink-2"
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

/** Orbit `UserMessageBlock` in its chat layout. */
const UserMessage = memo(function UserMessage({ item }: { item: DisplayMessage }) {
  const timestamp = messageTime(item.message);
  const split = splitQuote(userText(item.message));
  const text = split.body;
  const quote = split.quote;
  const photos = userImages(item.message);
  const [expanded, setExpanded] = useState(false);
  const [clamped, setClamped] = useState(false);
  const textRef = useRef<HTMLDivElement | null>(null);
  const singleLine = !text.includes("\n") && text.length < 48;
  // 大粘贴不走 markdown：既避免解析整段大文本，也避免把几十万个节点塞进气泡。
  const huge = text.length > HUGE_USER_MESSAGE_CHARS;
  const shown = huge && !expanded ? `${text.slice(0, HUGE_USER_MESSAGE_PREVIEW_CHARS)}\n…` : text;
  const userMenuItems = useCallback((): ContextMenuEntry[] => {
    const items: ContextMenuEntry[] = [];
    if (text || quote) {
      items.push({
        label: "引用这条消息",
        icon: <Quote strokeWidth={1.75} />,
        onSelect: () => setQuote({ role: "user", text: quote ? `${quote.text}\n${text}` : text }),
      });
    }
    return items;
  }, [quote, text]);
  useLayoutEffect(() => {
    const el = textRef.current;
    if (el) setClamped(el.scrollHeight > el.clientHeight + 1);
  }, [text]);
  return (
    <div data-prompt-anchor={item.id} className="user-message-row group/usermsg flex flex-col items-end overflow-visible pl-14 pr-4 pt-3">
      <div className="user-message-hover-zone flex w-fit min-w-0 max-w-full flex-col items-end overflow-visible">
        {quote ? <QuoteCard text={quote.text} lines={4} className="mb-1.5" /> : null}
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
            className={`user-message-bubble relative w-fit min-w-0 max-w-[min(100%,36rem)] bg-fill-strong px-3 py-2 font-sans text-ink-1 transition-[background-color] duration-200 ${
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
          {text || quote ? (
            <button
              type="button"
              title="引用"
              aria-label="引用"
              className="rounded-md p-1 hover:bg-fill-strong hover:text-ink-2"
              onClick={() => setQuote({ role: "user", text: quote ? `${quote.text}\n${text}` : text })}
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

function WorkspaceBusyNotice({ info }: { info: WorkspaceBusyInfo }) {
  return (
    <div
      role="alert"
      data-workspace-busy
      className="mx-4 my-1 min-w-0 overflow-hidden rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-ui leading-relaxed break-words text-ink-1 [overflow-wrap:anywhere]"
    >
      <div className="flex items-center gap-1.5 font-mono text-xs font-medium text-warning">
        <CircleAlert className="size-3.5 shrink-0" strokeWidth={1.75} />
        <span>WORKSPACE_BUSY</span>
        <span className="font-sans text-ink-2">当前工作区被其他 Session 占用</span>
      </div>
      <p className="mt-1 text-xs text-ink-2">
        本轮运行已终止，没有写入任何被拦截的修改；请等待另一个 Session 完成后重试。
      </p>
      {info.message && info.message !== "The workspace is currently being modified by another agent. Please try again shortly." ? (
        <p className="mt-1 font-mono text-2xs text-ink-3">{info.message}</p>
      ) : null}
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
    const workspaceBusy = useMemo(() => workspaceBusyForItems(items, tools), [items, tools]);
    const [workOverride, setWorkOverride] = useState<boolean | null>(null);
    const liveElapsed = useElapsed(startedAt, streaming);
    const hasWork = turn.work.length > 0 || Boolean(activity);
    // A search is the pages it found, not a step in the fold. The fold closes
    // when the turn settles, and the results would go with it. The plan lives
    // on the composer, not in this turn.
    const searches = useMemo(() => turn.work.filter((step) => step.part && isSearchWidget(step.part, tools)), [turn.work, tools]);
    const foldWork = useMemo(
      () => turn.work.filter((step) => !searches.includes(step) && !isTodoStep(step, tools) && !isPendingQuestion(step, tools)),
      [turn.work, searches, tools],
    );
    const hasFold = foldWork.length > 0 || Boolean(activity);
    // 模型自己写的叙述站在 rail 上，不跟着工具行一起收：折叠区收起后它们仍
    // 是这一轮的「经过」，点「Worked for…」才展开摘要行和具体步骤。
    const narrates = foldWork.some(isNarration);
    const answered = turn.answer.length > 0;
    // Work folds behind the "worked for" line. While a turn is running the fold
    // opens on its own to the phase rows ("正在运行 7 条命令") — that is the
    // heading the reader is watching — but each phase keeps its own steps shut
    // until someone asks for them. Once the turn settles the whole fold closes
    // again, leaving just the timer and the agent's own narration. The reader's
    // own toggle always wins.
    const workOpen = workOverride ?? streaming;
    // Only matter when the answer is actually sitting under it. The fold's own
    // rows and the answer share the same left edge, so with the fold expanded
    // and only a few pixels between them the answer reads as one more step.
    // The gap is what makes it "jump out" of Working.
    const workVisible = hasFold && (workOpen || narrates);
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
            <WorkFoldLine title={foldTitle} live={streaming} expandable={hasFold} open={workOpen && hasFold} onToggle={() => setWorkOverride(!workOpen)} />
          </TurnRow>
        ) : null}
        {hasFold ? (
          <TurnRow folded={!workOpen && !narrates}>
            {() => (
              <div className="zen-fold-rail zen-fold-tail flow-root pl-5">
                <ActivityPhases steps={foldWork} tools={tools} done={!streaming || answered} foldOpen={workOpen} workspaceBusy={Boolean(workspaceBusy)} />
                {/* The worker feed is part of this fold, not a sibling of it: it
                    renders inside the same rail so collapsing "Working…" hides
                    it too. No extra padding, or its rows would sit to the right
                    of the activity steps they belong with. */}
                {activity ? <TurnRow folded={!workOpen}>{activity}</TurnRow> : null}
              </div>
            )}
          </TurnRow>
        ) : null}
        {searches.length ? (
          <div className="flex min-w-0 flex-col gap-2 px-4 pt-1.5 pb-1">
            {searches.map((step) => (step.part ? <WebSearchTool key={step.key} part={step.part} tools={tools} /> : null))}
          </div>
        ) : null}
        {workspaceBusy ? <WorkspaceBusyNotice info={workspaceBusy} /> : null}
        {turn.images.length ? (
          <div className="flex min-w-0 flex-col px-4 pb-1">
            {turn.images.map((step) => (
              <GeneratedImageStep key={step.key} part={step.part!} tools={tools} />
            ))}
          </div>
        ) : null}
        {turn.answer.map((step, index) =>
          step.kind === "note" ? (
            <div
              key={step.key}
              data-selectable-agent-response={streaming ? undefined : step.key}
              data-chat-message={step.key}
              data-chat-message-role="assistant"
              className={`min-w-0 px-4 pb-1 text-ink-1 ${index === 0 ? (workVisible || searches.length ? "pt-5" : "pt-3") : "pt-3"}`}
            >
              <Markdown content={step.text ?? ""} animated={streaming && step.live} links="panel" contextMenuItems={assistantMenuItems} />
            </div>
          ) : (
            <div key={step.key} className="px-4 py-1">
              <StepRow step={step} tools={tools} workspaceBusy={Boolean(workspaceBusy)} />
            </div>
          ),
        )}
        {turn.last?.message.errorMessage && !streaming && !workspaceBusy ? <ErrorRow error={turn.last.message.errorMessage} /> : null}
        {!streaming ? <SourcesRow sources={sources} /> : null}
        {!streaming && (answered || hasWork) ? (
          <TurnFooter
            copyText={answerText}
            last={turn.last?.message}
            label={formatWorkingDuration(duration, undefined, true)}
            labelHidden={hasFold}
            completedAt={lastTime}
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
      className="mx-auto flex w-full min-w-0 max-w-4xl flex-col gap-6 px-4 pt-6"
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
