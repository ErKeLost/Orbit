import { useState } from "react";
import { useWorkspace } from "../../../lib/store";
import { formatRelativeTime, githubAvatarUrl, type InboxProvider, type WorkItem, type WorkItemKind } from "../../../lib/inbox";
import {
  CheckCircle,
  CircleAlert,
  CircleDot,
  CircleX,
  Copy,
  Eye,
  GitMerge,
  GitPullRequest,
  GitPullRequestClosed,
  GitPullRequestDraft,
  MessageMultiple,
} from "../../../shared/ui/icons";
import { buildLinkMenuItems, copyText, openContextMenu, type ContextMenuEntry } from "../../../shared/ui/contextMenu";
import { inboxItemRef, stateLabel, statePillClass, type InboxRowItem } from "../model/inboxView";
import { gitlabAttentionLabel } from "../model/inboxAttention";
import { useInboxSeenTick } from "../model/inboxSeen";
import { useInboxLinkCounts } from "../model/inboxLinks";
import { ParallaxImage } from "../../../shared/ui/ParallaxImage";

export function SourceMark({ source }: { source: InboxProvider }) {
  if (source === "github") {
    return (
      <svg viewBox="0 0 16 16" aria-hidden className="size-3.5 shrink-0 fill-current">
        <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8" />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 24 24" aria-hidden className="size-3.5 shrink-0">
      <path d="M12 21.4 8.6 10.9h6.8L12 21.4ZM12 21.4 7.5 10.9H2.1L12 21.4ZM2.1 10.9 1 14.2c-.1.3 0 .7.3.9l10.7 6.3-9.9-10.5ZM2.1 10.9h5.4L5.2 4.1c-.1-.4-.6-.4-.7 0l-2.4 6.8ZM12 21.4l4.5-10.5h5.4L12 21.4ZM21.9 10.9 23 14.2c.1.3 0 .7-.3.9L12 21.4l9.9-10.5ZM21.9 10.9h-5.4l2.3-6.8c.1-.4.6-.4.7 0l2.4 6.8ZM12 21.4l3.4-10.5H8.6L12 21.4Z" fill="#fc6d26" />
    </svg>
  );
}

export function KindIcon({ kind, state, draft, className }: { kind: WorkItemKind; state: string; draft: boolean; className?: string }) {
  if (kind === "issue") return <CircleAlert className={className ?? "size-3.5"} strokeWidth={1.75} />;
  if (draft) return <GitPullRequestDraft className={className ?? "size-3.5"} strokeWidth={1.75} />;
  if (state !== "open") return <GitPullRequestClosed className={className ?? "size-3.5"} strokeWidth={1.75} />;
  return <GitPullRequest className={className ?? "size-3.5"} strokeWidth={1.75} />;
}

export function Avatar({ login, url, size = 16 }: { login: string; url?: string; size?: number }) {
  const source = url?.trim() || (login ? githubAvatarUrl(login) : "");
  const [failed, setFailed] = useState(false);
  if (!source || failed) {
    return (
      <span
        className="grid shrink-0 place-items-center rounded-full bg-fill-strong text-2xs font-semibold text-ink-2"
        style={{ width: size, height: size }}
      >
        {(login || "?").slice(0, 1).toUpperCase()}
      </span>
    );
  }
  return (
    <ParallaxImage
      deferUntilHover
      src={source}
      alt=""
      width={size}
      height={size}
      loading="lazy"
      onError={() => setFailed(true)}
      className="shrink-0 rounded-full bg-fill-strong object-cover"
    />
  );
}

export function StatePill({ item }: { item: WorkItem }) {
  return (
    <span className={`inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-px text-2xs font-medium ${statePillClass(item.state)}`}>
      <KindIcon kind={item.kind} state={item.state} draft={item.draft} className="size-3" />
      {stateLabel(item.state)}
    </span>
  );
}

/** One label, compact enough for a card row (monocode's `InboxLabel`). */
export function InboxLabelChip({ label }: { label: { name: string; color: string } }) {
  const hex = label.color.trim().replace(/^#/, "");
  const color = /^[0-9a-fA-F]{6}$/.test(hex) ? `#${hex}` : "";
  return (
    <span className="inline-flex min-w-0 max-w-24 items-center gap-1 rounded bg-fill-strong px-1.5 py-px text-2xs text-ink-2">
      {color ? <span aria-hidden className="size-1.5 shrink-0 rounded-full" style={{ backgroundColor: color }} /> : null}
      <span className="min-w-0 truncate">{label.name}</span>
    </span>
  );
}

function LabelChips({ item }: { item: WorkItem }) {
  if (item.labels.length === 0) return null;
  return (
    <span className="flex shrink-0 items-center gap-1">
      {item.labels.slice(0, 2).map((label) => (
        <InboxLabelChip key={label.name} label={label} />
      ))}
    </span>
  );
}

/** Kind names as the providers say them, so a GitLab reader sees "Merge request". */
export function kindLabel(provider: InboxProvider, kind: WorkItemKind): string {
  if (kind === "issue") return "Issue";
  return provider === "gitlab" ? "Merge request" : "Pull request";
}

type InboxStatusMark = { Icon: typeof CircleAlert; className: string; label: string };

/** Status reads from the glyph first and the colour second (colour blindness). */
export function inboxStatusMark(item: WorkItem): InboxStatusMark {
  const pr = item.kind === "pr";
  if (item.draft && pr) return { Icon: GitPullRequestDraft, className: "text-ink-3", label: "草稿" };
  if (item.state === "merged") return { Icon: GitMerge, className: "text-violet-400", label: "已合并" };
  if (item.state === "closed") return { Icon: pr ? GitPullRequestClosed : CircleX, className: "text-negative", label: "已关闭" };
  if (item.state === "completed") return { Icon: CheckCircle, className: "text-violet-400", label: "已完成" };
  return { Icon: pr ? GitPullRequest : CircleDot, className: "text-positive", label: stateLabel(item.state) };
}

/**
 * One inbox row, laid out like monocode's `InboxCard`:
 * provider + status + `kind · ref · why it needs you`, then the title, then the
 * source and up to two labels. Time and the unseen dot sit on the first line.
 */
export function InboxCard({
  item,
  active,
  unseen,
  onSelect,
}: {
  item: InboxRowItem;
  active: boolean;
  unseen: boolean;
  onSelect: () => void;
}) {
  useInboxSeenTick();
  const related = useInboxLinkCounts()[item.key] ?? 0;
  const status = inboxStatusMark(item);
  const attention = item.provider === "gitlab" ? gitlabAttentionLabel(item.attentionReason ?? "") : "";
  const time = formatRelativeTime(item.updatedAt);
  return (
    <button
      type="button"
      title={item.title}
      aria-current={active ? "true" : undefined}
      aria-label={`${status.label} ${kindLabel(item.provider, item.kind)} ${inboxItemRef(item)}: ${item.title}${attention ? `, ${attention}` : ""}${unseen ? ", 新" : ""}`}
      onClick={onSelect}
      onContextMenu={(event) => {
        const ref = inboxItemRef(item);
        const items: ContextMenuEntry[] = [
          { label: "查看详情", icon: <Eye strokeWidth={1.75} />, onSelect },
        ];
        if (item.url) {
          items.push(
            { type: "separator" },
            ...buildLinkMenuItems({ href: item.url, label: `${ref} ${item.title}` }),
          );
        }
        items.push(
          { type: "separator" },
          { label: "复制标题与编号", icon: <Copy strokeWidth={1.75} />, onSelect: () => copyText(`${ref} ${item.title}`, "已复制标题与编号") },
          { label: "复制仓库名", icon: <Copy strokeWidth={1.75} />, onSelect: () => copyText(item.repo, "已复制仓库名") },
        );
        openContextMenu(event, { label: "收件箱条目操作", width: 228, items });
      }}
      className={`flex w-full flex-col rounded-md border border-transparent px-2.5 py-2 text-left ${
        active ? "bg-selection text-ink-1" : "text-ink-1 hover:bg-fill"
      }`}
    >
      <span className="flex min-w-0 items-center gap-2">
        <span className="flex min-w-0 flex-1 items-center gap-1.5">
          <SourceMark source={item.provider} />
          <status.Icon className={`size-3 shrink-0 ${status.className}`} strokeWidth={1.75} />
          <span className="min-w-0 truncate text-2xs text-ink-3">
            {kindLabel(item.provider, item.kind)} · {inboxItemRef(item)}
            {attention ? ` · ${attention}` : ""}
          </span>
        </span>
        {related > 0 || time || unseen ? (
          <span className="flex shrink-0 items-center gap-1.5">
            {related > 0 ? (
              <span title={`${related} 条相关会话`} className="inline-flex items-center gap-0.5 text-2xs tabular-nums text-accent">
                <MessageMultiple className="size-3" strokeWidth={1.75} />
                {related}
              </span>
            ) : null}
            {time ? <span className="text-2xs tabular-nums text-ink-3">{time}</span> : null}
            {unseen ? <span aria-hidden className="size-1.5 rounded-full bg-accent" /> : null}
          </span>
        ) : null}
      </span>
      <span className="mt-1 line-clamp-1 text-ui font-semibold leading-snug">{item.title}</span>
      <span className="mt-1 flex min-w-0 items-center gap-2">
        <span className="min-w-0 flex-1 truncate text-2xs text-ink-3">{item.repo}</span>
        <LabelChips item={item} />
      </span>
    </button>
  );
}

export function NotConnected({ source }: { source: InboxProvider }) {
  const name = source === "github" ? "GitHub" : "GitLab";
  return (
    <div className="flex flex-col items-center gap-3 px-6 py-16 text-center">
      <span className="grid size-12 place-items-center rounded-2xl bg-fill">
        <span className="scale-[1.6]"><SourceMark source={source} /></span>
      </span>
      <div>
        <p className="text-ui font-medium text-ink-1">尚未连接 {name}</p>
        <p className="mt-1 max-w-64 text-xs leading-relaxed text-ink-3">
          {source === "github"
            ? "在终端用 gh auth login 登录后即可在此查看 Pull Request 与 Issue。"
            : "在设置里填写实例地址和 Access Token 后即可在此查看合并请求与待办。"}
        </p>
      </div>
      <button
        type="button"
        onClick={() => useWorkspace.getState().set({ panel: "settings", settingsPage: "inbox" })}
        className="h-7 rounded-md bg-ink-1 px-3 text-xs font-medium text-background-base hover:bg-ink-1/70"
      >
        打开连接设置
      </button>
    </div>
  );
}
