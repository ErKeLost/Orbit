import { useEffect, useMemo, useState, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, Check, ChevronDown, ChevronRight, CircleAlert, CircleX, Clock, CornerDownRight, FolderOpen, FolderPlus, GitBranch, Loader, Minus, Paperclip, PenLine, Settings, Trash, type IconComponent } from "../../shared/ui/icons";
import { open } from "@tauri-apps/plugin-dialog";
import { useWorkspace, type SettingsPage } from "../../lib/store";
import { ProjectPicker } from "./ProjectPicker";
import { deliverReply } from "./channelRuntime";
import { report } from "../../lib/rpc";
import { desktopRuntime } from "../../lib/runtime";
import type { DingtalkRecord, DingtalkRecordPatch, DingtalkStatus } from "../../lib/dingtalk";
import { Button, Disclosure, Segmented, TextArea } from "../../shared/ui/controls";
import { TrafficLightSpacer } from "../shell/chrome";
import { useLockOverscroll } from "../../shared/hooks/useLockOverscroll";
import { useWorkspaceTabs } from "../shell/use-workspace-tabs";
import { toast } from "../../shared/ui/toast";
import { relativeFromNow } from "../../lib/automations";
import { STATUS_LABEL, confidencePercent, draftSummary, isOpen } from "../dingtalk/model/draft";
import { describeTaskLinks, groupInboxRecords, type TaskGroup } from "../dingtalk/model/taskTree";

/**
 * 频道收件箱：钉钉的 @ 和抖音的评论共用的一张界面——左边列表，右边来龙去脉和「发送」。
 * 频道之间的差别（状态条下一步是什么、来话怎么措辞、空态、绑定流程）由 [`InboxAdapter`] 给。
 */

export type ChannelStatusLike = {
  auth?: { authenticated: boolean; ownerProfile?: string } | { loggedIn: boolean };
  config: { enabled: boolean; minConfidence?: number; bindings: { id: string; cwd: string; allowCode?: boolean }[] };
  counts: { waiting: number };
};

/** 状态条只说下一步。 */
type NextStep = {
  text: string;
  title?: string;
  tone?: "warn";
  badge?: { label: string; tone: PillTone };
  action?: { label: string; onClick: () => void; disabled?: boolean };
  running?: string;
  failed?: string;
};

export type InboxAdapter = {
  source: "dingtalk" | "douyin";
  title: string;
  mark: IconComponent;
  statusKey: readonly string[];
  inboxKey: readonly string[];
  status: (refresh: boolean) => Promise<ChannelStatusLike>;
  inbox: () => Promise<DingtalkRecord[]>;
  update: (id: string, patch: DingtalkRecordPatch) => Promise<DingtalkRecord>;
  /** 清掉已处理的，返回清了几条。 */
  clear: (all: boolean) => Promise<number>;
  /** 删掉一条记录（不管什么状态）。 */
  remove: (id: string) => Promise<unknown>;
  send: (id: string, text: string, auto: boolean) => Promise<DingtalkRecord>;
  /**
   * 正文之外补发附件（一份附件一条文件消息）。频道不支持就不给这个方法——
   * 按钮也不会出现。
   */
  sendFiles?: (id: string, paths: string[]) => Promise<DingtalkRecord>;
  settingsPage: SettingsPage;
  /** 空态与说明。 */
  emptyList: (filter: Filter) => string;
  emptyDetail: (status: ChannelStatusLike | undefined, openSettings: () => void) => ReactNode;
  /** 状态条的下一步（都好了就返回运行中的那一句）。 */
  nextStep: (status: ChannelStatusLike, refresh: () => void, setBusy: (busy: boolean) => void) => NextStep;
  /** 来话怎么措辞：「在 后端组 @ 你」/「在作品「x」下评论」。 */
  where: (record: DingtalkRecord) => ReactNode;
  /** 没绑定项目时的处理（钉钉有；抖音用工作目录，不需要）。 */
  unbound?: (record: DingtalkRecord, config: ChannelStatusLike["config"], refresh: () => void) => ReactNode;
  /** 频道可在来话详情内显示与此来话关联的回复设置。 */
  replySettings?: (record: DingtalkRecord, status: ChannelStatusLike) => ReactNode;
  development?: (record: DingtalkRecord, status: ChannelStatusLike) => ReactNode;
  taskLabel?: (record: DingtalkRecord, status: ChannelStatusLike) => string | undefined;
  subscribeSelection?: (select: (id: string) => void) => () => void;
  /** 发送前的过滤说明。 */
  filterNote: (record: DingtalkRecord, config: ChannelStatusLike["config"]) => string;
  /** 画在右侧上方的额外内容（抖音：登录二维码）。 */
  overlay?: (status: ChannelStatusLike | undefined) => ReactNode;
};

type Filter = "waiting" | "open" | "all";

const FILTERS: { value: Filter; label: string }[] = [
  { value: "waiting", label: "等我" },
  { value: "open", label: "进行中" },
  { value: "all", label: "全部" },
];

