import { useEffect, useId, useRef, useState } from "react";
import { Popover, type PopoverAnchor } from "../../../shared/ui/Popover";
import { Check, ChevronRight, LoaderCircle, MessageSquare, Plus, Search, Sparkles, X } from "../../../shared/ui/icons";
import type { PrCheck } from "../../../lib/inbox";
import { githubCheckDetails, type GithubCheckDetails } from "../../../lib/inbox";
import { buildCiRepairRequest, type CiRepairEvidence, type CiRepairRequest } from "../model/ciRepair";
import { githubActionsJobId } from "../model/inboxChecks";

export type CheckRepair = {
  onOpenSession?: (sessionId: string) => void | Promise<void>;
  number: number;
  /** The project's chats that may take a repair (monocode's `ciRepairSessions`). */
  sessions: readonly { id: string; title: string }[];
  onStart: (request: CiRepairRequest, sessionId?: string) => void | Promise<void>;
};

/**
 * "Fix with AI" picker, ported from monocode's `ui/CheckRepairForm.tsx`.
 *
 * Choosing a chat is the one decision the user makes here: a new project chat
 * (our background session) or an existing one. Starting fetches each selected
 * job's steps and annotations first (three at a time), so the agent gets the
 * failing step and error lines instead of only a job URL. Leaving the Checks
 * tab while details load cancels the start rather than firing it late.
 */
