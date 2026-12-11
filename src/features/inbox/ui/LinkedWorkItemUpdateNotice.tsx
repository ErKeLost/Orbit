import { useEffect } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { sessionPathKey } from "../../../lib/projects";
import { useWorkspace } from "../../../lib/store";
import { updateComposerDraft } from "../../chat/composerDrafts";
import { sessionComposerKey } from "../../chat/composerModel";
import { report } from "../../../lib/rpc";
import { formatRelativeTime } from "../../../lib/inbox";
import { GlassBackdrop } from "../../../shared/ui/GlassBackdrop";
import { ErrorBoundary } from "../../../shared/ui/ErrorBoundary";
import { toast } from "../../../shared/ui/toast";
import { Check, CircleDot, GitBranch, GitMerge, GitPullRequest, GitPullRequestClosed, MessageSquare, X } from "../../../shared/ui/icons";
import { requestOpenInboxItem } from "../model/inboxNavigation";
import { acknowledgeLinkedSessionUpdate, revealLinkedSessionUpdate, useLinkedSessionActivity } from "../model/linkedSessionActivity";
import { linkedWorkItemUpdateSummary, linkedWorkItemTerminalState, linkedWorkItemActivityPrompt, type LinkedWorkItemActivityEntry, type LinkedWorkItemUpdateCard } from "../model/linkedWorkItemActivity";
import { isHttpUrl } from "../model/inboxChecks";

/**
 * "The item this conversation is about moved", docked over the session pane,
 * ported from monocode's `ui/LinkedWorkItemUpdateNotice.tsx`.
 *
 * Mounted inside the pane's `SessionScope`, so the composer it feeds is this
 * conversation's: "Address with agent" writes the summary into that draft.
 * Opening the discussion hands the item to the Inbox.
 */

function entryKindLabel(entry: LinkedWorkItemActivityEntry): string {
  switch (entry.kind) {
    case "commit":
      return `Commit ${entry.id.slice(0, 7)}`;
    case "review":
      return "Review";
    case "review_comment":
      return "Review comment";
    default:
      return "Comment";
  }
}

function ActivityIcon({ entry }: { entry: LinkedWorkItemActivityEntry }) {
  if (entry.kind === "commit") return <GitBranch className="size-3.5 shrink-0" strokeWidth={1.75} />;
  if (entry.kind === "review") return <Check className="size-3.5 shrink-0" strokeWidth={1.75} />;
  return <MessageSquare className="size-3.5 shrink-0" strokeWidth={1.75} />;
}

/** The pane's copy of the notice: reveals the card for its own session, nothing to render otherwise. */
function LinkedWorkItemNotice({ sessionId, visible = true }: { sessionId: string; visible?: boolean }) {
  const { updates, cards } = useLinkedSessionActivity();
  const key = sessionPathKey(sessionId);
  const updatedAt = updates.get(key)?.updatedAt;
  const since = updates.get(key)?.since;
  const card = cards.get(key);
  useEffect(() => {
    if (visible && updatedAt !== undefined) revealLinkedSessionUpdate(key);
  }, [key, visible, updatedAt, since]);
  if (!card || card.updatedAt !== updatedAt || card.since !== since) return null;
  return <LinkedWorkItemUpdateNotice key={key} sessionId={sessionId} card={card} visible={visible} />;
}

/** Mounted inside a pane's `SessionScope`: reads the session the pane shows. */
export function ScopedLinkedWorkItemNotice({ visible = true }: { visible?: boolean }) {
  const sessionFile = useWorkspace((state) => state.state?.sessionFile);
  if (!sessionFile) return null;
  return (
    <ErrorBoundary label="关联条目动态" resetKey={sessionFile}>
      <LinkedWorkItemNotice sessionId={sessionFile} visible={visible} />
    </ErrorBoundary>
  );
}

