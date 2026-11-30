import { useCallback, useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ChatPane } from "../../chat/ChatPane";
import {
  closeWorkspaceConnection,
  connectionOwningSession,
  connectionSnapshot,
  openWorkspaceConnection,
} from "../../../lib/rpc";
import { useWorkspace } from "../../../lib/store";
import { forgetInboxAsk, inboxAskKey, inboxAskRef, rememberInboxAsk, type InboxAskContext } from "../../../lib/inbox-ask";
import { latestInboxLink, linkInboxSession, unlinkInboxSession } from "../model/inboxLinks";
import { buildReviewPrompt, type ReviewContextPack } from "../model/inboxReview";
import { lastAssistantText, parseReviewReport, type ReviewFinding } from "../model/reviewFindings";
import { ReviewFindingsPanel } from "./ReviewFindingsPanel";
import { engineLabel, resolveReviewEngine, useReviewEngine, type ReviewEngine } from "../model/reviewEngine";
import { ensureSessionModes, sendPrompt } from "../../../lib/rpc";
import { useDragResize } from "../../../shared/hooks/useDragResize";
import {
  githubPrDiff,
  githubWorkItemDetails,
  gitlabMrDiff,
  gitlabWorkItemDetails,
  reviewContextPack,
  useCoderabbitStatus,
} from "../../../lib/inbox";
import { ErrorBoundary } from "../../../shared/ui/ErrorBoundary";
import { Loader, PanelLeft, RotateCcw } from "../../../shared/ui/icons";
import { SessionScope } from "../../shell/session-scope";
import type { InboxRowItem } from "../model/inboxView";

/**
 * 「Ask · repo#123」: the docked conversation for one inbox item.
 *
 * Ported from monocode's `InboxDiscussionPanel`, with one difference forced by
 * our shell: monocode portals its own session view into the panel, we start a
 * real pi connection per item and render our existing `ChatPane` against it via
 * `SessionScope`. Same behaviour the user sees — a chat beside the item, its own
 * conversation, restart and close controls — while the workspace's own session
 * keeps running untouched (`background: true` keeps it off the project route).
 *
 * The item travels with every prompt through `lib/inbox-ask`, so the agent knows
 * which merge request it is discussing and stays read-only towards it.
 */

let rememberedWidth = 440;

function askContext(item: InboxRowItem): InboxAskContext {
  return {
    key: inboxAskKey(item),
    title: item.title,
    url: item.url,
    provider: item.provider,
  };
}

/** A connection nobody has talked to yet is discarded instead of left running. */
function isEmptyConnection(connectionId: string) {
  const messages = connectionSnapshot(connectionId)?.transcript.messages ?? [];
  return messages.length === 0;
}

