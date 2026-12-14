import { useQuery, useQueryClient } from "@tanstack/react-query";
import { lazy, memo, Suspense, useEffect, useMemo, useRef, useState } from "react";
import type { PointerEvent as ReactPointerEvent } from "react";
import { readTextFile } from "../../../lib/git";
import { onFilesInvalidated, watchFilePath } from "../../files/model/fileWatch";
import { draftFor, setDraftFor, useDrafts } from "../../../lib/drafts";
import { normalizeProjectPath } from "../../../lib/projects";
import { saveFileDraft } from "../../../lib/file-save";
import { useWorkspace } from "../../../lib/store";
import { rootForPath, useRootScope } from "../../../lib/active-root";
import { toast } from "../../../shared/ui/toast";
import { buildFilePathMenuItems, openContextMenu } from "../../../shared/ui/contextMenu";
import { formatBytes, mediaKind, type MediaKind } from "../../../lib/media";
import { previewKind } from "../../files/preview/kind";
import { DocumentPreview } from "../../files/preview/DocumentPreview";
import { AudioAssetView } from "../../files/ui/AudioAssetView";
import { ImageAssetView } from "../../files/ui/ImageAssetView";
import { useMediaSrc } from "../../files/ui/media-source";
import { Markdown } from "../../../components/Markdown";
import { splitMarkdownFrontmatter } from "../../../shared/lib/markdownFrontmatter";
import { mdxToMarkdown } from "../../../shared/lib/mdxLite";
import { MarkdownViewShell, useMarkdownMode } from "../../chat/MarkdownModeToggle";
import { ChevronDown, ChevronRight, ImagePlus, Loader } from "../../../shared/ui/icons";
import { useLockOverscroll } from "../../../shared/hooks/useLockOverscroll";
import { SurfaceTabs } from "../tabs/SurfaceTabs";
import { useActiveWorkspace, useShell } from "../shellStore";
import { DirectoryView } from "./DirectoryView";
import { usePathMeta } from "../../../lib/path-meta";
import { GitFileDiffView } from "../../source-control/ui/GitFileDiffView";
import { CommitDiffView } from "../../source-control/ui/CommitDiffView";
import { SubagentSessionView } from "./SubagentSessionView";
import { TurnDiffView } from "./TurnDiffView";
import { WorkingTreeDiffView } from "../../source-control/ui/WorkingTreeDiffView";

/** CodeMirror 全家桶只在真的打开文件编辑时才加载，不进首屏 chunk。 */
const CodeEditor = lazy(() => import("../editor/CodeEditor").then((m) => ({ default: m.CodeEditor })));
const EditorFallback = (
  <div className="grid h-full place-items-center text-ink-3">
    <Loader className="size-4 animate-spin" />
  </div>
);
/** Refusing to preview, or a fetch that failed: the same shape either way. */
/**
 * 视频预览（monocode 0.12 的增强集）：原生控制条 + 尺寸/时长/大小/格式元信息，
 * 标签页或窗口隐藏时自动暂停，关闭时释放 src。
 */
function VideoPlayer({ src, path, mimeType }: { src: string; path: string; mimeType?: string }) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const [meta, setMeta] = useState<{ width: number; height: number; duration: number } | null>(null);
  const stat = usePathMeta(path, true);
  const ext = (path.split(".").pop() ?? "").toUpperCase();

  // 页面或标签页不可见时暂停，回到前台不自动重播（不打扰）。
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    const pause = () => video.pause();
    document.addEventListener("visibilitychange", pause);
    window.addEventListener("blur", pause);
    return () => {
      document.removeEventListener("visibilitychange", pause);
      window.removeEventListener("blur", pause);
    };
  }, []);

  const formatTime = (seconds: number) => {
    if (!Number.isFinite(seconds)) return "–:––";
    const m = Math.floor(seconds / 60);
    const s = Math.floor(seconds % 60);
    return `${m}:${String(s).padStart(2, "0")}`;
  };

  const sizeLabel = stat.data?.size ? formatBytes(stat.data.size) : null;
  const format = (mimeType?.split("/")[1] ?? (ext || "video")).replace("quicktime", "mov").toUpperCase();

  return (
    <div className="flex max-h-full max-w-full flex-col items-center gap-2">
      <video
        ref={videoRef}
        src={src}
        controls
        playsInline
        onLoadedMetadata={(event) => {
          const video = event.currentTarget;
          setMeta({ width: video.videoWidth, height: video.videoHeight, duration: video.duration });
        }}
        className="max-h-[64vh] max-w-full rounded-xl border border-line bg-black"
      />
      <p className="shrink-0 font-mono text-2xs text-ink-3">
        {meta ? `${meta.width}×${meta.height} · ` : ""}
        {meta ? `${formatTime(meta.duration)} · ` : ""}
        {[format, sizeLabel].filter(Boolean).join(" · ")}
      </p>
    </div>
  );
}