/** 每个状态一个图标和一种颜色：和收件箱的状态列同一套写法（图标 + 文字色，不另起颜色）。 */
const STATUS: Record<DingtalkStatus, { Icon: IconComponent; className: string }> = {
  unbound: { Icon: FolderPlus, className: "text-ink-3" },
  queued: { Icon: Clock, className: "text-ink-3" },
  running: { Icon: Loader, className: "text-accent" },
  drafted: { Icon: PenLine, className: "text-accent" },
  needs_you: { Icon: CircleAlert, className: "text-warning" },
  sent: { Icon: Check, className: "text-positive" },
  failed: { Icon: CircleX, className: "text-negative" },
  ignored: { Icon: Minus, className: "text-ink-3" },
};

type PillTone = "accent" | "warning" | "positive" | "negative" | "muted";
const PILL_TONE: Record<PillTone, string> = {
  accent: "text-accent bg-accent/10",
  warning: "text-warning bg-warning/10",
  positive: "text-positive bg-positive/10",
  negative: "text-negative bg-negative/10",
  muted: "text-ink-2 bg-fill-strong",
};

/** 和收件箱的 StatePill / InboxLabelChip 一个样子。 */
function Pill({ tone = "muted", children, title }: { tone?: PillTone; children: ReactNode; title?: string }) {
  return (
    <span title={title} className={`inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-px text-2xs font-medium ${PILL_TONE[tone]}`}>
      {children}
    </span>
  );
}

/** 名字的第一个字当头像（收件箱的 `Avatar` 没有图片时也是这样）。 */
function Initials({ name, size = 20 }: { name: string; size?: number }) {
  return (
    <span className="grid shrink-0 place-items-center rounded-full bg-fill-strong text-2xs font-semibold text-ink-2" style={{ width: size, height: size }}>
      {(name || "?").slice(0, 1).toUpperCase()}
    </span>
  );
}

const OUTLINE = "inline-flex h-7 items-center gap-1.5 rounded-md border border-stroke px-3 text-xs";

function confidenceBadge(score: number | null, source: InboxAdapter["source"], config?: ChannelStatusLike["config"]): PillTone {
  const threshold = source === "dingtalk" ? config?.minConfidence ?? 0.65 : 0.7;
  return score != null && score >= threshold ? "positive" : "warning";
}

function matches(record: DingtalkRecord, filter: Filter): boolean {
  if (filter === "all") return true;
  if (filter === "open") return isOpen(record.status);
  return record.status === "drafted" || record.status === "needs_you";
}

const TRAILING_PARSE_WARNINGS = [
  "agent 没有给出有效的把握值，不会自动发送",
  "回复处理方式缺失或不明确，请确认草稿",
];

/** 从 `orbitOnly` 兜底卡片中提取可编辑的手动回复初稿（保留正文、剥掉尾部的纯系统提示行）。 */
function initialManualDraft(record: DingtalkRecord): string {
  if (record.draft.trim()) return record.draft;
  const raw = record.error.trim();
  if (!raw) return "";
  const lines = raw.split("\n");
  while (lines.length > 0 && TRAILING_PARSE_WARNINGS.includes(lines[lines.length - 1]!.trim())) {
    lines.pop();
  }
  const cleaned = lines.join("\n").trim();
  return cleaned || raw;
}

