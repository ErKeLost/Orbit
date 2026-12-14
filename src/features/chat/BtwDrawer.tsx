import { useCallback, useEffect, useRef, useState } from "react";
import { forkSession, promoteBtwSession } from "../../lib/fork";
import {
  closeWorkspaceConnection,
  connectionSnapshot,
  openWorkspaceConnection,
  report,
  request,
  sendPrompt,
  subscribeSnapshot,
} from "../../lib/rpc";
import type { Part, PiMessage, Tool } from "../../lib/protocol";
import { Markdown } from "../../components/Markdown";
import { ArrowUp, Check, GitBranch, Loader, Square, X } from "../../shared/ui/icons";
import { useWorkspaceTabs } from "../shell/use-workspace-tabs";
import type { BtwRequest } from "./btwStore";

const BTW_SYSTEM_PREFIX = `<side_question>
You are answering a quick side question (/btw) in an isolated read-only fork of the user's conversation.
- You can read files, grep, find, ls, and inspect read-only git history to check facts accurately.
- Stay strictly read-only: do not modify files or start subagents.
- Answer concisely and directly with exact file paths / symbols when relevant.
</side_question>`;

function messageText(message: PiMessage): string {
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return "";
  return message.content
    .filter((part: Part) => part.type === "text" && typeof part.text === "string")
    .map((part: Part) => part.text ?? "")
    .join("");
}

type Props = {
  btw: BtwRequest;
  onClose: () => void;
};

/**
 * `/btw` 旁路分叉提问面板：
 * 后台从当前会话 JSONL 分叉出独立只读连接（挂 `session-guard` readonly 守卫），
 * 在主会话运行期间并发查代码回答，不污染主上下文；支持追问与一键转为正式会话/工作树。
 */