function MediaNotice({ message, path }: { message: string; path: string }) {
  return (
    <div className="flex w-full max-w-sm flex-col items-center gap-3 rounded-xl border border-line bg-fill-weak px-6 py-8 text-center">
      <ImagePlus className="size-8 text-ink-3" strokeWidth={1.5} />
      <p className="text-ui leading-5 text-ink-2">{message}</p>
      <p className="break-all font-mono text-2xs leading-4 text-ink-3">{path}</p>
    </div>
  );
}

export function MediaView({ file, kind, remote }: { file: { path: string; name: string }; kind: MediaKind; remote: boolean }) {
  // 桌面走 asset 协议、手机走配对 socket 的分流在 `useMediaSrc` 里，文件预览
  // 和图片 diff 共用同一份。
  const { src, meta, notice, fetching } = useMediaSrc(file.path, kind, remote);
  // 图片走自己的查看器：棋盘格底纹 + 页脚元信息 + 锚点缩放，和 diff 里的
  // 图片预览同一个组件。audio / video / pdf 仍然用下面这套居中卡片。
  if (kind === "audio") {
    return (
      <AudioAssetView
        src={notice ? null : src}
        name={file.name}
        bytes={meta?.size}
        format={meta?.mime}
      />
    );
  }
  if (kind === "image") {
    return (
      <ImageAssetView
        src={notice ? null : src}
        name={file.name}
        bytes={meta?.size}
        format={meta?.mime}
        remoteUnavailable={notice}
      />
    );
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 overflow-auto bg-fill-weak p-6">
      {notice !== null ? (
        <MediaNotice message={notice} path={file.path} />
      ) : src == null ? (
        <Loader className="size-5 animate-spin text-ink-3" />
      ) : kind === "video" ? (
        <VideoPlayer src={src} path={file.path} mimeType={meta?.mime} />
      ) : (
        <object data={src} type="application/pdf" className="h-full w-full rounded-xl border border-line">
          <p className="p-4 text-ui text-ink-3">此浏览器无法内嵌预览 PDF。</p>
        </object>
      )}
      <p className="shrink-0 font-mono text-2xs text-ink-3">
        {file.name}
        {meta ? ` · ${meta.mime} · ${formatBytes(meta.size)}` : fetching ? " · 读取中…" : ""}
      </p>
    </div>
  );
}

/**
 * A path that is not there any more — a chat link to something since moved, a
 * tab restored after a `git clean`. Saying so is the whole job; `read_text_file`
 * used to answer this case with a raw `No such file or directory (os error 2)`.
 */
function MissingFileNotice({ path }: { path: string }) {
  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
      <ImagePlus className="size-8 text-ink-3" strokeWidth={1.5} />
      <p className="text-ui text-ink-2">文件不存在</p>
      <p className="max-w-md break-all font-mono text-2xs leading-4 text-ink-3">{path}</p>
    </div>
  );
}

/** Orbit's `isMarkdownPath`: the extensions that open in preview mode. */
function isMarkdownPath(path: string): boolean {
  const extension = (path.split(".").pop() ?? "").toLowerCase();
  return extension === "md" || extension === "mdx" || extension === "markdown";
}

/** Orbit's `MarkdownDocumentPreview`: rendered body with folded frontmatter. */
function MarkdownDocumentPreview({ text }: { text: string }) {
  const { metadata, body } = useMemo(() => splitMarkdownFrontmatter(text), [text]);
  // docs 站点存档是 MDX：<Tip>/<Frame>/<img> 会被渲染器按字面打印，先折叠成
  // 等价 markdown（纯 markdown 原样通过，聊天流不经过这里）。
  const markdown = useMemo(() => mdxToMarkdown(body), [body]);
  return (
    <>
      {metadata !== null ? (
        <details className="group/metadata mb-6 rounded-lg border border-line bg-fill-weak">
          <summary className="flex cursor-pointer list-none items-center gap-1.5 rounded-lg px-3 py-2 text-xs text-ink-2 hover:text-ink-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent [&::-webkit-details-marker]:hidden">
            <ChevronRight aria-hidden className="size-3.5 shrink-0 text-ink-3 group-open/metadata:hidden" strokeWidth={1.75} />
            <ChevronDown aria-hidden className="hidden size-3.5 shrink-0 text-ink-3 group-open/metadata:block" strokeWidth={1.75} />
            属性
          </summary>
          <pre className="whitespace-pre-wrap break-words border-t border-stroke px-3 py-2 font-mono text-xs leading-5 text-ink-2">{metadata}</pre>
        </details>
      ) : null}
      <Markdown content={markdown} />
    </>
  );
}