function Detail({ record, records, onSelect, adapter, channel }: { record: DingtalkRecord; records: readonly DingtalkRecord[]; onSelect: (id: string) => void; channel: ChannelStatusLike; adapter: InboxAdapter }) {
  const { config } = channel;
  // 用户改过的回复；没改过就显示 agent 的草稿。组件按记录 id 重建，切换记录时自然清掉。
  const [edited, setEdited] = useState<string | null>(null);
  const [manualReplyOpen, setManualReplyOpen] = useState(false);
  const draft = edited ?? (manualReplyOpen && !record.draft ? initialManualDraft(record) : record.draft);
  const [busy, setBusy] = useState(false);
  const tabs = useWorkspaceTabs();
  const queryClient = useQueryClient();
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: adapter.statusKey });
    void queryClient.invalidateQueries({ queryKey: adapter.inboxKey });
  };
  const run = async (label: string, task: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await task();
      refresh();
    } catch (error) {
      toast.error(`${label}失败`, { description: error instanceof Error ? error.message : String(error) });
    } finally {
      setBusy(false);
    }
  };
  const openSession = () => {
    if (!record.sessionPath) return;
    useWorkspace.getState().set({ panel: "chat" });
    void tabs.openSession({ path: record.sessionPath, cwd: record.cwd }).catch(report);
  };
  // 这次要随回复一起发出去的附件（本机路径）：默认带入 Agent 声明的待发截图/视频/文件，用户可自由增删。
  const [editedFiles, setEditedFiles] = useState<string[] | null>(null);
  const files = editedFiles ?? (record.pendingAttachments ?? []);
  const setFiles = (updater: string[] | ((current: string[]) => string[])) => {
    setEditedFiles((prev) => {
      const base = prev ?? (record.pendingAttachments ?? []);
      return typeof updater === "function" ? updater(base) : updater;
    });
  };
  const pickFiles = async () => {
    try {
      const selected = await open({ multiple: true, title: "选择要发到群里的图片、视频或文件", directory: false });
      if (!selected) return;
      const paths = (Array.isArray(selected) ? selected : [selected]).filter(Boolean);
      setFiles((current) => [...current, ...paths.filter((path) => !current.includes(path))]);
    } catch (error) {
      report(error);
    }
  };
  // 附件只在这台电脑上有意义：文件在本机、dws 也在本机。配对手机可以回文字，但没有这两样。
  const attach = desktopRuntime() ? adapter.sendFiles : undefined;
  const send = () => void run("发送", async () => {
    const sent = await deliverReply(adapter, record.id, draft, attach ? files : []);
    setEditedFiles([]);
    toast.success(sent.sentFiles ? `回复已发送，附带 ${sent.sentFiles} 个附件` : "已发送");
  });
  const localOnly = adapter.source === "dingtalk" && record.orbitOnly;
  const canManualReplyLocal = localOnly && (record.status === "needs_you" || record.status === "failed") && !record.ownerCommand && !record.assignment;
  const editable = (!localOnly && (record.status === "drafted" || record.status === "needs_you" || record.status === "failed")) || (canManualReplyLocal && manualReplyOpen);
  const steeredTarget = record.steeredIntoId ? records.find((item) => item.id === record.steeredIntoId) : undefined;
  const ignore = () => void run("忽略", () => adapter.update(record.id, { status: "ignored" }));
  const status = STATUS[record.status];
  const project = record.cwd.split("/").filter(Boolean).at(-1) || record.cwd;
  const confidenceTone = confidenceBadge(record.confidence, adapter.source, config);
  const links = describeTaskLinks(record, records);

  if (adapter.source === "dingtalk" && !record.ownerProfile) {
    return <section className="mx-auto grid w-full max-w-3xl gap-3 px-8 py-5">
      <p className="text-xs text-ink-3">旧版记录未保存钉钉账号，仅供查看。</p>
      <p className="text-xs text-ink-3">{record.title} · {record.sender}</p>
      <h2 className="text-lg font-medium">{record.text}</h2>
      {record.quoted && <blockquote className="text-sm text-ink-3">{record.quoted}</blockquote>}
      {(record.reply || record.draft) && <p className="whitespace-pre-wrap text-sm">{record.reply || record.draft}</p>}
    </section>;
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
      <div className="mx-auto flex w-full max-w-3xl flex-col gap-4 px-8 pb-16 pt-5">
        {/* 头部：谁的、哪来的、什么状态——和收件箱详情的头部同一层级。 */}
        <header className="flex flex-col gap-2">
          <div className="flex min-w-0 items-center gap-2 text-xs text-ink-3">
            <Initials name={record.sender} size={24} />
            <span className="shrink-0 text-ink-2">{record.sender}</span>
            <span className="min-w-0 truncate">{adapter.where(record)}</span>
            <span className={`inline-flex shrink-0 items-center gap-1 ${status.className}`}>
              <status.Icon className={`size-3.5 ${record.status === "running" ? "animate-spin" : ""}`} strokeWidth={1.75} />
              {record.ownerCommand && record.status === "running" ? "正在执行电脑指令" : record.steeredIntoId && record.status === "running" ? "已插话 · 等待中途回复" : localOnly && record.status === "running" ? "正在开发" : STATUS_LABEL[record.status]}
            </span>
            <span className="shrink-0 tabular-nums">{relativeFromNow(record.createdAt)}</span>
          </div>
          <h2 className="line-clamp-3 text-lg font-medium leading-snug">{record.text}</h2>
          <div className="flex flex-wrap items-center gap-1.5">
            {record.confidence != null ? <Pill tone={confidenceTone}>把握 {confidencePercent(record.confidence)}</Pill> : null}
            <Pill>{record.title || adapter.title}</Pill>
            <Pill title={record.cwd}>
              <FolderOpen className="size-3" strokeWidth={1.75} />
              {project}
            </Pill>
            {record.sessionPath ? (
              <button type="button" onClick={openSession} title={record.sessionPath} className="inline-flex min-w-0 max-w-56 items-center gap-1 rounded px-1.5 py-px text-2xs text-ink-2 hover:bg-fill hover:text-ink-1">
                {adapter.source === "dingtalk" ? "起草会话" : record.sessionPath.split(/[\\/]/).at(-1)?.slice(0, 18)}
              </button>
            ) : null}
            {record.taskBranch ? <Pill title="开发会话所在的分支；群里问「在哪个分支做的」时起草会话据此回答">分支 {record.taskBranch}</Pill> : null}
            {record.midTurnReply ? <Pill tone="accent">中途回复</Pill> : null}
            {record.auto ? <Pill>自动发送</Pill> : null}
            <button
              type="button"
              title="删除这条记录（不影响群里的消息）"
              aria-label="删除这条记录"
              disabled={busy || (record.ownerCommand && record.status === "running")}
              onClick={() => void run("删除", async () => { await adapter.remove(record.id); toast.success("已删除"); })}
              className="ml-auto inline-flex h-6 items-center gap-1 rounded px-1.5 text-2xs text-ink-3 hover:bg-fill hover:text-ink-1 disabled:opacity-40"
            >
              <Trash className="size-3" strokeWidth={1.75} />
              删除
            </button>
          </div>
        </header>

        {adapter.replySettings?.(record, channel)}

        {record.steeredIntoId ? (
          <div className="flex flex-wrap items-center gap-2 rounded-md border border-line bg-fill-weak px-3 py-2 text-xs">
            <CornerDownRight className="size-3.5 shrink-0 text-accent" strokeWidth={1.75} />
            <span className="text-ink-2">
              {record.status === "running" ? "已作为 steer 插入进行中的会话，等待中途回复" : "已关联到原进行中会话"}
            </span>
            {steeredTarget ? (
              <button
                type="button"
                onClick={() => onSelect(steeredTarget.id)}
                className="ml-auto inline-flex min-w-0 max-w-80 items-center gap-1 font-medium text-accent hover:underline"
              >
                <span className="truncate">查看会话：{steeredTarget.title ? `${steeredTarget.title} · ` : ""}{steeredTarget.text.split("\n")[0]}</span>
              </button>
            ) : null}
          </div>
        ) : null}

        {links.parent ? (
          <div className="flex flex-wrap items-center gap-2 rounded-md border border-line bg-fill-weak px-3 py-2 text-xs">
            <button
              type="button"
              onClick={() => onSelect(links.parent!.id)}
              className="inline-flex min-w-0 items-center gap-1 font-medium text-accent hover:underline"
            >
              <ArrowLeft className="size-3 shrink-0" strokeWidth={1.75} />
              <span className="truncate">{links.isRollup ? "返回原派单消息" : "返回父任务"}：{links.parent.text.split("\n")[0]}</span>
            </button>
            {links.dependsOn ? (
              <button
                type="button"
                onClick={() => onSelect(links.dependsOn!.id)}
                className="ml-auto inline-flex min-w-0 items-center gap-1 text-2xs text-ink-3 hover:text-ink-1"
              >
                <GitBranch className="size-3 shrink-0" strokeWidth={1.75} />
                <span className="truncate">堆叠依赖：{links.dependsOn.text.split("\n")[0]}（{STATUS_LABEL[links.dependsOn.status]}）</span>
              </button>
            ) : null}
          </div>
        ) : null}

        {links.children.length > 0 ? (
          <section aria-label="多任务并行看板" className="flex flex-col gap-2 rounded-lg border border-line bg-fill/20 p-3">
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span className="font-medium text-ink-1">子任务协同（已完成 {links.done}/{links.total}）</span>
              {links.done === links.total ? <Pill tone="positive">全部收口</Pill> : <Pill tone="accent">并行推进中</Pill>}
              {links.rollup ? (
                <button
                  type="button"
                  onClick={() => onSelect(links.rollup!.id)}
                  className="ml-auto inline-flex h-6 items-center gap-1 rounded-md bg-accent/10 px-2 text-2xs font-medium text-accent hover:bg-accent/20"
                >
                  查看总汇报草稿（{STATUS_LABEL[links.rollup.status]}）
                </button>
              ) : null}
            </div>
            <ul className="flex flex-col gap-1">
              {links.children.map((child, idx) => {
                const childStatus = STATUS[child.status];
                const branch = child.taskWorkspaces?.[0]?.worktree?.branch || child.taskBranch;
                const dep = child.dependsOnId ? links.children.findIndex((item) => item.id === child.dependsOnId) : -1;
                return (
                  <li key={child.id}>
                    <button
                      type="button"
                      onClick={() => onSelect(child.id)}
                      className="flex w-full items-center gap-2 rounded-md border border-transparent px-2 py-1.5 text-left text-xs hover:border-line hover:bg-fill"
                    >
                      <childStatus.Icon className={`size-3.5 shrink-0 ${childStatus.className} ${child.status === "running" ? "animate-spin" : ""}`} strokeWidth={1.75} />
                      <span className="shrink-0 tabular-nums text-ink-3">#{idx + 1}</span>
                      <span className="min-w-0 flex-1 truncate font-medium text-ink-1">{child.text.split("\n")[0]}</span>
                      {dep >= 0 ? <Pill>依赖 #{dep + 1}</Pill> : null}
                      {branch ? <Pill title={`目标：${child.requestedTargetBranch || "默认"}`}><GitBranch className="size-2.5" strokeWidth={1.75} />{branch}</Pill> : null}
                      <span className="shrink-0 text-2xs text-ink-3">{STATUS_LABEL[child.status]}</span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </section>
        ) : null}

        {record.quoted ? (
          <div className="rounded-md bg-fill-weak px-3 py-2 text-xs leading-relaxed">
            <span className="text-ink-3">引用　</span>
            <span className="text-ink-2">{record.quoted}</span>
          </div>
        ) : null}

        {record.status === "unbound" && adapter.unbound ? adapter.unbound(record, config, refresh) : null}

        {record.status === "sent" ? (
          <section className="flex flex-col gap-2">
            <span className="text-xs text-ink-3">
              已{record.auto ? "自动" : "由你确认"}发送 · {record.sentAt ? relativeFromNow(record.sentAt) : ""}
            </span>
            <p className="whitespace-pre-wrap rounded-lg border border-line bg-fill-weak px-3 py-2.5 text-sm leading-relaxed">{record.reply}</p>
            {record.attachments?.length ? (
              <ul className="flex flex-col gap-1 text-xs text-ink-2">
                {record.attachments.map((name) => (
                  <li key={name} className="inline-flex items-center gap-1.5">
                    <Paperclip className="size-3 shrink-0 text-ink-3" strokeWidth={1.75} />
                    {name}
                  </li>
                ))}
              </ul>
            ) : null}
          </section>
        ) : null}

        {localOnly && <section className="grid gap-1.5 text-xs">
          <span className="font-medium text-ink-2">仅在 Orbit 中处理</span>
          {record.error && <p className="whitespace-pre-wrap break-words leading-relaxed text-ink-2">{record.error}</p>}
          {(record.status === "needs_you" || record.status === "failed") && <div className="flex flex-wrap gap-2">
            {canManualReplyLocal && !manualReplyOpen ? (
              <button
                type="button"
                disabled={busy}
                className="inline-flex h-7 items-center gap-1.5 rounded-md bg-ink-1 px-3 text-xs font-medium text-background-base hover:bg-ink-1/70 disabled:opacity-40"
                onClick={() => setManualReplyOpen(true)}
              >
                <PenLine className="size-3" strokeWidth={1.75} />
                手动回复并发送
              </button>
            ) : null}
            {!record.ownerCommand && !record.devTask && !record.taskSession && !record.assignment && <button type="button" disabled={busy} className={OUTLINE} onClick={() => void run("重新处理", () => adapter.update(record.id, { status: "queued", draft: "", error: "", needsHuman: false, notes: [] }))}>重新处理</button>}
            <button type="button" disabled={busy} className={OUTLINE} onClick={ignore}>忽略</button>
          </div>}
        </section>}

        {record.error && !localOnly ? (
          <p className="flex items-start gap-1.5 text-xs text-negative">
            <CircleAlert className="mt-px size-3.5 shrink-0" />
            {record.error}
          </p>
        ) : null}

        {record.notes.length ? (
          <Disclosure title={`备注与依据（${record.notes.length}）`} className="text-xs">
            <ul className="flex flex-col gap-1 py-1.5 text-2xs leading-relaxed text-ink-3">
              {record.notes.map((note, index) => (
                <li key={index} className="break-words">
                  {note}
                </li>
              ))}
            </ul>
          </Disclosure>
        ) : null}

        {editable ? (
          <section className="flex flex-col gap-2">
            <label className="text-xs font-medium text-ink-2" htmlFor="channel-draft">
              回复
            </label>
            <TextArea id="channel-draft" rows={6} value={draft} onChange={(event) => setEdited(event.target.value)} className="text-sm leading-relaxed" />
            {files.length ? (
              <ul className="flex flex-wrap gap-1.5">
                {files.map((path) => (
                  <li key={path} className="inline-flex max-w-full items-center gap-1 rounded-md bg-fill px-1.5 py-0.5 text-2xs text-ink-2">
                    <Paperclip className="size-3 shrink-0 text-ink-3" strokeWidth={1.75} />
                    <span className="min-w-0 truncate" title={path}>{path.split(/[\\/]/).at(-1)}</span>
                    <button
                      type="button"
                      aria-label={`移除 ${path}`}
                      disabled={busy}
                      onClick={() => setFiles((current) => current.filter((item) => item !== path))}
                      className="shrink-0 text-ink-3 hover:text-ink-1 disabled:opacity-40"
                    >
                      <Minus className="size-3" strokeWidth={1.75} />
                    </button>
                  </li>
                ))}
              </ul>
            ) : null}
            <p className="text-2xs text-ink-3">{adapter.filterNote(record, config)}</p>
            <div className="mt-1 flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                disabled={busy || (!draft.trim() && !files.length) || (record.deliveryUncertain && !draft.trim())}
                onClick={send}
                className="inline-flex h-7 items-center gap-1.5 rounded-md bg-ink-1 px-3 text-xs font-medium text-background-base hover:bg-ink-1/70 disabled:opacity-40"
              >
                <Check className="size-3" strokeWidth={1.75} />
                {record.deliveryUncertain ? "已核对原群，重新发送" : files.length ? `发送（含 ${files.length} 个附件）` : "发送"}
              </button>
              {attach ? (
                <button
                  type="button"
                  disabled={busy}
                  title="支持图片（原生内联预览）、视频、音频及普通文件，单文件 ≤ 50MB"
                  onClick={() => void pickFiles()}
                  className={`${OUTLINE} text-ink-2 hover:bg-fill hover:text-ink-1 disabled:opacity-40`}
                >
                  <Paperclip className="size-3" strokeWidth={1.75} />
                  附件
                </button>
              ) : null}
              {!record.ownerCommand && <button
                type="button"
                disabled={busy}
                onClick={() => void run("重新起草", async () => { await adapter.update(record.id, { status: "queued", draft: "", confidence: null, needsHuman: false, error: "", notes: [] }); })}
                className={`${OUTLINE} text-ink-2 hover:bg-fill hover:text-ink-1 disabled:opacity-40`}
              >
                重新起草
              </button>}
              <button type="button" disabled={busy} onClick={ignore} className={`${OUTLINE} border-transparent text-ink-3 hover:bg-fill hover:text-ink-1 disabled:opacity-40`}>
                忽略
              </button>
            </div>
          </section>
        ) : null}

        {!record.ownerCommand && adapter.development?.(record, channel)}

        {record.status === "queued" || record.status === "running" || record.status === "ignored" ? (
          <div className="flex flex-wrap items-center gap-2 text-xs text-ink-3">
            {record.status === "running" ? (
              <span className="inline-flex items-center gap-1.5">
                <Loader className="size-3.5 animate-spin text-accent" /> {record.ownerCommand ? "正在电脑上执行指令…" : record.steeredIntoId ? "已插入进行中的会话，等待对方中途回复…" : localOnly ? `Pi 正在处理 ${project} 的开发需求…` : `Pi 正在 ${project} 里起草…`}
              </span>
            ) : null}
            {record.status === "queued" ? <span>排队中</span> : null}
            {record.status !== "ignored" && !record.ownerCommand ? (
              <button type="button" disabled={busy} onClick={ignore} className="text-ink-3 hover:text-ink-1">
                忽略
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}

/** 绑定一个来处（群 / 作品）到项目：选项目即绑定。钉钉的未绑定群用。 */
export function BindProject({ label, placeholder, onPick }: { label: string; placeholder: ReactNode; onPick: (cwd: string) => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const pick = async (cwd: string) => {
    if (!cwd) return;
    setBusy(true);
    try {
      await onPick(cwd);
    } catch (error) {
      toast.error(`${label}失败`, { description: error instanceof Error ? error.message : String(error) });
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="rounded-lg border border-line bg-fill-weak p-4">
      <h3 className="text-ui font-medium">{label}</h3>
      <p className="mt-1 text-xs text-ink-3">{placeholder}</p>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <ProjectPicker value="" onChange={(path) => void pick(path)} className="max-w-72" disabled={busy} />
      </div>
    </section>
  );
}

/** 频道收件箱的整页界面。 */
export function ChannelInbox({ adapter }: { adapter: InboxAdapter }) {
  const panel = useWorkspace((state) => state.panel);
  const target = useWorkspace((state) => state.runtimeTarget);
  const onComputer = target === "desktop" || target === "mobile";
  const queryClient = useQueryClient();
  const [filter, setFilter] = useState<Filter>("waiting");
  const [selectedId, setSelectedId] = useState<string>("");
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [busy, setBusy] = useState(false);
  const lockOverscroll = useLockOverscroll<HTMLDivElement>();
  const status = useQuery({ queryKey: adapter.statusKey, queryFn: () => adapter.status(true), enabled: onComputer, refetchInterval: target === "mobile" ? 15_000 : false });
  const inbox = useQuery({ queryKey: adapter.inboxKey, queryFn: adapter.inbox, enabled: onComputer, refetchInterval: target === "mobile" ? 15_000 : false });
  const auth = status.data?.auth;
  const signedIn = auth && "authenticated" in auth && auth.authenticated ? auth.ownerProfile : undefined;
  const records = useMemo(() => (inbox.data ?? []).filter(record => adapter.source !== "dingtalk" || !record.ownerProfile
    || record.ownerProfile === signedIn), [inbox.data, adapter.source, signedIn]);
  const visible = useMemo(() => records.filter((record) => matches(record, filter) ||
    // Completed project sessions remain accessible from their message in the full inbox.
    (filter === "open" && record.devTask && !record.devTask.mr && status.data && adapter.taskLabel?.(record, status.data))), [records, filter, status.data, adapter]);
  const entries = useMemo(() => groupInboxRecords(records, visible), [records, visible]);
  const selected = records.find((record) => record.id === selectedId) ?? visible[0];
  const openSettings = () => useWorkspace.getState().set({ panel: "settings", settingsPage: adapter.settingsPage });
  const refresh = () => void queryClient.invalidateQueries({ queryKey: adapter.statusKey });

  useEffect(() => {
    if (panel !== adapter.source) return;
    void queryClient.invalidateQueries({ queryKey: adapter.statusKey });
    void queryClient.invalidateQueries({ queryKey: adapter.inboxKey });
  }, [panel, adapter, queryClient]);

  useEffect(() => adapter.subscribeSelection?.(id => { setFilter("all"); setSelectedId(id); }), [adapter]);

  const clear = async () => {
    try {
      const removed = await adapter.clear(false);
      await queryClient.invalidateQueries({ queryKey: adapter.inboxKey });
      // 这个按钮只清已处理的；没清到时说清楚还剩什么、单条怎么删，免得像是删不掉。
      const kept = (queryClient.getQueryData<DingtalkRecord[]>(adapter.inboxKey) ?? []).filter((record) => isOpen(record.status)).length;
      toast.info(removed > 0 ? `已清理 ${removed} 条已处理的记录` : kept ? `没有已处理的记录；还有 ${kept} 条没处理完，删单条用记录右上角的「删除」` : "没有已处理的记录", { showTimestamp: false });
    } catch (error) {
      report(error);
    }
  };

  const Mark = adapter.mark;
  const step = status.data ? adapter.nextStep(status.data, refresh, setBusy) : null;

  return (
    <div role="region" aria-label={adapter.title} className="flex min-h-0 min-w-0 flex-1 flex-col text-ink-1">
      <div className="flex h-10 shrink-0 select-none items-center gap-2 border-b border-stroke px-3" data-tauri-drag-region="deep" data-window-controls-pad>
        <TrafficLightSpacer />
        <Mark className="size-4 shrink-0" />
        <span className="text-ui font-medium">{adapter.title}</span>
      </div>
      <div className="flex h-9 shrink-0 items-center gap-2 border-b border-stroke px-3 text-xs">
        {step?.running ? (
          <span className="flex items-center gap-1.5 text-ink-3">
            <Loader className="size-3.5 animate-spin" /> {step.running}
          </span>
        ) : null}
        {step?.failed ? (
          <span className="flex items-center gap-1 text-[var(--color-negative,#dc2626)]" title={step.failed}>
            <CircleAlert className="size-3.5" /> {step.failed}
          </span>
        ) : null}
        {step ? (
          <>
            <span role={step.badge ? "status" : undefined} className="flex min-w-0 items-center gap-2" title={step.title}>
              {step.badge ? (
                <Pill tone={step.badge.tone}>
                  <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-current" />
                  {step.badge.label}
                </Pill>
              ) : null}
              {step.text ? (
                <span className={`truncate ${step.tone === "warn" ? "text-warning" : "text-ink-3"}`} title={step.text}>
                  {step.text}
                </span>
              ) : null}
            </span>
            {step.action ? (
              <Button variant="ghost" disabled={busy || step.action.disabled} onClick={step.action.onClick}>
                {step.action.label}
              </Button>
            ) : null}
          </>
        ) : null}
        <Button variant="ghost" className="ml-auto" onClick={openSettings} aria-label={`${adapter.title}设置`}>
          <Settings className="size-3.5" />
        </Button>
      </div>
      <div className="flex min-h-0 flex-1">
        <div className="flex h-full min-h-0 w-[300px] shrink-0 flex-col border-r border-stroke">
          <div className="flex h-9 shrink-0 items-center gap-2 border-b border-stroke px-2">
            <Segmented label="筛选" value={filter} options={FILTERS} onChange={setFilter} />
            <button type="button" title="清理已处理的（已发送 / 失败 / 已忽略）" aria-label="清理已处理的" onClick={() => void clear()} className="ml-auto grid size-6 shrink-0 place-items-center rounded-md text-ink-3 hover:bg-fill-strong hover:text-ink-1">
              <Trash className="size-3.5" strokeWidth={1.75} />
            </button>
          </div>
          <div ref={lockOverscroll} className="min-h-0 flex-1 overflow-y-auto overscroll-none p-1.5">
            {entries.length === 0 ? <p className="px-3 py-6 text-center text-xs text-ink-3">{adapter.emptyList(filter)}</p> : null}
            <div className="flex flex-col gap-0.5">
              {entries.map((entry) => {
                const renderRow = (record: DingtalkRecord, group?: TaskGroup) => {
                  const taskLabel = status.data && adapter.taskLabel?.(record, status.data);
                  const active = selected?.id === record.id;
                  const rowStatus = STATUS[record.status];
                  const summary = record.status === "drafted" || record.status === "needs_you" || record.status === "sent" ? draftSummary(record) : record.text;
                  const confidenceTone = confidenceBadge(record.confidence, adapter.source, status.data?.config);
                  const isExpanded = group ? !(collapsed[group.parent.id] ?? !group.hasActiveChild) : false;
                  return (
                    <div key={record.id} className="flex flex-col">
                      <div className="relative flex items-stretch">
                        {group ? (
                          <button
                            type="button"
                            aria-label={`${isExpanded ? "折叠" : "展开"}子任务（${group.done}/${group.total}）`}
                            aria-expanded={isExpanded}
                            onClick={() => setCollapsed((prev) => ({ ...prev, [group.parent.id]: isExpanded }))}
                            className="grid w-5 shrink-0 place-items-center rounded-l-md text-ink-3 hover:bg-fill hover:text-ink-1"
                          >
                            {isExpanded ? <ChevronDown className="size-3" strokeWidth={1.75} /> : <ChevronRight className="size-3" strokeWidth={1.75} />}
                          </button>
                        ) : null}
                        <button
                          type="button"
                          title={record.text}
                          aria-current={active ? "true" : undefined}
                          onClick={() => setSelectedId(record.id)}
                          className={`flex min-w-0 flex-1 flex-col rounded-md border border-transparent px-2.5 py-2 text-left ${active ? "bg-selection text-ink-1" : "text-ink-1 hover:bg-fill"}`}
                        >
                          <span className="flex min-w-0 items-center gap-2">
                            <Initials name={record.sender} size={16} />
                            <span className="flex min-w-0 flex-1 items-center gap-1.5 text-2xs text-ink-3">
                              <rowStatus.Icon className={`size-3 shrink-0 ${rowStatus.className} ${record.status === "running" ? "animate-spin" : ""}`} strokeWidth={1.75} />
                              <span className="min-w-0 truncate">
                                {record.title || adapter.title} · {record.ownerCommand && record.status === "running" ? "正在执行电脑指令" : record.steeredIntoId && record.status === "running" ? "已插话" : record.orbitOnly && record.status === "running" ? "正在开发" : STATUS_LABEL[record.status]}
                              </span>
                            </span>
                            <span className={`shrink-0 tabular-nums${adapter.source === "dingtalk" ? " text-2xs text-ink-3" : ""}`}>{relativeFromNow(record.createdAt)}</span>
                          </span>
                          <span className="mt-1 line-clamp-1 pl-6 text-ui font-semibold leading-snug">
                            {record.sender}：{record.text}
                          </span>
                          <span className="mt-1 flex min-w-0 items-center gap-2 pl-6">
                            <span className="min-w-0 flex-1 truncate text-2xs text-ink-3">{summary}</span>
                            {group ? (
                              <Pill tone={group.done === group.total ? "positive" : "accent"}>
                                子任务 {group.done}/{group.total}
                              </Pill>
                            ) : null}
                            {group?.rollup && group.rollup.status !== "sent" ? <Pill tone="warning">总汇报待发</Pill> : null}
                            {record.confidence != null && record.status !== "sent" && !group ? <Pill tone={confidenceTone}>{confidencePercent(record.confidence)}</Pill> : null}
                            {taskLabel ? <span className="shrink-0 text-2xs text-ink-2">{taskLabel}</span> : null}
                            {record.status === "running" && record.steeredIntoId ? <Pill tone="accent">已插话</Pill> : record.status === "running" && !record.orbitOnly ? <Pill tone="accent">起草中</Pill> : null}
                            {record.midTurnReply && record.status !== "running" ? <Pill tone="accent">中途回复</Pill> : null}
                          </span>
                        </button>
                      </div>
                      {group && isExpanded ? (
                        <div className="ml-4 mt-0.5 flex flex-col gap-0.5 border-l border-line pl-2">
                          {group.children.map((child, idx) => {
                            const childActive = selected?.id === child.id;
                            const childStatus = STATUS[child.status];
                            const branch = child.taskWorkspaces?.[0]?.worktree?.branch || child.taskBranch;
                            return (
                              <button
                                key={child.id}
                                type="button"
                                title={child.text}
                                aria-current={childActive ? "true" : undefined}
                                onClick={() => setSelectedId(child.id)}
                                className={`flex w-full items-center gap-1.5 rounded-md px-2 py-1.5 text-left text-2xs ${childActive ? "bg-selection text-ink-1" : "text-ink-2 hover:bg-fill"}`}
                              >
                                <CornerDownRight className="size-3 shrink-0 text-ink-3" strokeWidth={1.75} />
                                <childStatus.Icon className={`size-3 shrink-0 ${childStatus.className} ${child.status === "running" ? "animate-spin" : ""}`} strokeWidth={1.75} />
                                <span className="shrink-0 tabular-nums text-ink-3">#{idx + 1}</span>
                                <span className="min-w-0 flex-1 truncate font-medium">{child.text.split("\n")[0]}</span>
                                {branch ? <span className="max-w-20 shrink-0 truncate rounded bg-fill px-1 py-px text-ink-3">{branch}</span> : null}
                              </button>
                            );
                          })}
                          {group.rollup ? (
                            <button
                              type="button"
                              title={group.rollup.text}
                              aria-current={selected?.id === group.rollup.id ? "true" : undefined}
                              onClick={() => setSelectedId(group.rollup!.id)}
                              className={`flex w-full items-center gap-1.5 rounded-md px-2 py-1.5 text-left text-2xs ${selected?.id === group.rollup.id ? "bg-selection text-ink-1" : "text-ink-1 hover:bg-fill"}`}
                            >
                              <CornerDownRight className="size-3 shrink-0 text-accent" strokeWidth={1.75} />
                              <Pill tone={group.rollup.status === "sent" ? "positive" : group.rollup.status === "needs_you" ? "warning" : "accent"}>总汇报</Pill>
                              <span className="min-w-0 flex-1 truncate">{draftSummary(group.rollup)}</span>
                            </button>
                          ) : null}
                        </div>
                      ) : null}
                    </div>
                  );
                };
                return entry.kind === "group" ? renderRow(entry.group.parent, entry.group) : renderRow(entry.record);
              })}
            </div>
          </div>
        </div>
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          {adapter.overlay?.(status.data)}
          {selected && status.data ? (
            <Detail key={selected.id} record={selected} records={records} onSelect={setSelectedId} channel={status.data} adapter={adapter} />
          ) : selected ? null : (
            <div className="flex h-full flex-col items-center justify-center gap-3 px-6 py-16 text-center">
              <span className="grid size-12 place-items-center rounded-2xl bg-fill">
                <Mark className="size-6" />
              </span>
              {adapter.emptyDetail(status.data, openSettings)}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
