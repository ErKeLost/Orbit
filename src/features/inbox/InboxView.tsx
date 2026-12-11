import { useEffect, useMemo, useState } from "react";
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { openUrl } from "@tauri-apps/plugin-opener";
import { normalizeProjectPath } from "../../lib/projects";
import { useWorkspace } from "../../lib/store";
import { report } from "../../lib/rpc";
import {
  githubRepo,
  githubWorkItem,
  gitlabRepo,
  gitlabWorkItem,
  listGitlabTodos,
  listGitlabWorkItems,
  listGithubWorkItems,
  useGithubStatus,
  useGitlabStatus,
  GITLAB_CHANGE_EVENT,
  type InboxProvider,
  type WorkItemKind,
} from "../../lib/inbox";
import { useLockOverscroll } from "../../shared/hooks/useLockOverscroll";
import { useInfiniteScroll } from "../../shared/hooks/useInfiniteScroll";
import { useNarrowLayout } from "../../shared/hooks/useMediaQuery";
import { useDragResize } from "../../shared/hooks/useDragResize";
import { ErrorBoundary } from "../../shared/ui/ErrorBoundary";
import { TrafficLightSpacer } from "../shell/chrome";
import {
  Inbox as InboxIcon,
  CheckCheck,
  ListFilter,
  Loader,
  RefreshCw,
  Search,
} from "../../shared/ui/icons";
import { firstInboxError, inboxItemRef, inboxRowKey, isAnyFetching, selectActiveRow, selectInboxRows, type InboxRowItem } from "./model/inboxView";
import { InboxCard, NotConnected, SourceMark } from "./ui/InboxList";
import { DetailPane } from "./ui/InboxDetail";
import { AskPane } from "./ui/AskPane";
import { InboxFiltersMenu } from "./ui/InboxFiltersMenu";
import { linkInboxSession } from "./model/inboxLinks";
import { INBOX_PAGE_SIZE, githubNextPage, githubPageLimit, gitlabNextPage } from "./model/inboxPaging";
import { inboxAgentPrompt, waitForSessionFile } from "./model/inboxSessions";
import type { CiRepairRequest } from "./model/ciRepair";
import { ciRepairSessions } from "./model/ciRepairSessions";
import { openRepairSession, startCiRepair, type RepairLink } from "./model/ciRepairStart";
import type { CheckRepair } from "./ui/CheckRepairForm";
import { useProjectSessions } from "../../hooks/use-project-sessions";
import { sessionTitle } from "../../lib/session-visual";
import { useWorkspaceTabs } from "../shell/use-workspace-tabs";
import { toast } from "../../shared/ui/toast";
import { useInboxOpenRequest, type InboxOpenRequest } from "./model/inboxNavigation";
import {
  inboxHasUnseenItems,
  isInboxEntryUnseen,
  markInboxItemSeen,
  markInboxItemsSeen,
  rememberInboxItems,
  seedInboxSeenIfNeeded,
} from "./model/inboxSeen";

export { InboxSettings } from "./ui/InboxSettings";

type Source = InboxProvider;

let rememberedListWidth = 280;

/** Text search over what the row actually shows: title, project path, labels. */
function matchesSearch(item: InboxRowItem, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  if (item.title.toLowerCase().includes(needle)) return true;
  if (item.repo.toLowerCase().includes(needle)) return true;
  if (`#${item.number}`.includes(needle)) return true;
  return item.labels.some((label) => label.name.toLowerCase().includes(needle));
}

