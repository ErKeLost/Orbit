import { useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { openUrl } from "@tauri-apps/plugin-opener";
import { report } from "../../../lib/rpc";
import { toast } from "../../../shared/ui/toast";
import {
  formatRelativeTime,
  githubPrAction,
  githubPrChecks,
  githubPrDiff,
  githubWorkItemDetails,
  githubWorkItemThread,
  gitlabMrDiff,
  gitlabWorkItemDetails,
  gitlabWorkItemThread,
  type GithubPrAction,
  type InboxProvider,
  type WorkItem,
} from "../../../lib/inbox";
import { UnifiedDiffView } from "../../source-control/ui/UnifiedDiffView";
import {
  ChevronDown,
  ChevronRight,
  ExternalLink,
  GitMerge,
  Loader,
  MessageMultiple,
  MessageSquare,
  MessageSquarePlus,
  Sparkles,
} from "../../../shared/ui/icons";
import {
  PR_ACTIONS,
  buildInboxDiffFiles,
  inboxItemRef,
  isPrActionVisible,
  reviewDecisionLabel,
  type InboxRowItem,
} from "../model/inboxView";
import { Avatar, InboxLabelChip, inboxStatusMark, kindLabel, SourceMark } from "./InboxList";
import { gitlabAttentionLabel } from "../model/inboxAttention";
import { InboxDescriptionSummary, InboxPrChangesGlance } from "./InboxPrOverview";
import { useInboxLinks } from "../model/inboxLinks";
import { useDevelopmentOrigin } from "../../dingtalk/useDevelopmentOrigin";
import { openDingtalkRecord } from "../../dingtalk/model/development";
import { recordInboxSelfActivity } from "../model/inboxSelfActivity";
import { InboxComments } from "./InboxComments";
import { InboxPrChecks, PrChecksTab } from "./InboxChecks";
import type { CheckRepair } from "./CheckRepairForm";
import { checksPollInterval, summarizePrChecks, type PrChecksView } from "../model/inboxChecks";

/**
 * Item detail: header, then 概览 / 变更 / 检查, laid out like monocode's
 * `InboxDetail`. The overview carries the description excerpt, the changed-file
 * glance and the discussion timeline; the code tab owns the full patch.
 */

type DetailTab = "summary" | "code" | "checks";

const OUTLINE = "inline-flex h-7 items-center gap-1.5 rounded-md border border-stroke px-3 text-xs";
const GHOST = "inline-flex h-7 items-center gap-1.5 rounded-md px-3 text-xs";

export function DetailPane({
  provider,
  cwd,
  item,
  onAsk,
  onReview,
  onStart,
  onOpenSession,
  repair,
  onBack,
}: {
  provider: InboxProvider;
  cwd: string;
  item: InboxRowItem;
  onAsk?: () => void;
  /** Open the review conversation, which runs the review protocol itself. */
  onReview?: () => void;
  /** Hand the item to an agent in a new session (monocase's "Send to agent"). */
  onStart?: (description: string) => void;
  onOpenSession?: (sessionFile: string, sessionCwd?: string) => void;
  /** CI repair entry points for a GitHub PR (monocode's `CheckRepair`). */
  repair?: CheckRepair;
  onBack: () => void;
}) {
  const queryClient = useQueryClient();
  const [tab, setTab] = useState<DetailTab>("summary");
  const [diffMode, setDiffMode] = useState<"hunks" | "full">("hunks");
  const fullFile = diffMode === "full";
  const [focusPath, setFocusPath] = useState<string | undefined>();
  const [acting, setActing] = useState<string | null>(null);

  const detailsQ = useQuery({
    queryKey: ["inbox", "details", provider, item.repo, item.kind, item.number],
    queryFn: () =>
      provider === "github"
        ? githubWorkItemDetails(cwd, item.repo, item.kind, item.number)
        : gitlabWorkItemDetails(item.repo, item.kind, item.number),
  });
  const threadQ = useQuery({
    queryKey: ["inbox", "thread", provider, item.repo, item.kind, item.number],
    queryFn: () =>
      provider === "github"
        ? githubWorkItemThread(cwd, item.repo, item.kind, item.number)
        : gitlabWorkItemThread(item.repo, item.kind, item.number),
  });
  const isPr = item.kind === "pr";
  const diffQ = useQuery({
    queryKey: ["inbox", "diff", provider, item.repo, item.number, fullFile],
    queryFn: () =>
      provider === "github"
        ? githubPrDiff(cwd, item.repo, item.number, fullFile)
        : gitlabMrDiff(item.repo, item.number),
    enabled: isPr,
  });
  const checksQ = useQuery({
    queryKey: ["inbox", "checks", provider, item.repo, item.number],
    queryFn: () => githubPrChecks(cwd, item.repo, item.number),
    enabled: provider === "github" && isPr,
    // A fix can be pushed while the previous commit has only terminal checks.
    refetchInterval: (query) => tab === "checks" ? 30_000 : checksPollInterval(query.state.data?.checks),
  });
  const checksView = useMemo<PrChecksView>(
    () => ({
      checks: checksQ.data ?? null,
      loading: checksQ.isPending && !checksQ.data,
      refreshing: checksQ.isFetching && Boolean(checksQ.data),
      stale: checksQ.isError && Boolean(checksQ.data),
      error: checksQ.error ? String(checksQ.error) : null,
      refresh: () => void queryClient.invalidateQueries({ queryKey: ["inbox", "checks", provider, item.repo, item.number] }),
    }),
    [checksQ.data, checksQ.isPending, checksQ.isFetching, checksQ.isError, checksQ.error, queryClient, provider, item.repo, item.number],
  );

  const refreshThread = () => {
    void queryClient.invalidateQueries({ queryKey: ["inbox", "thread", provider, item.repo, item.kind, item.number] });
    void queryClient.invalidateQueries({ queryKey: ["inbox", "list"] });
  };

  const runAction = async (action: GithubPrAction) => {
    if (acting) return;
    setActing(action);
    try {
      await githubPrAction(cwd, item.repo, item.number, action);
      // Our own merge/close must not come back as "new activity" on linked conversations.
      recordInboxSelfActivity({ provider, repo: item.repo, kind: item.kind, number: item.number });
      await queryClient.invalidateQueries({ queryKey: ["inbox"] });
      toast.success("操作完成", { description: `${item.repo}#${item.number} ${action}` });
    } catch (error) {
      report(error);
      toast.warning("操作失败", { description: String(error) });
    } finally {
      setActing(null);
    }
  };

  const details = detailsQ.data;
  const thread = threadQ.data;
  const diff = diffQ.data;
  const baseRef = details?.baseRefName || thread?.baseRefName || "";
  const headRef = details?.headRefName || thread?.headRefName || "";
  const decision = thread?.reviewDecision || details?.reviewDecision || "";
  const tabs = useMemo(
    () =>
      [
        { id: "summary" as const, label: "概览", show: true },
        { id: "code" as const, label: "变更", show: isPr },
        { id: "checks" as const, label: "检查", show: provider === "github" && isPr },
      ].filter((entry) => entry.show),
    [isPr, provider],
  );
  const statusMark = inboxStatusMark(item);
  const origin = useDevelopmentOrigin(provider === "gitlab" && isPr ? item.url : null);
  const relatedLinks = useInboxLinks(item.key).filter(link => link.purpose !== "development" ||
    (link.url === item.url && link.sessionFile === origin?.devTask?.sessionPath));
  const attention = provider === "gitlab" ? gitlabAttentionLabel(item.attentionReason ?? "") : "";
  const openInProvider =
    provider === "gitlab"
      ? isPr
        ? "在 GitLab 查看"
        : "在 GitLab 打开"
      : isPr
        ? "在 GitHub 查看"
        : "在 GitHub 打开";

  const diffFiles = useMemo(() => (diff ? buildInboxDiffFiles(diff, fullFile) : []), [diff, fullFile]);
  // The checks tab carries its own verdict, so a red pipeline is visible without
  // opening it (monocode's `PrChecksTab`).
  const checksOverall = summarizePrChecks({
    loading: checksView.loading && checksView.checks === null,
    error: checksView.error,
    checks: checksView.checks?.checks ?? null,
  });

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="shrink-0 border-b border-stroke">
        <div className="mx-auto flex w-full max-w-5xl flex-col gap-2.5 px-8 pb-3 pt-5">
        <div className="flex items-start gap-2">
          <button
            type="button"
            onClick={onBack}
            className="mt-1 hidden shrink-0 rounded-md px-1 py-0.5 text-ink-3 hover:bg-fill-strong hover:text-ink-1 max-[900px]:inline-flex"
            aria-label="返回列表"
          >
            <ChevronDown className="size-4 rotate-90" strokeWidth={1.75} />
          </button>
          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 items-center gap-2 text-xs text-ink-3">
              <SourceMark source={provider} />
              <span className="shrink-0">{kindLabel(provider, item.kind)}</span>
              <span className="shrink-0 tabular-nums">{inboxItemRef(item)}</span>
              <span className={`flex shrink-0 items-center gap-1 ${statusMark.className}`}>
                <statusMark.Icon className="size-3.5" strokeWidth={1.75} />
                {statusMark.label}
              </span>
              {attention ? <span className="shrink-0 text-accent">{attention}</span> : null}
            </div>
            <h2 title={item.title} className="mt-1 line-clamp-2 text-lg font-medium leading-snug">{item.title}</h2>
            <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-ink-3">
              <span className="inline-flex items-center gap-1.5">
                <span className="text-ink-2">{kindLabel(provider, item.kind)}</span>
                <span className="font-mono">{item.repo}#{item.number}</span>
              </span>
              {details?.author ? (
                <span className="inline-flex items-center gap-1.5">
                  <Avatar login={details.author} url={details.authorAvatarUrl} size={14} />
                  {details.author}
                </span>
              ) : null}
              <span>更新于 {formatRelativeTime(item.updatedAt)}</span>
              {item.labels.map((label) => (
                <InboxLabelChip key={label.name} label={label} />
              ))}
            </div>
            {origin ? <button type="button" onClick={() => openDingtalkRecord(origin.id)} className="mt-2 rounded text-xs text-ink-2 hover:text-ink-1 hover:underline">查看钉钉原消息</button> : null}
            {relatedLinks.length > 0 ? (
              <div className="mt-2 flex min-w-0 flex-wrap items-center gap-1.5">
                <span className="inline-flex shrink-0 items-center gap-1 text-2xs text-ink-3">
                  <MessageMultiple className="size-3.5" strokeWidth={1.75} />
                  相关会话 {relatedLinks.length}
                </span>
                {relatedLinks.map((link) => (
                  <button
                    key={`${link.purpose}:${link.sessionFile}`}
                    type="button"
                    title={`打开会话：${link.sessionFile}`}
                    disabled={!onOpenSession}
                    onClick={() => onOpenSession?.(link.sessionFile, link.cwd)}
                    className="inline-flex min-w-0 max-w-64 items-center gap-1 rounded-md bg-fill-strong px-2 py-1 text-2xs text-ink-2 hover:bg-fill hover:text-ink-1 disabled:cursor-default"
                  >
                    <span className="min-w-0 truncate">{purposeLabel(link.purpose)} · {link.title || link.sessionFile.split(/[\\/]/).at(-1)}</span>
                    <ChevronRight className="size-3 shrink-0 opacity-60" strokeWidth={2} />
                  </button>
                ))}
              </div>
            ) : null}
            {isPr && (baseRef || headRef) ? (
              <p className="mt-1.5 flex flex-wrap items-center gap-1.5 text-xs text-ink-2">
                <GitMerge className="size-3.5 shrink-0" strokeWidth={1.75} />
                <span className="rounded bg-fill-strong px-1.5 py-px font-mono text-2xs">{baseRef}</span>
                <span className="text-ink-3">←</span>
                <span className="rounded bg-fill-strong px-1.5 py-px font-mono text-2xs">{headRef}</span>
                {decision ? (
                  <span className="rounded bg-fill-strong px-1.5 py-px text-2xs font-medium">{reviewDecisionLabel(decision)}</span>
                ) : null}
              </p>
            ) : null}
            <div className="mt-3 flex flex-wrap items-center gap-1.5">
              {onStart ? (
                <button type="button" onClick={() => onStart(details?.body ?? "")} data-inbox-start className="inline-flex h-7 items-center gap-1.5 rounded-md bg-ink-1 px-3 text-xs font-medium text-background-base hover:bg-ink-1/80">
                  <MessageSquarePlus className="size-3" strokeWidth={1.75} />
                  交给 agent
                </button>
              ) : null}
              {onAsk ? (
                <button type="button" onClick={onAsk} data-inbox-ask className={OUTLINE}>
                  <MessageSquare className="size-3" strokeWidth={1.75} />
                  Ask
                </button>
              ) : null}
              {onReview ? (
                <button type="button" onClick={onReview} data-inbox-review className={OUTLINE}>
                  <Sparkles className="size-3" strokeWidth={1.75} />
                  Review
                </button>
              ) : null}
              {item.url ? (
                <button type="button" onClick={() => void openUrl(item.url).catch(report)} className={OUTLINE}>
                  <ExternalLink className="size-3" strokeWidth={1.75} />
                  {openInProvider}
                </button>
              ) : null}
              {provider === "github" && isPr
                ? PR_ACTIONS.map((action) => {
                    if (!isPrActionVisible(action.id, item)) return null;
                    return (
                      <button
                        key={action.id}
                        type="button"
                        disabled={acting !== null}
                        onClick={() => void runAction(action.id)}
                        className={`${GHOST} border border-transparent hover:border-stroke disabled:opacity-40 ${action.danger ? "text-negative hover:bg-negative/10" : "text-ink-2 hover:bg-fill hover:text-ink-1"}`}
                      >
                        {acting === action.id ? <Loader className="size-3 animate-spin" /> : null}
                        {action.label}
                      </button>
                    );
                  })
                : null}
            </div>
          </div>
        </div>
        <div role="tablist" aria-label="详情分区" className="mt-3 flex items-center gap-1">
          {tabs.map((entry) =>
            entry.id === "checks" ? (
              <PrChecksTab key={entry.id} overall={checksOverall} selected={tab === entry.id} onSelect={() => setTab(entry.id)} />
            ) : (
              <button
                key={entry.id}
                type="button"
                role="tab"
                aria-selected={tab === entry.id}
                onClick={() => setTab(entry.id)}
                className={`h-7 rounded-md px-3 text-xs ${tab === entry.id ? "bg-selection text-ink-1" : "text-ink-3 hover:text-ink-1"}`}
              >
                {entry.label}
              </button>
            ),
          )}
          {tab === "code" && diff ? (
            <span className="ml-1 flex items-center gap-1.5 text-2xs tabular-nums text-ink-3">
              <span className="text-positive">+{diff.additions}</span>
              <span className="text-negative">−{diff.deletions}</span>
            </span>
          ) : null}
          {tab === "code" ? (
            <div role="group" aria-label="差异范围" className="ml-auto flex items-center rounded-md border border-stroke bg-fill/60 p-0.5">
              {([["hunks", "仅变更段"], ["full", "整个文件"]] as const).map(([value, label]) => (
                <button
                  key={value}
                  type="button"
                  aria-pressed={diffMode === value}
                  onClick={() => setDiffMode(value)}
                  className={`rounded px-2.5 py-1 text-2xs leading-none ${
                    diffMode === value ? "bg-selection text-ink-1" : "text-ink-3 hover:text-ink-1"
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          ) : null}
        </div>
        </div>
      </div>
      <div data-inbox-detail-scroll className="min-h-0 flex-1 overflow-y-auto overscroll-none">
        {tab === "summary" ? (
          <div className="mx-auto flex w-full max-w-5xl flex-col gap-5 px-8 py-5">
            {detailsQ.error ? (
              <p className="text-xs text-negative">{String(detailsQ.error)}</p>
            ) : details ? (
              <InboxDescriptionSummary body={details.body} />
            ) : (
              <div className="flex items-center gap-2 text-xs text-ink-3">
                <Loader className="size-3.5 animate-spin" />
                读取描述…
              </div>
            )}
            {isPr ? (
              <InboxPrChangesGlance
                diff={diff}
                loading={diffQ.isFetching}
                error={diffQ.error ? String(diffQ.error) : null}
                onOpenFile={(path) => {
                  setFocusPath(path);
                  setTab("code");
                }}
              />
            ) : null}
            <InboxComments
              provider={provider}
              cwd={cwd}
              item={item as WorkItem}
              thread={thread}
              threadError={threadQ.error ? String(threadQ.error) : null}
              onRefresh={refreshThread}
            />
          </div>
        ) : null}
        {tab === "code" && isPr ? (
          <div className="mx-auto flex w-full max-w-5xl flex-col gap-3 px-8 py-5">
            <div className="flex flex-wrap items-center gap-2 text-xs text-ink-2">
              <span className="font-medium text-positive">+{diff?.additions ?? 0}</span>
              <span className="font-medium text-negative">−{diff?.deletions ?? 0}</span>
              <span className="text-ink-3">· {diff?.files.length ?? 0} 个文件</span>
              {diff?.truncated ? <span className="text-warning">变更过大，部分补丁不可用</span> : null}
              <span className="min-w-0 flex-1" />
            </div>
            {diffQ.error ? (
              <p className="text-xs text-negative">{String(diffQ.error)}</p>
            ) : !diff ? (
              <div className="flex items-center gap-2 text-xs text-ink-3">
                <Loader className="size-3.5 animate-spin" />
                读取变更…
              </div>
            ) : diffFiles.length === 0 ? (
              <p className="text-xs text-ink-3">没有可展示的文件变更。</p>
            ) : (
              <UnifiedDiffView
                files={diffFiles}
                truncated={diff.truncated}
                focusPath={focusPath}
                totals={{ additions: diff.additions, deletions: diff.deletions }}
                fill={false}
                fileLayout="cards"
                initialExpansion="first"
              />
            )}
          </div>
        ) : null}
        {tab === "checks" && provider === "github" && isPr ? (
          <InboxPrChecks view={checksView} onRefresh={checksView.refresh} cwd={cwd} repo={item.repo} url={item.url} repair={repair} />
        ) : null}
      </div>
    </div>
  );
}

function purposeLabel(purpose: string): string {
  if (purpose === "ask") return "Ask";
  if (purpose === "review") return "Review";
  if (purpose === "development") return "开发会话";
  if (purpose === "agent") return "Agent";
  return "CI 修复";
}