export function CheckRepairForm({
  anchor,
  checks,
  headOid,
  cwd,
  repo,
  url,
  repair,
  blocked = false,
  onClose,
}: {
  anchor: PopoverAnchor;
  checks: PrCheck[];
  headOid: string;
  cwd: string;
  repo: string;
  url: string;
  repair: CheckRepair;
  blocked?: boolean;
  onClose: () => void;
}) {
  const [sessionId, setSessionId] = useState("");
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const listId = useId();
  const choices = [
    { id: "", title: "新的后台会话" },
    ...repair.sessions.filter((session) => (session.title || "未命名会话").toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())),
  ];
  const selectedTitle = sessionId ? repair.sessions.find((session) => session.id === sessionId)?.title || "未命名会话" : "新的后台会话";
  useEffect(() => {
    searchRef.current?.focus();
  }, []);
  useEffect(() => {
    setActive(0);
  }, [query]);
  useEffect(() => {
    setActive((index) => Math.min(index, choices.length - 1));
  }, [choices.length]);
  useEffect(() => {
    listRef.current?.querySelector(`[data-active="true"]`)?.scrollIntoView?.({ block: "nearest" });
  }, [active]);
  function dismiss(restoreFocus = true) {
    onClose();
    if (restoreFocus && anchor instanceof HTMLElement && anchor.isConnected) anchor.focus();
  }
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const starting = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  async function start() {
    if (starting.current || blocked) return;
    starting.current = true;
    setBusy(true);
    setError(null);
    try {
      const evidence = new Array<CiRepairEvidence>(checks.length);
      let nextIndex = 0;
      const loadNext = async () => {
        while (mounted.current && nextIndex < checks.length) {
          const index = nextIndex++;
          const check = checks[index];
          const jobId = githubActionsJobId(check.url, repo);
          let details: GithubCheckDetails | { notice: string } | undefined;
          try {
            details = jobId ? await githubCheckDetails(cwd, repo, jobId) : undefined;
          } catch {
            details = { notice: "Job details unavailable. Inspect the check URL for logs." };
          }
          if (!mounted.current) return;
          evidence[index] = { ...check, details };
        }
      };
      await Promise.all(Array.from({ length: Math.min(3, checks.length) }, () => loadNext()));
      if (!mounted.current) return;
      await repair.onStart(
        buildCiRepairRequest({ repo, number: repair.number, headOid, url, evidence }),
        sessionId || undefined,
      );
      if (mounted.current) onClose();
    } catch (reason) {
      if (mounted.current) setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      starting.current = false;
      if (mounted.current) setBusy(false);
    }
  }
  return (
    <Popover
      anchor={anchor}
      side="bottom"
      align="end"
      gap={6}
      width={320}
      maxHeight={460}
      role="dialog"
      aria-label="用 AI 修复检查"
      onDismiss={(reason) => dismiss(reason === "escape")}
      className="flex min-h-0 flex-col overflow-hidden"
    >
      <div className="flex shrink-0 items-start gap-2.5 px-3.5 pb-3 pt-3.5">
        <Sparkles className="mt-0.5 size-4 shrink-0 text-ink-3" strokeWidth={1.75} />
        <div className="min-w-0 flex-1">
          <p className="text-xs font-medium leading-5 text-ink-1">用 AI 修复</p>
          <p title={checks.map((check) => check.name).join(", ")} className="mt-0.5 truncate text-2xs leading-4 text-ink-3">
            {checks.length === 1 ? checks[0].name : `${checks.length} 项失败的检查`} · PR #{repair.number}
          </p>
        </div>
        <button
          type="button"
          aria-label="关闭修复选择器"
          onClick={() => dismiss()}
          className="grid size-6 shrink-0 place-items-center rounded-md text-ink-3 hover:bg-fill hover:text-ink-1"
        >
          <X className="size-3.5" strokeWidth={1.75} />
        </button>
      </div>
      <label className="mx-1.5 flex h-9 shrink-0 items-center gap-2 rounded-md bg-fill px-2.5 text-ink-3 focus-within:text-ink-2">
        <Search className="size-3.5 shrink-0" strokeWidth={1.75} />
        <input
          ref={searchRef}
          value={query}
          disabled={busy}
          role="combobox"
          aria-label="搜索项目会话"
          aria-expanded={true}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={`${listId}-${active}`}
          placeholder="搜索会话…"
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              event.preventDefault();
              setActive((index) => (index + (event.key === "ArrowDown" ? 1 : -1) + choices.length) % choices.length);
            } else if (event.key === "Enter") {
              event.preventDefault();
              setSessionId(choices[active]?.id ?? "");
            }
          }}
          className="min-w-0 flex-1 bg-transparent text-xs text-ink-1 outline-none placeholder:text-ink-3"
        />
      </label>
      <div ref={listRef} id={listId} role="listbox" aria-label="项目会话" className="my-1.5 min-h-0 max-h-56 overflow-y-auto overscroll-none px-1.5">
        {choices.map((session, index) => {
          const selected = sessionId === session.id;
          const Icon = session.id ? MessageSquare : Plus;
          return (
            <button
              key={session.id}
              id={`${listId}-${index}`}
              type="button"
              role="option"
              aria-label={session.title || "未命名会话"}
              aria-selected={selected}
              disabled={busy}
              data-active={index === active}
              onMouseEnter={() => setActive(index)}
              onFocus={() => setActive(index)}
              onClick={() => setSessionId(session.id)}
              className={`flex h-9 w-full items-center gap-2.5 rounded-lg px-2.5 text-left text-xs disabled:opacity-50 ${
                index === active ? "bg-selection text-ink-1" : "text-ink-2 hover:bg-fill hover:text-ink-1"
              }`}
            >
              <Icon className="size-3.5 shrink-0 text-ink-3" strokeWidth={1.75} />
              <span className="min-w-0 flex-1 truncate" title={session.title || "未命名会话"}>
                {session.title || "未命名会话"}
              </span>
              {selected ? <Check className="size-3.5 shrink-0 text-ink-2" strokeWidth={1.75} /> : null}
            </button>
          );
        })}
        {choices.length === 1 && query.trim() ? <p className="px-2.5 py-3 text-xs text-ink-3">没有匹配的会话</p> : null}
      </div>
      {error ? (
        <p role="alert" className="px-3.5 pb-3 text-xs leading-4 text-negative">
          {error}
        </p>
      ) : null}
      {blocked && !busy ? (
        <p role="status" className="px-3.5 pb-3 text-xs leading-4 text-ink-3">
          等最新的检查结果出来再开始修复。
        </p>
      ) : null}
      <div className="flex shrink-0 items-center gap-3 border-t border-stroke px-3 py-2.5">
        <div className="min-w-0 flex-1 text-2xs leading-4">
          <p className="truncate text-ink-2" title={selectedTitle}>
            {selectedTitle}
          </p>
          <p className="text-ink-3">附带 CI 详情</p>
        </div>
        <button
          type="button"
          disabled={busy || blocked}
          onClick={() => void start()}
          className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md bg-ink-1 px-2.5 text-xs font-medium text-background-base hover:bg-ink-1/80 disabled:opacity-50 focus-visible:outline focus-visible:outline-1 focus-visible:outline-ink-1/50"
        >
          {busy ? <LoaderCircle className="size-3.5 animate-spin" strokeWidth={1.75} /> : null}
          {busy ? "准备中…" : "开始修复"}
          {!busy ? <ChevronRight className="size-3" strokeWidth={1.75} /> : null}
        </button>
      </div>
    </Popover>
  );
}
