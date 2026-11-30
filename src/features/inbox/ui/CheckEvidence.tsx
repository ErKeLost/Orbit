import { useEffect, useMemo, useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { gitCommitFileDiff } from "../../../platform/tauri/fs";
import { report } from "../../../lib/rpc";
import { FileTypeIcon } from "../../shell/FileTypeIcon";
import { CircleAlert, CircleX, ExternalLink } from "../../../shared/ui/icons";
import type { GithubCheckAnnotation } from "../../../lib/inbox";

type SourceCache = Map<string, Promise<string | null>>;

/**
 * Error annotations of a failed job as cards, ported from monocode's
 * `ui/CheckEvidence.tsx`: file + line, the three source lines around it read
 * from the checked commit (never the working tree), then the message. Source
 * previews share reads within a job so ten annotations on one file cost one
 * `git show`.
 */
export function CheckEvidence({
  annotations,
  cwd,
  repo,
  headOid,
}: {
  annotations: GithubCheckAnnotation[];
  cwd: string;
  repo: string;
  headOid: string;
}) {
  const [showAll, setShowAll] = useState(false);
  const sources = useMemo<SourceCache>(() => new Map(), [cwd, headOid]);
  return (
    <div className="min-w-0 space-y-3">
      {(showAll ? annotations : annotations.slice(0, 5)).map((annotation, index) => (
        <CheckAnnotation
          key={`${headOid}:${annotation.path}:${annotation.line}:${index}`}
          annotation={annotation}
          cwd={cwd}
          repo={repo}
          headOid={headOid}
          sources={sources}
        />
      ))}
      {!showAll && annotations.length > 5 ? (
        <button
          type="button"
          onClick={() => setShowAll(true)}
          className="rounded px-2 py-1 text-2xs text-ink-3 hover:bg-fill hover:text-ink-1"
        >
          再显示 {annotations.length - 5} 条
        </button>
      ) : null}
    </div>
  );
}

function CheckAnnotation({
  annotation,
  cwd,
  repo,
  headOid,
  sources,
}: {
  annotation: GithubCheckAnnotation;
  cwd: string;
  repo: string;
  headOid: string;
  sources: SourceCache;
}) {
  const relative = annotation.path.replace(/^\.\//, "");
  const validPath =
    Boolean(relative) && !/[\\:\x00-\x1f]/.test(relative) && relative.split("/").every((part) => part && part !== "." && part !== "..");
  const validCommit = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(headOid);
  const validLine = Number.isSafeInteger(annotation.line) && annotation.line > 0;
  const canRead = Boolean(cwd) && validPath && validCommit && validLine;
  const sourceKey = `${cwd}:${headOid}:${relative}`;
  const [source, setSource] = useState<{ key: string; text: string | null } | null>(null);
  useEffect(() => {
    if (!canRead) return;
    let active = true;
    let request = sources.get(relative);
    if (!request) {
      request = gitCommitFileDiff(cwd, headOid, relative)
        .then((file) => (file && !file.binary && !file.tooLarge && typeof file.current === "string" ? file.current : null))
        .catch(() => null);
      sources.set(relative, request);
    }
    void request.then((text) => {
      if (active) setSource({ key: sourceKey, text });
    });
    return () => {
      active = false;
    };
  }, [canRead, cwd, headOid, relative, sourceKey, sources]);
  const text = source?.key === sourceKey ? source.text : null;
  const lines = text?.split(/\r?\n/);
  const firstLine = Math.max(1, annotation.line - 1);
  const excerpt = lines && annotation.line <= lines.length ? lines.slice(firstLine - 1, annotation.line + 1) : [];
  const validRepo = /^[\w.-]+\/[\w.-]+$/.test(repo) && repo.split("/").every((part) => part !== "." && part !== "..");
  const fileUrl =
    validRepo && validPath && validCommit
      ? `https://github.com/${repo}/blob/${headOid}/${relative.split("/").map(encodeURIComponent).join("/")}${validLine ? `#L${annotation.line}` : ""}`
      : null;
  const location = `${annotation.path}${validLine ? `:${annotation.line}` : ""}`;
  const [messageTitle, ...messageLines] = annotation.message.split(/\r?\n/);
  const Mark = annotation.level === "failure" ? CircleX : CircleAlert;
  return (
    <div className="min-w-0 overflow-hidden rounded-lg border border-stroke bg-fill-weak/40">
      {annotation.path ? (
        <div className="flex min-w-0 items-center gap-1.5 border-b border-stroke bg-fill/40 px-3 py-2 text-xs text-ink-2">
          <FileTypeIcon name={annotation.path} isDir={false} size={13} />
          <span title={location} className="min-w-0 flex-1 truncate">
            {location}
          </span>
          {fileUrl ? (
            <button
              type="button"
              title="在 checked commit 查看源码"
              aria-label={`在 GitHub 查看 ${location}`}
              onClick={() => void openUrl(fileUrl).catch(report)}
              className="-my-1 -mr-1 grid size-6 shrink-0 place-items-center rounded text-ink-3 hover:bg-fill hover:text-ink-1"
            >
              <ExternalLink className="size-3" strokeWidth={1.75} />
            </button>
          ) : null}
        </div>
      ) : null}
      {excerpt.length ? (
        <div className="overflow-x-auto py-2 font-mono text-2xs leading-5" aria-label={`${headOid} 处的源码`}>
          {excerpt.map((line, index) => (
            <div
              key={index}
              className={`flex min-w-max gap-4 border-l-2 pr-3 ${
                firstLine + index === annotation.line ? "border-negative/40 bg-negative/5 text-ink-1" : "border-transparent text-ink-3"
              }`}
            >
              <span className="w-8 shrink-0 select-none text-right tabular-nums text-ink-3/70">{firstLine + index}</span>
              <code className="whitespace-pre">{line || " "}</code>
            </div>
          ))}
        </div>
      ) : null}
      <div className={`flex min-w-0 items-start gap-2 px-3 py-3 ${excerpt.length ? "border-t border-stroke" : ""}`}>
        <Mark className={`mt-0.5 size-3 shrink-0 ${annotation.level === "failure" ? "text-negative/80" : "text-warning/80"}`} strokeWidth={1.75} />
        <div className="min-w-0 flex-1">
          <p className="max-h-32 overflow-auto whitespace-pre-wrap break-words text-xs text-ink-2">{messageTitle}</p>
          {messageLines.length ? (
            <pre className="mt-1.5 max-h-60 overflow-auto whitespace-pre-wrap break-words font-mono text-2xs leading-relaxed text-ink-3">
              {messageLines.join("\n")}
            </pre>
          ) : null}
          {canRead && source?.key === sourceKey && !excerpt.length ? (
            <p className="mt-2 text-[10px] text-ink-3/70">这个 commit 上没有可预览的源码。</p>
          ) : null}
        </div>
      </div>
    </div>
  );
}