function LinkedWorkItemUpdateNotice({
  sessionId,
  card,
  visible = true,
}: {
  sessionId: string;
  card?: LinkedWorkItemUpdateCard;
  visible?: boolean;
}) {
  if (!visible || !card || card.status === "loading") return null;

  const KindIcon = card.kind === "pr" ? GitPullRequest : CircleDot;
  const kindLabel = card.kind === "pr" ? "Pull request" : "Issue";
  const providerLabel = card.provider === "gitlab" ? "GitLab activity" : "GitHub activity";
  const latest = card.entries[0];
  const discussion = latest?.kind === "comment" || latest?.kind === "review" || latest?.kind === "review_comment";
  const openLabel = latest?.kind === "commit" ? "Open commit" : `Open ${card.kind === "pr" ? "PR" : "issue"}`;
  const agentLabel = discussion ? "Address with agent" : latest?.kind === "commit" ? "Review with agent" : "Continue with agent";
  const terminalState = linkedWorkItemTerminalState(card);
  const terminalLabel =
    terminalState === "pr_merged" ? "Pull request merged" : terminalState === "pr_closed" ? "Pull request closed" : terminalState === "issue_closed" ? "Issue closed" : "";
  const TerminalIcon = terminalState === "pr_merged" ? GitMerge : terminalState === "pr_closed" ? GitPullRequestClosed : Check;

  const openActivity = () => {
    acknowledgeLinkedSessionUpdate(sessionId);
    if (discussion) {
      requestOpenInboxItem({ provider: card.provider, repo: card.repo, kind: card.kind, number: card.number, url: card.url });
      return;
    }
    const url = latest?.url || card.url;
    if (isHttpUrl(url)) void openUrl(url).catch(report);
  };
  const dismiss = () => acknowledgeLinkedSessionUpdate(sessionId);
  const addToChat = (text: string) => {
    acknowledgeLinkedSessionUpdate(sessionId);
    const key = sessionComposerKey(sessionId);
    if (!key) return;
    updateComposerDraft(key, (draft) => ({ ...draft, text: draft.text.trim() ? `${draft.text}\n\n${text}` : text }));
    toast.info("已加入输入框", { description: "可以直接发送，或先改一下再发" });
  };

  return (
    <section
      aria-label={`New activity on ${kindLabel} ${card.number}`}
      aria-live="polite"
      data-linked-activity-notice
      className="pointer-events-auto absolute top-3 right-3 z-30 isolate w-[min(320px,calc(100%_-_24px))] overflow-hidden rounded-xl border border-stroke text-ink-1 shadow-xl"
    >
      <GlassBackdrop className="popover-backdrop" />
      <div className="linked-activity-notice relative z-[1]">
        <div className="relative z-[1] flex items-center justify-between gap-0.5 border-b border-stroke px-3 py-2">
          <div className="flex items-center gap-1.5">
            <span className="size-2 shrink-0 rounded-full bg-accent" />
            <KindIcon className="size-3.5 text-ink-3" strokeWidth={1.75} />
            <span className="min-w-0 flex-1 truncate text-xs font-semibold">{providerLabel}</span>
          </div>
          <button
            type="button"
            title="Dismiss"
            aria-label={`Dismiss updates for ${kindLabel} ${card.number}`}
            onClick={dismiss}
            className="grid size-6 shrink-0 place-items-center rounded-md text-ink-3 hover:bg-fill-strong hover:text-ink-1"
          >
            <X className="size-3" strokeWidth={2} />
          </button>
        </div>

        <div className="relative z-[1] px-3 py-2.5">
          <button
            type="button"
            onClick={() => {
              acknowledgeLinkedSessionUpdate(sessionId);
              if (isHttpUrl(card.url)) void openUrl(card.url).catch(report);
            }}
            className="block w-full text-left"
          >
            <span className="block text-2xs text-ink-3">
              {kindLabel} #{card.number} · {card.repo}
            </span>
            <span className="mt-0.5 block truncate text-xs font-medium hover:underline">{card.title}</span>
          </button>
          <div className="mt-1.5 flex items-center gap-1.5 text-2xs text-ink-3">
            <span>{linkedWorkItemUpdateSummary(card)}{card.truncated ? " · 部分活动未加载" : ""}</span>
          </div>
        </div>

        {card.entries.length > 0 ? (
          <div className="relative z-[1] max-h-52 divide-y divide-stroke overflow-y-auto border-t border-stroke">
            {card.entries.slice(0, 3).map((entry) => (
              <button
                key={`${entry.kind}:${entry.id}`}
                type="button"
                disabled={!isHttpUrl(entry.url)}
                onClick={() => {
                  if (!isHttpUrl(entry.url)) return;
                  acknowledgeLinkedSessionUpdate(sessionId);
                  void openUrl(entry.url).catch(report);
                }}
                className="flex w-full items-start gap-2 px-3 py-2 text-left hover:bg-fill disabled:cursor-default disabled:hover:bg-transparent"
              >
                <span className="mt-0.5 text-ink-3">
                  <ActivityIcon entry={entry} />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="flex min-w-0 items-center gap-1.5 text-2xs">
                    <span className="font-medium text-ink-2">{entryKindLabel(entry)}</span>
                    {entry.author ? <span className="min-w-0 truncate text-ink-3">@{entry.author}</span> : null}
                    <span className="ml-auto shrink-0 text-ink-3/70">{formatRelativeTime(entry.createdAt)}</span>
                  </span>
                  <span className="mt-0.5 line-clamp-2 block text-xs leading-relaxed text-ink-2">{entry.text || "No message"}</span>
                </span>
              </button>
            ))}
          </div>
        ) : null}

        {terminalState ? (
          <div className="relative z-[1] border-t border-stroke px-3 py-2.5">
            <div className="flex items-center gap-2 text-2xs">
              <TerminalIcon
                className={terminalState === "pr_merged" ? "size-3.5 shrink-0 text-accent" : "size-3.5 shrink-0 text-positive"}
                strokeWidth={1.75}
              />
              <span className="font-medium text-ink-2">{terminalLabel}</span>
            </div>
          </div>
        ) : null}

        <div className="relative z-[1] flex min-w-0 items-center gap-1.5 border-t border-stroke px-3 py-2.5 text-2xs">
          <button
            type="button"
            title={agentLabel}
            className="min-w-0 flex-1 truncate whitespace-nowrap rounded-md bg-ink-1 px-2 py-1 font-medium text-background-base hover:bg-ink-1/85"
            onClick={() => addToChat(linkedWorkItemActivityPrompt(card))}
          >
            {agentLabel}
          </button>
          <button
            type="button"
            title={openLabel}
            className="min-w-0 flex-1 truncate whitespace-nowrap rounded-md bg-fill px-2 py-1 font-medium hover:bg-fill-strong"
            onClick={openActivity}
          >
            {openLabel}
          </button>
        </div>
      </div>
    </section>
  );
}
