import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { Copy, GripVertical, Trash, X } from "../../../shared/ui/icons";
import { artifactLabel, deleteArtifact } from "../artifacts";
import { ArtifactContent, useArtifact } from "./ArtifactContent";

/**
 * 一份产物的读者页：标题栏、正文、两个动作。
 *
 * 标题栏走 app 自己的 `PageHeader` 形状（关掉 + 名字 + 动作），既能当整页
 * 也能作为统一工作台里的可拖拽面板（`embedded`）。
 */
export function ArtifactReader({
  id,
  onClose,
  embedded = false,
  showGrip = false,
  onPaneDragStart,
}: {
  id: string;
  onClose: () => void;
  embedded?: boolean;
  showGrip?: boolean;
  onPaneDragStart?: (event: ReactPointerEvent<HTMLElement>) => void;
}) {
  const { artifact, loaded, error, setError } = useArtifact(id);
  const [copied, setCopied] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => setCopied(false), [id]);

  useEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      onClose();
    };
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [onClose]);

  const label = artifact ? artifactLabel(artifact.kind) : "产物";

  async function onDelete() {
    if (!artifact || deleting) return;
    if (!window.confirm(`删除「${artifact.title}」？`)) return;
    setDeleting(true);
    setError(null);
    try {
      await deleteArtifact(artifact.id);
      if (mounted.current) onClose();
    } catch {
      setError(`无法删除这个${label}。`);
    } finally {
      setDeleting(false);
    }
  }

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col">
      <header
        data-window-controls-pad={!embedded ? "" : undefined}
        className={`flex ${embedded ? "h-9" : "h-10"} shrink-0 select-none items-center gap-1.5 border-b border-stroke px-2 ${
          onPaneDragStart ? "cursor-grab touch-none active:cursor-grabbing" : ""
        }`}
        onPointerDown={(event) => {
          if (event.button !== 0 || !onPaneDragStart) return;
          if ((event.target as HTMLElement | null)?.closest("[data-no-drag]")) return;
          onPaneDragStart(event);
        }}
      >
        {embedded ? (
          showGrip ? <GripVertical className="size-3.5 shrink-0 text-ink-3" strokeWidth={1.75} /> : null
        ) : (
          <button
            type="button"
            data-no-drag
            onClick={onClose}
            aria-label="关闭"
            title="关闭"
            className="grid size-6.5 shrink-0 place-items-center rounded-md text-ink-3 hover:bg-fill-strong hover:text-ink-1"
          >
            <X className="size-3.5" strokeWidth={2} />
          </button>
        )}
        <span className="min-w-0 flex-1 truncate text-ui font-medium text-ink-1">
          {artifact?.title ?? label}
        </span>
        {artifact ? (
          <>
            <button
              type="button"
              data-no-drag
              disabled={deleting}
              onClick={() => void onDelete()}
              aria-label={`删除${label}`}
              title={`删除${label}`}
              className="grid size-6.5 shrink-0 place-items-center rounded-md text-ink-3 hover:bg-fill-strong hover:text-ink-1 disabled:opacity-40"
            >
              <Trash className="size-3.5" strokeWidth={1.75} />
            </button>
            <button
              type="button"
              data-no-drag
              onClick={() =>
                void navigator.clipboard?.writeText(artifact.body).then(
                  () => setCopied(true),
                  () => setError(`无法复制这个${label}。`),
                )
              }
              aria-label={copied ? "已复制" : `复制${label}`}
              title={copied ? "已复制" : `复制${label}`}
              className="grid size-6.5 shrink-0 place-items-center rounded-md text-ink-3 hover:bg-fill-strong hover:text-ink-1"
            >
              <Copy className="size-3.5" strokeWidth={1.75} />
            </button>
          </>
        ) : null}
        {embedded ? (
          <button
            type="button"
            data-no-drag
            onClick={onClose}
            aria-label="关闭"
            title="关闭"
            className="grid size-6.5 shrink-0 place-items-center rounded-md text-ink-3 hover:bg-fill-strong hover:text-ink-1"
          >
            <X className="size-3.5" strokeWidth={1.75} />
          </button>
        ) : null}
      </header>
      <div className={`min-h-0 flex-1 px-4 py-3 ${artifact?.kind === "html" ? "flex flex-col overflow-hidden" : "overflow-y-auto overscroll-none"}`}>
        {!loaded ? (
          <p role="status" className="text-ui text-ink-3">读取中…</p>
        ) : error && !artifact ? (
          <p role="alert" className="text-ui text-ink-2">{error}</p>
        ) : !artifact ? (
          <p role="status" className="text-ui text-ink-3">这个产物已经不在了（会话里那条卡片来自一次没有落盘的保存）。</p>
        ) : (
          <article
            data-artifact-reader={artifact.id}
            className={artifact.kind === "html" ? "flex min-h-0 flex-1 flex-col" : undefined}
          >
            <ArtifactContent artifact={artifact} />
            {error ? (
              <p role="alert" className="mt-3 shrink-0 text-xs text-ink-2">{error}</p>
            ) : null}
          </article>
        )}
      </div>
    </div>
  );
}