export function InboxView() {
  const workspaceCwd = useWorkspace((state) => state.cwd);
  const homeDir = useWorkspace((state) => state.homeDir);
  const workspaceMode = useWorkspace((state) => state.workspaceMode);
  const project = workspaceMode === "project" && workspaceCwd && (!homeDir || normalizeProjectPath(workspaceCwd) !== normalizeProjectPath(homeDir)) ? workspaceCwd : "";
  const queryClient = useQueryClient();
  const shellTabs = useWorkspaceTabs();
  // One column on a phone: the list is the surface until an item is opened, then
  // the detail takes its place and the back arrow returns to the list.
  const narrow = useNarrowLayout();
  const [source, setSource] = useState<Source>("github");
  const [filter, setFilter] = useState("");
  const [kindFilter, setKindFilter] = useState<"all" | WorkItemKind>("all");
  const [assignedOnly, setAssignedOnly] = useState(true);
  const [unseenOnly, setUnseenOnly] = useState(false);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [filterAnchor, setFilterAnchor] = useState<{ x: number; y: number } | null>(null);
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [sessionPane, setSessionPane] = useState<"ask" | "review" | null>(null);
  const lockOverscroll = useLockOverscroll<HTMLDivElement>();
  const resize = useDragResize({
    min: 240,
    max: () => 420,
    initial: rememberedListWidth,
    defaultWidth: 280,
    direction: "right",
    onCommit: (width) => {
      rememberedListWidth = width;
    },
  });

  const githubStatusQ = useGithubStatus();
  const gitlabStatusQ = useGitlabStatus();
  const githubConnected = githubStatusQ.data?.connected === true;
  const gitlabConnected = gitlabStatusQ.data?.connected === true;
  const connected = source === "github" ? githubConnected : gitlabConnected;
  const connectionKnown = source === "github" ? githubStatusQ.isSuccess : gitlabStatusQ.isSuccess;

  useEffect(() => {
    const onChange = () => void queryClient.invalidateQueries({ queryKey: ["inbox"] });
    window.addEventListener(GITLAB_CHANGE_EVENT, onChange);
    return () => window.removeEventListener(GITLAB_CHANGE_EVENT, onChange);
  }, [queryClient]);

  // GitHub: repository for the current project, then open issues + PRs.
  const ghRepoQ = useQuery({
    queryKey: ["inbox", "gh-repo", project],
    queryFn: () => githubRepo(project),
    enabled: source === "github" && connected && !!project,
    retry: false,
    staleTime: 5 * 60_000,
  });
  const ghIssueQ = useInfiniteQuery({
    queryKey: ["inbox", "list", "github", "issue", project, assignedOnly],
    queryFn: ({ pageParam }) =>
      listGithubWorkItems(project, ghRepoQ.data!, {
        kind: "issue",
        assignedToMe: assignedOnly,
        state: "open",
        search: "",
        limit: githubPageLimit(pageParam),
      }),
    initialPageParam: 1,
    getNextPageParam: (last, pages) => githubNextPage(last.length, pages.length),
    enabled: source === "github" && connected && !!project && ghRepoQ.isSuccess,
    refetchInterval: 120_000,
  });
  const ghPrQ = useInfiniteQuery({
    queryKey: ["inbox", "list", "github", "pr", project, assignedOnly],
    queryFn: ({ pageParam }) =>
      listGithubWorkItems(project, ghRepoQ.data!, {
        kind: "pr",
        assignedToMe: assignedOnly,
        state: "open",
        search: "",
        limit: githubPageLimit(pageParam),
      }),
    initialPageParam: 1,
    getNextPageParam: (last, pages) => githubNextPage(last.length, pages.length),
    enabled: source === "github" && connected && !!project && ghRepoQ.isSuccess,
    refetchInterval: 120_000,
  });

  // GitLab: pending to-dos across every project + assigned MRs/issues for this one.
  const glTodoIssueQ = useInfiniteQuery({
    queryKey: ["inbox", "list", "gitlab", "todo-issue"],
    queryFn: ({ pageParam }) => listGitlabTodos({ kind: "issue", limit: INBOX_PAGE_SIZE, page: pageParam }),
    initialPageParam: 1,
    getNextPageParam: (last, pages) => gitlabNextPage(last.length, pages.length),
    enabled: source === "gitlab" && connected,
    refetchInterval: 120_000,
  });
  const glTodoPrQ = useInfiniteQuery({
    queryKey: ["inbox", "list", "gitlab", "todo-pr"],
    queryFn: ({ pageParam }) => listGitlabTodos({ kind: "pr", limit: INBOX_PAGE_SIZE, page: pageParam }),
    initialPageParam: 1,
    getNextPageParam: (last, pages) => gitlabNextPage(last.length, pages.length),
    enabled: source === "gitlab" && connected,
    refetchInterval: 120_000,
  });
  const glRepoQ = useQuery({
    queryKey: ["inbox", "gl-repo", project],
    queryFn: () => gitlabRepo(project),
    enabled: source === "gitlab" && connected && !!project,
    retry: false,
    staleTime: 5 * 60_000,
  });
  const glMrQ = useInfiniteQuery({
    queryKey: ["inbox", "list", "gitlab", "mr", project, assignedOnly],
    queryFn: ({ pageParam }) =>
      listGitlabWorkItems(project, {
        kind: "pr",
        assignedToMe: assignedOnly,
        state: "opened" as unknown as "open",
        limit: INBOX_PAGE_SIZE,
        page: pageParam,
      }),
    initialPageParam: 1,
    getNextPageParam: (last, pages) => gitlabNextPage(last.length, pages.length),
    enabled: source === "gitlab" && connected && !!project && glRepoQ.isSuccess,
    refetchInterval: 120_000,
  });
  const glIssueQ = useInfiniteQuery({
    queryKey: ["inbox", "list", "gitlab", "issue", project, assignedOnly],
    queryFn: ({ pageParam }) =>
      listGitlabWorkItems(project, {
        kind: "issue",
        assignedToMe: assignedOnly,
        state: "opened" as unknown as "open",
        limit: INBOX_PAGE_SIZE,
        page: pageParam,
      }),
    initialPageParam: 1,
    getNextPageParam: (last, pages) => gitlabNextPage(last.length, pages.length),
    enabled: source === "gitlab" && connected && !!project && glRepoQ.isSuccess,
    refetchInterval: 120_000,
  });

  const rows = useMemo(
    () =>
      selectInboxRows(source, project, kindFilter, {
        github: [ghIssueQ.data?.pages.flat(), ghPrQ.data?.pages.flat()],
        gitlab: [
          glTodoIssueQ.data?.pages.flat(),
          glTodoPrQ.data?.pages.flat(),
          glMrQ.data?.pages.flat(),
          glIssueQ.data?.pages.flat(),
        ],
      }),
    [
      source,
      project,
      kindFilter,
      ghIssueQ.data,
      ghPrQ.data,
      glTodoIssueQ.data,
      glTodoPrQ.data,
      glMrQ.data,
      glIssueQ.data,
    ],
  );

  // The first list a machine renders is "already seen"; after that only real
  // updates badge. Seeding is idempotent, so running it per list is safe.
  useEffect(() => {
    seedInboxSeenIfNeeded(rows);
    rememberInboxItems(rows);
  }, [rows]);

  const visibleRows = useMemo(
    () =>
      rows.filter(
        (item) => matchesSearch(item, filter) && (!unseenOnly || isInboxEntryUnseen({ key: item.key, updatedAt: item.updatedAt })),
      ),
    [rows, filter, unseenOnly],
  );

  const listError =
    source === "github"
      ? firstInboxError([ghRepoQ.error, ghIssueQ.error, ghPrQ.error])
      : firstInboxError([glTodoIssueQ.error, glTodoPrQ.error, glRepoQ.error, glMrQ.error, glIssueQ.error]);
  const fetching =
    source === "github"
      ? isAnyFetching([ghRepoQ.isFetching, ghIssueQ.isFetching, ghPrQ.isFetching])
      : isAnyFetching([
          glTodoIssueQ.isFetching,
          glTodoPrQ.isFetching,
          glRepoQ.isFetching,
          glMrQ.isFetching,
          glIssueQ.isFetching,
        ]);
  // "Load more" has to page every list feeding this source, otherwise one list
  // keeps its old tail and the merged ordering looks frozen.
  const sourceQueries = source === "github" ? [ghIssueQ, ghPrQ] : [glTodoIssueQ, glTodoPrQ, glMrQ, glIssueQ];
  const hasMore = sourceQueries.some((query) => query.hasNextPage);
  const loadingMore = sourceQueries.some((query) => query.isFetchingNextPage);
  const loadMore = () => {
    for (const query of sourceQueries) {
      if (query.hasNextPage && !query.isFetchingNextPage) void query.fetchNextPage();
    }
  };
  const loadMoreRef = useInfiniteScroll<HTMLButtonElement>({ hasMore, busy: loadingMore || fetching, onLoadMore: loadMore });

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ["inbox"] });
  };
  const projectDir = project || workspaceCwd;
  const liveSessions = useWorkspace((state) => state.liveSessions);
  const projectSessions = useProjectSessions(source === "github" && connected ? projectDir : "");
  const repairSessions = useMemo(
    () =>
      ciRepairSessions(projectDir, projectSessions.data ?? [], liveSessions).map((session) => ({ id: session.path, title: sessionTitle(session) })),
    [projectDir, projectSessions.data, liveSessions],
  );

  // "Send to agent": a background tab runs the item in its own pi connection, so
  // the conversation on screen keeps running (monocase starts a session too; our
  // shell already owns the "don't steal the route" part).
  const startItem = async (item: InboxRowItem, description: string) => {
    const projectDir = project || workspaceCwd;
    if (!projectDir) {
      toast.warning("先打开一个项目", { description: "后台会话需要一个工作目录" });
      return;
    }
    try {
      const connectionId = await shellTabs.openBackground(projectDir, { prompt: inboxAgentPrompt(item, description) });
      void waitForSessionFile(connectionId)
        .then((sessionFile) => {
          if (!sessionFile) return;
          linkInboxSession({
            itemKey: item.key,
            repo: item.repo,
            kind: item.kind,
            number: item.number,
            sessionFile,
            title: item.title,
            provider: item.provider,
            url: item.url,
            purpose: "agent",
          });
        })
        .catch(() => undefined);
      toast.success("已交给 agent", { description: `${inboxItemRef(item)} 在后台会话中开始` });
    } catch (error) {
      report(error);
      toast.warning("无法开始会话", { description: String(error) });
    }
  };

  // CI repair: the Checks tab builds the request (failed jobs + their step and
  // annotation evidence) and picks a chat; we only own where it lands and the
  // ledger that follows it. A new chat is a background pi session, so the
  // conversation on screen keeps running; a picked chat gets the prompt on its
  // own connection. monocode's `trackCiRepair` records the attempt before the
  // prompt goes out and settles it with the turn's outcome.
  const startRepair = async (item: InboxRowItem, request: CiRepairRequest, sessionId?: string) => {
    if (!projectDir) {
      toast.warning("先打开一个项目", { description: "修复会话需要一个工作目录" });
      throw new Error("修复会话需要一个工作目录");
    }
    const link: RepairLink = {
      itemKey: item.key,
      provider: item.provider,
      url: item.url,
      repo: item.repo,
      kind: item.kind,
      number: item.number,
      title: item.title,
    };
    try {
      await startCiRepair({ cwd: projectDir, request, sessionId, link });
      toast.success("已开始修复", { description: request.text });
    } catch (error) {
      report(error);
      toast.warning("无法开始修复会话", { description: String(error) });
      throw error;
    }
  };

  const openLinkedSession = (sessionFile: string, sessionCwd?: string) => {
    useWorkspace.getState().set({ panel: "chat" });
    void shellTabs.openSession({ path: sessionFile, cwd: sessionCwd || project || workspaceCwd }).catch(report);
  };

  const needProject = source === "github" && connected && !project;
  const filtersActive = assignedOnly !== true || unseenOnly || kindFilter !== "all";
  const unseenRows = visibleRows.filter((item) => isInboxEntryUnseen({ key: item.key, updatedAt: item.updatedAt }));
  const sourceHasUnseen = inboxHasUnseenItems(rows);

  const markAllRead = () => void markInboxItemsSeen(rows);
  const [openTarget, setOpenTarget] = useState<InboxOpenRequest | null>(null);
  const select = (item: InboxRowItem) => {
    setOpenTarget(null);
    markInboxItemSeen({ key: item.key, updatedAt: item.updatedAt });
    setActiveKey(item.key);
    setSessionPane(null);
  };

  // A linked item can be closed or outside the current list's filters.
  useInboxOpenRequest((request) => {
    setSource(request.provider);
    setActiveKey(null);
    setSessionPane(null);
    setOpenTarget(request);
  });
  const linkedItem = useQuery({
    queryKey: ["inbox", "linked-item", projectDir, openTarget],
    queryFn: async () => {
      if (!openTarget) throw new Error("没有选择条目");
      const { provider, repo, kind, number, url } = openTarget;
      const item = provider === "github"
        ? await githubWorkItem(projectDir, repo, kind, number, { force: true })
        : await gitlabWorkItem(repo, kind, number, { force: true });
      if (provider === "gitlab" && url) {
        const linked = new URL(url);
        const fetched = new URL(item.url);
        if (linked.origin !== fetched.origin || linked.pathname.replace(/\/$/, "") !== fetched.pathname.replace(/\/$/, "")) {
          throw new Error("关联链接与当前 GitLab 条目不匹配。");
        }
      }
      return { ...item, key: inboxRowKey(item) };
    },
    enabled: Boolean(openTarget),
    retry: false,
  });
  const selected = openTarget ? linkedItem.data ?? null : selectActiveRow(rows, activeKey);
  useEffect(() => {
    if (openTarget && linkedItem.data) markInboxItemSeen(linkedItem.data);
  }, [openTarget, linkedItem.data]);

  const emptyMessage = (() => {
    if (filter.trim()) return source === "gitlab" ? "没有匹配的 Issue 或合并请求" : "没有匹配的 Issue 或 Pull Request";
    if (unseenOnly) return "没有新内容";
    if (source === "gitlab") return project ? "没有匹配的 Issue 或合并请求" : "先打开一个项目，收件箱会读取待办";
    return project ? "没有匹配的 Issue 或 Pull Request" : "先打开一个项目，收件箱会读取这个项目的 Issue 与 Pull Request";
  })();

  return (
    <div role="region" aria-label="Inbox" className="flex min-h-0 min-w-0 flex-1 flex-col text-ink-1">
      <div className="flex h-10 shrink-0 select-none items-center gap-2 border-b border-stroke px-3" data-tauri-drag-region="deep" data-window-controls-pad>
        <TrafficLightSpacer />
        <InboxIcon className="size-4 shrink-0 text-ink-2" strokeWidth={1.75} />
        <span className="text-ui font-medium">收件箱</span>
      </div>
      <div className="flex min-h-0 flex-1">
        <div
          ref={narrow ? undefined : resize.setPaneRef}
          className={
            narrow
              ? `relative flex h-full min-h-0 min-w-0 flex-1 flex-col ${selected || openTarget ? "hidden" : ""}`
              : "relative flex h-full min-h-0 shrink-0 flex-col border-r border-stroke"
          }
        >
          <div className="flex h-9 shrink-0 items-center gap-2 border-b border-stroke px-2">
            <div role="tablist" aria-label="Inbox 来源" className="flex min-w-0 flex-1 items-center gap-1">
              {(["github", "gitlab"] as const).map((tab) => (
                <button
                  key={tab}
                  type="button"
                  role="tab"
                  aria-selected={source === tab}
                  onClick={() => {
                    setSource(tab);
                    setOpenTarget(null);
                    setActiveKey(null);
                    setSessionPane(null);
                  }}
                  className={`flex h-7 min-w-0 flex-1 items-center justify-center gap-1.5 rounded-md px-1.5 text-xs ${
                    source === tab ? "bg-selection text-ink-1" : "text-ink-2 hover:bg-fill hover:text-ink-1"
                  }`}
                >
                  <SourceMark source={tab} />
                  <span className="truncate leading-label">{tab === "github" ? "GitHub" : "GitLab"}</span>
                </button>
              ))}
            </div>
            <button
              type="button"
              onClick={() => useWorkspace.getState().set({ panel: "settings", settingsPage: "inbox" })}
              className="flex h-7 shrink-0 items-center whitespace-nowrap rounded-md px-2 text-xs text-ink-2 hover:bg-fill hover:text-ink-1"
            >
              添加连接
            </button>
          </div>
          {connected ? (
            <div className="flex h-9 shrink-0 items-center gap-1 border-b border-stroke px-2">
              <div className="relative flex h-7 min-w-0 flex-1 items-center">
                <Search className="pointer-events-none absolute left-2 size-3 shrink-0 opacity-50" />
                <input
                  value={filter}
                  onChange={(event) => setFilter(event.target.value)}
                  placeholder="筛选收件箱"
                  aria-label="筛选收件箱"
                  spellCheck={false}
                  autoComplete="off"
                  className="h-7 w-full rounded-md bg-transparent pl-7 pr-2 text-xs text-ink-1 outline-none placeholder:text-ink-3"
                />
              </div>
              <button
                type="button"
                title="筛选"
                aria-label="筛选"
                aria-expanded={filtersOpen}
                aria-haspopup="menu"
                onClick={(event) => {
                  if (filtersOpen) {
                    setFiltersOpen(false);
                    return;
                  }
                  const rect = event.currentTarget.getBoundingClientRect();
                  setFilterAnchor({ x: Math.max(8, Math.round(rect.right - 224)), y: Math.round(rect.bottom + 4) });
                  setFiltersOpen(true);
                }}
                className={`grid size-6 shrink-0 place-items-center rounded-md hover:bg-fill-strong hover:text-ink-1 ${
                  filtersOpen || filtersActive ? "bg-selection text-ink-1" : "text-ink-3"
                }`}
              >
                <ListFilter className="size-3" strokeWidth={1.75} />
              </button>
              <button
                type="button"
                title="全部标为已读"
                aria-label="全部标为已读"
                disabled={!sourceHasUnseen}
                onClick={markAllRead}
                className="grid size-6 shrink-0 place-items-center rounded-md text-ink-3 hover:bg-fill-strong hover:text-ink-1 disabled:cursor-default disabled:opacity-30 disabled:hover:bg-transparent disabled:hover:text-ink-3"
              >
                <CheckCheck className="size-3.5" strokeWidth={1.75} />
              </button>
              <button
                type="button"
                title="刷新"
                aria-label="刷新"
                disabled={fetching}
                onClick={refresh}
                className="grid size-6 shrink-0 place-items-center rounded-md text-ink-3 hover:bg-fill-strong hover:text-ink-1 disabled:opacity-40"
              >
                {fetching ? <Loader className="size-3.5 animate-spin" /> : <RefreshCw className="size-3" strokeWidth={1.75} />}
              </button>
            </div>
          ) : null}
          <div ref={lockOverscroll} className="min-h-0 flex-1 overflow-y-auto overscroll-none">
            {!connected && connectionKnown ? <NotConnected source={source} /> : null}
            {connected && needProject ? (
              <p className="px-3 py-3 text-xs leading-relaxed text-ink-3">
                先打开一个 GitHub 项目，收件箱会读取这个项目里指派给你和为你保留的 Issue / Pull Request。
              </p>
            ) : null}
            {connected && !needProject && listError ? (
              <p className="px-3 py-2 text-xs text-negative">{String(listError)}</p>
            ) : null}
            {connected && !needProject && !listError && visibleRows.length === 0 ? (
              <p className="px-3 py-2 text-xs text-ink-3">{fetching ? "读取中…" : emptyMessage}</p>
            ) : null}
            {visibleRows.length > 0 ? (
              <ul className="flex flex-col gap-0.5 p-1.5">
                {visibleRows.map((item) => (
                  <li key={item.key}>
                    <InboxCard
                      item={item}
                      active={item.key === activeKey}
                      unseen={unseenRows.includes(item)}
                      onSelect={() => select(item)}
                    />
                  </li>
                ))}
                {hasMore ? (
                  <li className="flex justify-center py-2">
                    <button
                      ref={loadMoreRef}
                      type="button"
                      disabled={loadingMore}
                      onClick={loadMore}
                      className="inline-flex h-7 items-center gap-1.5 rounded-md px-3 text-xs text-ink-3 hover:bg-fill hover:text-ink-1 disabled:opacity-40"
                    >
                      {loadingMore ? <Loader className="size-3.5 animate-spin" /> : null}
                      {loadingMore ? "加载中…" : "加载更多"}
                    </button>
                  </li>
                ) : null}
              </ul>
            ) : null}
          </div>
          {narrow ? null : (
            <div
              role="separator"
              aria-orientation="vertical"
              aria-label="调整列表宽度"
              onPointerDown={resize.onPointerDown}
              onDoubleClick={resize.onDoubleClick}
              className={`absolute inset-y-0 -right-px z-10 w-1.5 cursor-col-resize touch-none ${
                resize.dragging ? "bg-ink-1/15" : "hover:bg-ink-1/10"
              }`}
            />
          )}
        </div>
        {selected ? (
          <div className="relative flex min-h-0 min-w-0 flex-1">
            <ErrorBoundary label={inboxItemRef(selected)} resetKey={selected.key}>
              <DetailPane
                key={selected.key}
                provider={selected.provider}
                cwd={project}
                item={selected}
                onAsk={() => setSessionPane("ask")}
                onReview={() => setSessionPane("review")}
                onStart={(description) => void startItem(selected, description)}
                onOpenSession={openLinkedSession}
                repair={
                  {
                    number: selected.number,
                    sessions: repairSessions,
                    onOpenSession: (sessionId) => openRepairSession(sessionId, projectDir),
                    onStart: (request, sessionId) => startRepair(selected, request, sessionId),
                  } satisfies CheckRepair
                }
                onBack={() => {
                  setOpenTarget(null);
                  setActiveKey(null);
                }}
              />
            </ErrorBoundary>
            {sessionPane ? (
              <AskPane
                item={selected}
                cwd={project}
                mode={sessionPane}
                onClose={() => setSessionPane(null)}
              />
            ) : null}
          </div>
        ) : openTarget ? (
          <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 px-4 text-xs text-ink-3">
            {linkedItem.isError ? (
              <>
                <p role="alert">{String(linkedItem.error)}</p>
                <button type="button" onClick={() => void linkedItem.refetch()}>重试</button>
                {/^https?:\/\//i.test(openTarget.url) ? (
                  <button type="button" onClick={() => void openUrl(openTarget.url).catch(report)}>在浏览器打开</button>
                ) : null}
              </>
            ) : <p role="status">正在读取关联条目…</p>}
            <button type="button" onClick={() => setOpenTarget(null)}>返回列表</button>
          </div>
        ) : (
          narrow ? null : (
            <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 text-ink-3">
              <InboxIcon className="size-6" strokeWidth={1.5} />
              <p className="text-ui">选择一项查看</p>
            </div>
          )
        )}
      </div>
      {filtersOpen ? (
        <InboxFiltersMenu
          x={filterAnchor?.x ?? 8}
          y={filterAnchor?.y ?? 88}
          kindFilter={kindFilter}
          assignedOnly={assignedOnly}
          unseenOnly={unseenOnly}
          onKindChange={setKindFilter}
          onAssignedChange={setAssignedOnly}
          onUnseenChange={setUnseenOnly}
          onClose={() => setFiltersOpen(false)}
        />
      ) : null}
    </div>
  );
}