export function AskPane({
  item,
  cwd,
  mode = "ask",
  onClose,
}: {
  item: InboxRowItem;
  cwd: string;
  /** `review` runs the review protocol once, then continues as a conversation. */
  mode?: "ask" | "review";
  onClose: () => void;
}) {
  const runtimeTarget = useWorkspace((state) => state.runtimeTarget);
  const backend = runtimeTarget === "desktop" || runtimeTarget === "mobile";
  // The review protocol stands on its own; the CodeRabbit section is only added
  // when that optional CLI is actually installed and signed in.
  const coderabbit = useCoderabbitStatus(backend && mode === "review");
  const [storedEngine, setStoredEngine] = useReviewEngine();
  const coderabbitReady = coderabbit.data?.authenticated === true;
  const engine = resolveReviewEngine(storedEngine, coderabbitReady);

  // The review needs what is around the diff, not only the diff: changed files,
  // their tests, the project's review rules and recent commits — assembled
  // locally, budgeted, and shared with the detail pane's diff query.
  const reviewable = mode === "review" && backend && item.kind === "pr";
  const diffQ = useQuery({
    queryKey: ["inbox", "diff", item.provider, item.repo, item.number, false],
    queryFn: () =>
      item.provider === "github"
        ? githubPrDiff(cwd, item.repo, item.number, false)
        : gitlabMrDiff(item.repo, item.number),
    enabled: reviewable,
    staleTime: 60_000,
  });
  const changedPaths = diffQ.data?.files.map((file) => file.path) ?? [];
  const packQ = useQuery({
    queryKey: ["inbox", "review-pack", cwd, changedPaths.join("\n")],
    queryFn: () => reviewContextPack(cwd, changedPaths),
    enabled: reviewable && Boolean(cwd) && changedPaths.length > 0,
    staleTime: 5 * 60_000,
  });
  // Settled = we know whether there is a pack. A diff failure still settles: the
  // review then works from the remote diff the agent fetches itself.
  const packSettled = diffQ.isError || packQ.isError || (!diffQ.isLoading && !packQ.isLoading);
  const [connectionId, setConnectionId] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const current = useRef("");
  // Every open attempt takes a ticket; a superseded one (`item` changed, panel
  // closed, StrictMode's double mount) closes the connection it started instead
  // of leaving a stray pi process behind.
  const generation = useRef(0);
  const resize = useDragResize({
    min: 360,
    max: () => Math.max(360, window.innerWidth - 650),
    initial: rememberedWidth,
    defaultWidth: 440,
    direction: "left",
    onCommit: (width) => {
      rememberedWidth = width;
    },
  });

  // The item's description travels with the conversation (monocode's
  // `inboxAsk.description`): the agent must not have to fetch it just to know
  // what it is being asked about. Shares the detail pane's query cache.
  const detailsQ = useQuery({
    queryKey: ["inbox", "details", item.provider, item.repo, item.kind, item.number],
    queryFn: () =>
      item.provider === "github"
        ? githubWorkItemDetails(cwd, item.repo, item.kind, item.number)
        : gitlabWorkItemDetails(item.repo, item.kind, item.number),
    enabled: backend,
    staleTime: 60_000,
  });

  const open = useCallback(async () => {
    const mine = ++generation.current;
    setLoading(true);
    setError(null);
    try {
      const project = cwd || useWorkspace.getState().cwd;
      if (!project) throw new Error("先打开一个项目，再针对条目提问");
      const key = inboxAskKey(item);
      const context = askContext(item);
      // Same item, same conversation: the newest Ask link is the session to
      // resume (monocase keeps one Ask session per inbox key).
      const remembered = latestInboxLink(key, mode)?.sessionFile ?? "";
      // Same item, same conversation: reuse the live connection holding it,
      // otherwise revive the recorded session file (monocase keeps one session
      // per inbox key for exactly this reason).
      const live = remembered ? connectionOwningSession(remembered) : "";
      const id = live || (await openWorkspaceConnection(project, `${project}#inbox-${crypto.randomUUID().slice(0, 8)}`, {
        background: true,
        ...(remembered ? { sessionPath: remembered } : {}),
      }));
      if (mine !== generation.current) {
        if (!live) void closeWorkspaceConnection(id, "Ask 会话已取消").catch(() => undefined);
        return;
      }
      current.current = id;
      if (mode === "ask") rememberInboxAsk(id, context);
      setConnectionId(id);
    } catch (reason) {
      if (mine === generation.current) setError(String(reason));
    } finally {
      if (mine === generation.current) setLoading(false);
    }
  }, [cwd, item, mode]);

  useEffect(() => {
    if (!connectionId || !detailsQ.data) return;
    rememberInboxAsk(connectionId, { ...askContext(item), description: detailsQ.data.body });
  }, [connectionId, detailsQ.data, item]);

  useEffect(() => {
    if (!backend) {
      setLoading(false);
      return;
    }
    void open();
    return () => {
      generation.current += 1;
      const id = current.current;
      current.current = "";
      if (!id) return;
      // Keep the conversation the user actually started — the shell adopts a
      // connection nobody owns into a background tab, and it must keep behaving
      // like an Ask (item context attached). Only an untouched process is
      // discarded.
      if (isEmptyConnection(id)) {
        forgetInboxAsk(id);
        void closeWorkspaceConnection(id, "Ask 面板已关闭").catch(() => undefined);
      }
    };
    // A different item is a different conversation; metadata refreshes are not.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inboxAskKey(item), backend]);

  const restart = async () => {
    const previous = current.current;
    current.current = "";
    setConnectionId("");
    // A restart is a new conversation: drop the old link so reopening this item
    // resumes the new one, and close the connection that was running it.
    const key = inboxAskKey(item);
    const previousFile = latestInboxLink(key, mode)?.sessionFile;
    if (previousFile) unlinkInboxSession(key, previousFile);
    if (previous) {
      forgetInboxAsk(previous);
      await closeWorkspaceConnection(previous, "Ask 已重新开始").catch(() => undefined);
    }
    await open();
  };

  return (
    <aside
      ref={resize.setPaneRef}
      aria-label={`Ask about ${inboxAskRef(item)}`}
      className="relative flex min-h-0 min-w-0 shrink-0 flex-col border-l border-stroke max-[1100px]:absolute max-[1100px]:inset-0 max-[1100px]:z-10 max-[1100px]:!w-auto"
    >
      <div
        role="separator"
        aria-label="调整 Ask 面板宽度"
        aria-orientation="vertical"
        onPointerDown={resize.onPointerDown}
        onDoubleClick={resize.onDoubleClick}
        className="absolute inset-y-0 -left-1 z-20 w-2 cursor-col-resize"
      />
      <header className="flex h-11 shrink-0 items-center gap-1 border-b border-stroke px-3">
        <span className="min-w-0 flex-1 truncate text-xs font-medium text-ink-1">
          {mode === "review" ? "Review" : "Ask"} · {inboxAskRef(item)}
        </span>
        <button
          type="button"
          title={mode === "review" ? "重新评审" : "重新开始对话"}
          aria-label={mode === "review" ? "重新评审" : "重新开始对话"}
          disabled={loading}
          onClick={() => void restart()}
          className="grid size-6 place-items-center rounded-md text-ink-3 hover:bg-fill-strong hover:text-ink-1 disabled:opacity-40"
        >
          <RotateCcw className="size-3.5" strokeWidth={1.75} />
        </button>
        <button
          type="button"
          title="关闭面板"
          aria-label="关闭面板"
          onClick={onClose}
          className="grid size-6 place-items-center rounded-md text-ink-3 hover:bg-fill-strong hover:text-ink-1"
        >
          <PanelLeft className="size-3.5" strokeWidth={1.75} />
        </button>
      </header>
      {!backend ? (
        <p className="px-3 py-3 text-xs leading-relaxed text-ink-3">Ask 需要桌面端或已配对的手机端连接。</p>
      ) : error ? (
        <div role="alert" className="flex flex-col gap-2 px-3 py-3">
          <p className="text-xs text-negative">{error}</p>
          <button
            type="button"
            onClick={() => void open()}
            className="h-7 self-start rounded-md border border-stroke px-2.5 text-xs text-ink-2 hover:bg-fill hover:text-ink-1"
          >
            重试
          </button>
        </div>
      ) : (
        <div className="relative min-h-0 min-w-0 flex-1">
          {loading || !connectionId ? (
            <div className="flex items-center gap-2 px-3 py-3 text-xs text-ink-3">
              <Loader className="size-3.5 animate-spin" />
              正在开启会话…
            </div>
          ) : mode === "review" && !packSettled ? (
            <div className="flex items-center gap-2 px-3 py-3 text-xs text-ink-3">
              <Loader className="size-3.5 animate-spin" />
              正在装配评审上下文（改动文件、测试、项目规范、最近提交）…
            </div>
          ) : (
            <ErrorBoundary label="Ask 会话" resetKey={connectionId}>
              <SessionScope connectionId={connectionId}>
                <ScopedAskPane
                  paneId={`inbox-${mode}:${inboxAskRef(item)}`}
                  connectionId={connectionId}
                  item={item}
                  mode={mode}
                  description={detailsQ.data?.body ?? ""}
                  engine={engine}
                  pack={packQ.data}
                  engineSwitchable={mode === "review"}
                  coderabbitReady={coderabbitReady}
                  onEngineChange={(next) => {
                    setStoredEngine(next);
                    // A different engine is a different review: start over.
                    void restart();
                  }}
                />
              </SessionScope>
            </ErrorBoundary>
          )}
        </div>
      )}
    </aside>
  );
}

/**
 * The chat stack, laid out exactly like a session pane in the workspace: the
 * connecting / offline states are ChatPane's own business, not this panel's.
 */
function ScopedAskPane({
  paneId,
  connectionId,
  item,
  mode,
  description,
  engine,
  pack,
  engineSwitchable,
  coderabbitReady,
  onEngineChange,
}: {
  paneId: string;
  connectionId: string;
  item: InboxRowItem;
  mode: "ask" | "review";
  description: string;
  engine: ReviewEngine;
  pack?: ReviewContextPack;
  engineSwitchable: boolean;
  coderabbitReady: boolean;
  onEngineChange: (engine: ReviewEngine) => void;
}) {
  // The link is recorded in here: a brand-new session only gets its file once
  // pi writes the first turn, and this pane is subscribed to that snapshot.
  const sessionFile = useWorkspace((state) => state.state?.sessionFile);
  useEffect(() => {
    if (!sessionFile) return;
    linkInboxSession({
      itemKey: inboxAskKey(item),
      repo: item.repo,
      kind: item.kind,
      number: item.number,
      sessionFile,
      title: item.title,
      provider: item.provider,
      url: item.url,
      purpose: mode === "review" ? "review" : "ask",
    });
  }, [sessionFile, item, mode]);

  // A review is a request, not a question: it starts on its own once the session
  // is live. Guarded by a ref so a re-render (or a snapshot tick) never sends it
  // twice — the protocol is expensive and must be idempotent.
  const [reviewError, setReviewError] = useState<string | null>(null);
  const started = useRef(false);
  const connection = useWorkspace((state) => state.connection);
  useEffect(() => {
    if (mode !== "review" || started.current) return;
    if (connection !== "online" || !connectionId) return;
    // The pane is only mounted once the pack resolved (see the gate below), so
    // a review never starts without the local context.

    started.current = true;
    const prompt = buildReviewPrompt({
      provider: item.provider,
      kind: item.kind,
      repo: item.repo,
      number: item.number,
      title: item.title,
      url: item.url,
      description,
    }, { engine, pack });
    void (async () => {
      try {
        await ensureSessionModes(connectionId);
        await sendPrompt({ type: "prompt", message: prompt }, connectionId, false);
      } catch (error) {
        started.current = false;
        setReviewError(String(error));
      }
    })();
  }, [mode, connection, connectionId, item, description, engine, pack]);

  const running = useWorkspace((state) => state.transcript.running);
  const messages = useWorkspace((state) => state.transcript.messages);
  const report = mode === "review" ? parseReviewReport(lastAssistantText(messages)) : null;
  const reviewed = started.current && !running;
  const [repairing, setRepairing] = useState(false);

  // The fix → re-review loop, scoped to what the reader selected instead of
  // "whatever you think is critical".
  const repair = async (selected: ReviewFinding[]) => {
    if (repairing || selected.length === 0) return;
    setRepairing(true);
    try {
      const list = selected
        .map((finding) => `- [${finding.severity}] ${finding.file}${finding.line != null ? `:${finding.line}` : ""} ${finding.issue}${finding.fix ? ` —— 建议：${finding.fix}` : ""}`)
        .join("\n");
      await sendPrompt(
        {
          type: "prompt",
          message: `按上面的评审结论修复以下 ${selected.length} 条发现：\n${list}\n\n只改这些，保留无关本地改动，跑相关测试，然后重新跑同样的评审来验证。不要提交或推送。`,
        },
        connectionId,
        false,
      );
    } catch (error) {
      setReviewError(String(error));
    } finally {
      setRepairing(false);
    }
  };

  return (
    <div className="chat-pane-background relative isolate flex h-full min-h-0 min-w-0 flex-1 flex-col">
      {mode === "review" ? (
        <div
          data-review-bar
          className="flex h-8 shrink-0 items-center gap-2 border-b border-stroke px-3 text-2xs text-ink-3"
        >
          {engineSwitchable ? (
            <div role="radiogroup" aria-label="评审引擎" className="flex items-center gap-px rounded-md bg-fill/70 p-0.5">
              {(["agent", "coderabbit"] as const).map((option) => {
                const disabled = option === "coderabbit" && !coderabbitReady;
                return (
                  <button
                    key={option}
                    type="button"
                    role="radio"
                    aria-checked={engine === option}
                    disabled={disabled}
                    title={
                      disabled
                        ? "CodeRabbit CLI 未安装或未登录（设置 → 代码评审）"
                        : option === "coderabbit"
                          ? "由 CodeRabbit CLI 产生 findings"
                          : "用你自己的模型评审"
                    }
                    onClick={() => {
                      if (option !== engine) onEngineChange(option);
                    }}
                    className={`h-5 rounded px-1.5 text-2xs leading-none ${
                      engine === option ? "bg-selection text-ink-1" : "text-ink-3 hover:text-ink-1"
                    } disabled:cursor-default disabled:opacity-40`}
                  >
                    {engineLabel(option)}
                  </button>
                );
              })}
            </div>
          ) : (
            <span>{engineLabel(engine)}</span>
          )}
          <span className={`inline-flex items-center gap-1 ${running ? "text-accent" : "text-ink-3"}`}>
            {running ? <Loader className="size-3 animate-spin" /> : null}
            {running ? "评审中…" : reviewed ? "评审完成" : "准备中"}
          </span>
          <span className="min-w-0 flex-1" />
        </div>
      ) : null}
      {mode === "review" && report ? (
        <ReviewFindingsPanel report={report} onFix={(selected) => void repair(selected)} fixing={repairing} />
      ) : null}
      {reviewError ? <p className="px-3 py-2 text-xs text-negative">评审未能开始：{reviewError}</p> : null}
      <ChatPane paneId={paneId} />
    </div>
  );
}