/** One editor pane: its tab strip (`SurfaceTabs`) above the focused file.
 * memo：会话面为画拖拽落点 / 换焦点重渲时，这里的 props 没变就不碰编辑器这棵树。 */
export const FileView = memo(function FileView({
  paneId,
  cwd,
  showGrip,
  onPaneDragStart,
}: {
  paneId: string;
  cwd: string;
  showGrip: boolean;
  onPaneDragStart?: (event: ReactPointerEvent<HTMLElement>) => void;
}) {
  const pane = useActiveWorkspace((workspace) => workspace.panes[paneId]);
  const file = pane?.files.find((item) => item.path === pane.activeFile) ?? pane?.files[0] ?? null;
  // 审阅标签页要拿「文件所在的那颗 root」跑 git：同一个 pane 里可以同时开着
  // 主目录和附加 root 的文件，用会话 cwd 去 diff 另一个仓库的文件只会报错。
  const { roots, active } = useRootScope(cwd);
  const repoCwd = file ? rootForPath(file.path, roots, active || cwd) : cwd;
  const lockOverscroll = useLockOverscroll<HTMLDivElement>();
  // 审阅标签页（单文件 diff、整版变更、历史提交）都是合成路径，后面没有
  // 真实文件，磁盘相关的 stat / 读取 / 监听全部跳过。
  const review = file != null && (file.diff != null || file.changes != null || file.commit != null || file.turn != null || file.subagent != null);
  // A diff tab is a read-only view of a working-tree comparison, not a file.
  const diff = file?.diff;
  const kind = file && !review ? mediaKind(file.path) : null;
  const preview = file && !review && kind == null ? previewKind(file.path) : null;
  // 目录不是「恰好没有扩展名的媒体」：扩展名里根本没有这个信息，只有 stat 有。
  // 所以每一条路径都问一次磁盘，同时接受标签页带过来的答案（树本来就知道那是
  // 文件夹），磁盘仍然是否决权更高的那个。
  //
  // 顺序是刻意的：不阻塞地先发一次文本读取，让常见情况（打开源码文件）不必等
  // 一次往返；只有目录会白跑那一趟，而目录本来就不常从聊天里的路径块打开。
  const stat = usePathMeta(file && !review ? file.path : null, !review);
  const isDirectory = stat.data?.isDir ?? file?.isDir ?? false;
  const missing = stat.isSuccess && stat.data === null;
  // 只对真正的文件读文本：目录读下去只会得到 `EISDIR (os error 21)`。
  const textEnabled = file != null && !review && kind == null && preview == null && !isDirectory;
  const markdown = file ? isMarkdownPath(file.path) : false;
  // Like Orbit, markdown documents open as preview and remember the mode per file.
  const [mode, setMode] = useMarkdownMode(file?.path ?? "", "preview");
  const [saving, setSaving] = useState(false);
  // The mobile shell has no ⌘S, so its save affordance lives in the footer and
  // only while there is something to save. The desktop edits and saves with the
  // keyboard alone.
  const remote = useWorkspace((state) => state.runtimeTarget) === "mobile";
  // Files open editable: typing *is* how a draft begins, and the draft — not the
  // editor component — holds the unsaved text until it is saved, which is what
  // makes closing a tab (or switching panes) safe.
  const draft = useDrafts((state) => (file ? (state.drafts[file.path] ?? state.drafts[normalizeProjectPath(file.path)]) : undefined));
  const dirty = draft !== undefined;
  const openFile = useShell((state) => state.openFile);
  const contents = useQuery({
    queryKey: ["file", file?.path ?? ""],
    queryFn: () => readTextFile(file?.path ?? ""),
    enabled: textEnabled,
    staleTime: 2000,
    refetchOnWindowFocus: true,
  });
  const queryClient = useQueryClient();
  // 磁盘变更感知：Agent（或任何进程）改了正在显示的文件，轮询发现后重读。
  // 有未保存草稿时跳过——绝不能让磁盘版本覆盖用户正在打的内容。
  const watchPath = textEnabled ? file?.path ?? null : null;
  useEffect(() => {
    if (!watchPath) return;
    const watchKey = normalizeProjectPath(watchPath);
    const stopWatching = watchFilePath(watchPath);
    const offInvalidated = onFilesInvalidated((paths) => {
      if (paths && !paths.some((item) => normalizeProjectPath(item) === watchKey)) return;
      if (draftFor(watchPath) !== undefined) return;
      void queryClient.invalidateQueries({ queryKey: ["file", watchPath] });
    });
    return () => {
      stopWatching();
      offInvalidated();
    };
  }, [watchPath, queryClient]);
  if (!file) return null;
  const rootPrefix = repoCwd ? `${normalizeProjectPath(repoCwd).replace(/\/+$/, "")}/` : "";
  const normalizedFilePath = normalizeProjectPath(file.path);
  const relative = rootPrefix && normalizedFilePath.startsWith(rootPrefix) ? normalizedFilePath.slice(rootPrefix.length) : file.path;
  // Saving is silent: the tab dot disappearing and the text being on disk are
  // the answer. Only a failure is announced.
  async function save() {
    setSaving(true);
    try {
      await saveFileDraft(file!.path);
    } catch (error) {
      toast.error(String(error instanceof Error ? error.message : error));
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="flex min-h-0 min-w-0 flex-1 flex-col" aria-label={file.name}>
      {/* Orbit keeps a pane's tabs inside the pane (`FilePane` → `SurfaceTabs`),
          so the file name sits above the content it belongs to. */}
      <SurfaceTabs paneId={paneId} showGrip={showGrip} onPaneDragStart={onPaneDragStart} />
      {file?.subagent ? (
        <SubagentSessionView key={file.path} info={file.subagent} />
      ) : file?.commit ? (
        <CommitDiffView cwd={repoCwd} sha={file.commit.sha} />
      ) : file?.turn ? (
        <TurnDiffView path={file.path} relative={relative} turn={file.turn} />
      ) : file?.changes && file.diff ? (
        <WorkingTreeDiffView cwd={repoCwd} focusKind={file.diff} />
      ) : diff ? (
        <GitFileDiffView cwd={repoCwd} path={file.path} kind={diff} />
      ) : isDirectory ? (
        <DirectoryView
          path={file.path}
          cwd={cwd}
          remote={remote}
          onOpen={(path, isDir) => openFile(path, { pin: true, isDir })}
        />
      ) : missing ? (
        <MissingFileNotice path={file.path} />
      ) : kind != null ? (
        <MediaView file={file} kind={kind} remote={remote} />
      ) : preview ? (
        <DocumentPreview path={file.path} kind={preview} name={file.name} />
      ) : markdown && contents.data != null ? (
        <MarkdownViewShell
          mode={mode}
          onModeChange={setMode}
          preview={
            <div className="markdown-preview h-full overflow-auto px-5 pb-8 pt-12">
              <MarkdownDocumentPreview text={contents.data} />
            </div>
          }
          source={
            <Suspense fallback={EditorFallback}>
              <CodeEditor
                key={`${file.path}:source`}
                value={draft ?? contents.data}
                fileName={file.name}
                filePath={file.path}
                cwd={repoCwd}
                onChange={(text) => setDraftFor(file.path, text)}
                onSave={() => void save()}
              />
            </Suspense>
          }
        />
      ) : (
        <div ref={lockOverscroll} className="file-view flex min-h-0 flex-1 flex-col overflow-hidden">
          {contents.isPending ? (
            <div className="grid h-full place-items-center text-ink-3"><Loader className="size-4 animate-spin" /></div>
          ) : contents.isError ? (
            <p className="px-4 py-3 text-xs text-ink-3">{String(contents.error)}</p>
          ) : (
            <Suspense fallback={EditorFallback}>
              <CodeEditor
                key={file.path}
                value={draft ?? contents.data ?? ""}
                fileName={file.name}
                filePath={file.path}
                cwd={repoCwd}
                onChange={(text) => setDraftFor(file.path, text)}
                onSave={() => void save()}
              />
            </Suspense>
          )}
        </div>
      )}
      <div
        onContextMenu={(event) => {
          openContextMenu(event, {
            label: "文件路径操作",
            width: 224,
            items: buildFilePathMenuItems({ path: file.path, cwd: repoCwd, isDir: isDirectory }),
          });
        }}
        className={`flex h-7 shrink-0 items-center gap-2 border-t border-stroke px-3 font-mono text-2xs text-ink-3 ${review ? "hidden" : ""}`}
      >
        <span className="min-w-0 truncate">{relative}</span>
        {remote && dirty ? (
          <button
            type="button"
            disabled={saving}
            onClick={() => void save()}
            className="ml-auto shrink-0 rounded-md bg-accent px-2.5 py-0.5 font-sans text-2xs font-medium text-accent-foreground disabled:opacity-60"
          >
            {saving ? "保存中…" : "保存"}
          </button>
        ) : null}
      </div>
    </section>
  );
});