export function BtwDrawer({ btw, onClose }: Props) {
  const tabs = useWorkspaceTabs();
  const [connId, setConnId] = useState<string>("");
  const [btwSessionPath, setBtwSessionPath] = useState<string>("");
  const [status, setStatus] = useState<"starting" | "running" | "idle" | "error">("starting");
  const [error, setError] = useState<string | null>(null);
  const [messages, setMessages] = useState<Array<{ role: "user" | "assistant"; text: string }>>([]);
  const [tools, setTools] = useState<Array<{ id: string; tool: Tool }>>([]);
  const [followUp, setFollowUp] = useState("");
  const [promoting, setPromoting] = useState(false);
  const baseMessageCount = useRef(0);
  const connIdRef = useRef("");
  const scrollerRef = useRef<HTMLDivElement>(null);

  const syncFromSnapshot = useCallback((id: string) => {
    const snap = connectionSnapshot(id);
    if (!snap) return;
    const all = snap.transcript.messages;
    const added = all.slice(baseMessageCount.current);
    const display: Array<{ role: "user" | "assistant"; text: string }> = [];
    for (const item of added) {
      const role = item.message.role;
      if (role !== "user" && role !== "assistant") continue;
      let text = messageText(item.message);
      if (role === "user" && text.includes("</side_question>")) {
        text = text.split("</side_question>").slice(1).join("</side_question>").trim();
      }
      if (text.trim()) display.push({ role, text });
    }
    setMessages(display);
    setTools(Object.entries(snap.transcript.tools).map(([toolId, tool]) => ({ id: toolId, tool })));
    if (snap.transcript.error) {
      setError(snap.transcript.error);
      setStatus("error");
    } else if (snap.transcript.running || snap.transcript.submitted) {
      setStatus("running");
    } else if (display.some((m) => m.role === "assistant")) {
      setStatus("idle");
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    let unsub: (() => void) | null = null;
    const id = `btw:${btw.id}`;
    connIdRef.current = id;

    const start = async () => {
      try {
        setStatus("starting");
        setError(null);
        const forked = await forkSession({
          sourcePath: btw.sourceSessionPath,
          cwd: btw.cwd,
          mode: "btw",
          title: `btw: ${btw.question.slice(0, 32)}`,
        });
        if (cancelled) return;
        setBtwSessionPath(forked.sessionPath);
        setConnId(id);

        await openWorkspaceConnection(btw.cwd, id, { sessionPath: forked.sessionPath, background: true }, () => false);
        if (cancelled) {
          void closeWorkspaceConnection(id, "btw closed").catch(() => undefined);
          return;
        }
        const initialSnap = connectionSnapshot(id);
        baseMessageCount.current = initialSnap?.transcript.messages.length ?? 0;

        // Arm Orbit's native read-only session guard so /btw is hard-enforced read-only.
        await request(
          { type: "prompt", message: `/gui-session-guard ${JSON.stringify({ level: "readonly", root: btw.cwd })}` },
          15_000,
          id,
        ).catch(() => undefined);

        unsub = subscribeSnapshot(id, () => syncFromSnapshot(id));
        const body = btw.quotedText
          ? `${BTW_SYSTEM_PREFIX}\n\n引用内容：\n> ${btw.quotedText.replace(/\n/g, "\n> ")}\n\n问题：${btw.question}`
          : `${BTW_SYSTEM_PREFIX}\n\n${btw.question}`;
        setStatus("running");
        await sendPrompt({ type: "prompt", message: body }, id, false);
        syncFromSnapshot(id);
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
          setStatus("error");
        }
      }
    };

    void start();
    return () => {
      cancelled = true;
      unsub?.();
      if (connIdRef.current) {
        void closeWorkspaceConnection(connIdRef.current, "btw closed").catch(() => undefined);
      }
    };
  }, [btw, syncFromSnapshot]);

  useEffect(() => {
    const el = scrollerRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages, tools.length]);

  const sendFollowUp = async () => {
    const text = followUp.trim();
    if (!text || !connId || status === "starting") return;
    setFollowUp("");
    setStatus("running");
    try {
      await sendPrompt(
        { type: "prompt", message: text, ...(status === "running" ? { streamingBehavior: "steer" as const } : {}) },
        connId,
        status === "running",
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setStatus("error");
    }
  };

  const stopBtw = () => {
    if (!connId) return;
    void request({ type: "abort" }, 10_000, connId).catch(() => undefined);
  };

  const promote = async (mode: "same_cwd" | "worktree") => {
    if (!btwSessionPath || promoting || status === "running") return;
    setPromoting(true);
    try {
      const result = await promoteBtwSession({
        btwSessionPath,
        targetCwd: btw.cwd,
        mode,
        title: btw.question.slice(0, 36),
      });
      onClose();
      await tabs.openSession({ path: result.sessionPath, cwd: result.cwd });
    } catch (err) {
      report(err);
    } finally {
      setPromoting(false);
    }
  };

  return (
    <div className="mx-auto w-full max-w-4xl px-1.5 pb-1.5">
      <div
        className="flex flex-col overflow-hidden rounded-lg border border-line bg-fill-weak font-sans text-ui backdrop-blur-sm"
        role="region"
        aria-label="旁路提问 /btw"
      >
        <div className="flex min-h-9 items-center justify-between gap-2 border-b border-stroke px-3 py-1.5">
          <div className="flex min-w-0 items-center gap-2">
            {status === "running" || status === "starting" ? (
              <Loader aria-hidden className="size-3.5 shrink-0 animate-spin text-accent" strokeWidth={1.75} />
            ) : status === "error" ? (
              <X aria-hidden className="size-3.5 shrink-0 text-negative" strokeWidth={2} />
            ) : (
              <Check aria-hidden className="size-3.5 shrink-0 text-positive" strokeWidth={2} />
            )}
            <span className="shrink-0 text-xs text-ink-3">旁路提问</span>
            <span className="min-w-0 truncate text-ui font-medium text-ink-1">{btw.question}</span>
            <span className="hidden shrink-0 text-2xs text-ink-3 sm:inline">· 只读分叉</span>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            {status === "idle" && btwSessionPath ? (
              <>
                <button
                  type="button"
                  disabled={promoting}
                  onClick={() => void promote("same_cwd")}
                  className="h-6 rounded-md px-2 text-2xs text-ink-2 transition-colors hover:bg-fill-strong hover:text-ink-1 disabled:opacity-40"
                >
                  转为正式会话
                </button>
                <button
                  type="button"
                  disabled={promoting}
                  onClick={() => void promote("worktree")}
                  className="inline-flex h-6 items-center gap-1 rounded-md px-2 text-2xs text-accent-ink transition-colors hover:bg-fill-strong disabled:opacity-40"
                  title="在独立 Git Worktree 中转为正式会话继续开发"
                >
                  <GitBranch aria-hidden className="size-3" strokeWidth={1.75} />
                  工作树继续
                </button>
              </>
            ) : null}
            {status === "running" ? (
              <button
                type="button"
                onClick={stopBtw}
                className="inline-flex h-6 items-center gap-1 rounded-md px-2 text-2xs text-negative transition-colors hover:bg-negative/10"
              >
                <Square aria-hidden className="size-2.5" />
                停止
              </button>
            ) : null}
            <button
              type="button"
              onClick={onClose}
              aria-label="关闭旁路提问"
              className="grid size-6 shrink-0 place-items-center rounded-md text-ink-3 transition-colors hover:bg-fill-strong hover:text-ink-1"
            >
              <X aria-hidden className="size-3.5" strokeWidth={1.75} />
            </button>
          </div>
        </div>

        <div ref={scrollerRef} className="max-h-72 space-y-2 overflow-y-auto px-3 py-2.5 text-xs leading-5">
          {tools.length > 0 ? (
            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-2xs text-ink-3">
              {tools.slice(-6).map(({ id: toolId, tool }) => (
                <span key={toolId} className="font-mono">
                  {!tool.running ? (tool.isError ? "✗" : "✓") : "⋯"} {tool.name}
                </span>
              ))}
            </div>
          ) : null}
          {messages.map((msg, idx) => (
            <div
              key={idx}
              className={msg.role === "user" ? "rounded-md bg-fill px-2.5 py-1.5 text-ink-1" : "text-ink-1"}
            >
              {msg.role === "user" ? (
                <span className="whitespace-pre-wrap">{msg.text}</span>
              ) : (
                <Markdown content={msg.text} />
              )}
            </div>
          ))}
          {status === "starting" ? <div className="text-2xs text-ink-3">正在创建只读分叉上下文…</div> : null}
          {status === "running" && !messages.some((m) => m.role === "assistant") ? (
            <div className="text-2xs text-ink-3">正在检查代码并回答…</div>
          ) : null}
          {error ? <div className="rounded-md bg-negative/10 px-2.5 py-1.5 text-negative">{error}</div> : null}
        </div>

        <div className="flex items-center gap-2 border-t border-stroke px-3 py-1.5">
          <input
            type="text"
            value={followUp}
            onChange={(event) => setFollowUp(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey) {
                event.preventDefault();
                void sendFollowUp();
              }
            }}
            placeholder="在旁路分叉里继续追问（不污染主对话）…"
            disabled={status === "starting"}
            className="min-w-0 flex-1 bg-transparent py-1 text-xs text-ink-1 placeholder:text-ink-3 focus:outline-none"
          />
          <button
            type="button"
            disabled={!followUp.trim() || status === "starting"}
            onClick={() => void sendFollowUp()}
            aria-label="发送追问"
            className="composer-send primary-action grid size-6.5 shrink-0 place-items-center rounded-md disabled:cursor-default disabled:opacity-40"
          >
            <ArrowUp aria-hidden className="size-3.5" strokeWidth={2.25} />
          </button>
        </div>
      </div>
    </div>
  );
}
