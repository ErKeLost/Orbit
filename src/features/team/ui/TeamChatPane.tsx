import { memo, useEffect, useMemo, useRef, useState } from "react";
import { Folder, Monitor, PanelRight, UserPlus } from "lucide-react";
import { Markdown } from "../../../components/Markdown";
import { useWorkspace } from "../../../lib/store";
import { useShell } from "../../shell/shellStore";
import type { TeamMember, TeamRoom, TeamTimelineEntry } from "../model/types";
import { apiTeamRoomUpdate } from "../model/types";
import { loadTeamRoomDetail, sendTeamUserMessage } from "../teamRuntime";
import { useTeamStore } from "../teamStore";
import { AgentAvatarStack, AgentFace } from "./AgentFace";
import { TeamComposer } from "./TeamComposer";
import { TeamProcessBar } from "./TeamProcessBar";
import { TeamTurnCards } from "./TeamTurnCards";

const EMPTY_TIMELINE: readonly TeamTimelineEntry[] = [];

function formatClockTime(epochMs: number): string {
  const date = new Date(epochMs);
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

function compactHomePath(cwd: string, homeDir: string): string {
  if (!cwd) return "~";
  const normCwd = cwd.replace(/\\/g, "/");
  const normHome = homeDir.replace(/\\/g, "/");
  if (normHome && normCwd.toLowerCase().startsWith(normHome.toLowerCase())) {
    const rest = normCwd.slice(normHome.length);
    return `~${rest || "/"}`;
  }
  return normCwd;
}

export const TeamChatPane = memo(function TeamChatPane({
  roomId,
  visible = true,
}: {
  roomId: string;
  visible?: boolean;
}) {
  const room = useTeamStore((s) => s.rooms.find((r) => r.id === roomId));
  const members = useTeamStore((s) => s.members);
  const tasks = useTeamStore((s) => s.tasks);
  const timeline = useTeamStore((s) => s.timelines[roomId]);
  const homeDir = useWorkspace((s) => s.homeDir);
  const inspectorOpen = useShell((s) => s.inspectorOpen);
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const [editingTitle, setEditingTitle] = useState(false);
  const [draftTitle, setDraftTitle] = useState("");

  useEffect(() => {
    void loadTeamRoomDetail(roomId).catch(() => {});
  }, [roomId]);

  const entries = timeline ?? EMPTY_TIMELINE;
  const lastEntryText = entries.at(-1)?.text;

  // Auto-scroll to bottom on new timeline messages while near the bottom.
  useEffect(() => {
    if (!visible) return;
    const el = scrollerRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (distance < 240) {
      el.scrollTop = el.scrollHeight;
    }
  }, [entries.length, lastEntryText, visible]);

  const { mainEntries, cardsByTurn } = useMemo(() => {
    const attached = new Map<string, TeamTimelineEntry[]>();
    const main: TeamTimelineEntry[] = [];
    for (const row of entries) {
      const isCard =
        row.kind === "task_draft" ||
        row.kind === "task_card" ||
        row.kind === "artifact_card";
      if (isCard && row.turnMessageId) {
        const bucket = attached.get(row.turnMessageId) ?? [];
        bucket.push(row);
        attached.set(row.turnMessageId, bucket);
      } else {
        main.push(row);
      }
    }
    return { mainEntries: main, cardsByTurn: attached };
  }, [entries]);

  if (!room) {
    return (
      <div className="flex h-full flex-1 items-center justify-center bg-[var(--team-canvas)] text-xs text-[var(--team-faint)]">
        正在加载团队空间…
      </div>
    );
  }

  const roomMembers = room.participants
    .map((p) => members.find((m) => m.id === p.memberId))
    .filter((m): m is TeamMember => Boolean(m));

  const memberById = new Map(members.map((m) => [m.id, m]));
  const displayPath = compactHomePath(room.projectCwd, homeDir);
  const hostBadge =
    typeof navigator !== "undefined" && /mac/i.test(navigator.platform)
      ? "mac-local"
      : "local-host";

  const saveRoomTitle = async () => {
    setEditingTitle(false);
    const next = draftTitle.trim();
    if (!next || next === room.name) return;
    const updated = await apiTeamRoomUpdate({ roomId: room.id, name: next }).catch(() => null);
    if (updated) useTeamStore.getState().upsertRoomLocal(updated);
  };

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col bg-[var(--team-canvas)] text-[var(--team-ink)]">
      {/* 顶部瑞士风群聊栏 (1:1 复刻: eta | ~/Developer/eta | mac-studio) */}
      <header className="flex h-11 shrink-0 items-center justify-between gap-3 border-b border-[var(--team-border)] bg-[var(--team-canvas)] px-5">
        <div className="flex min-w-0 items-center gap-2.5">
          {editingTitle && room.kind !== "captain" ? (
            <input
              autoFocus
              value={draftTitle}
              onChange={(e) => setDraftTitle(e.target.value)}
              onBlur={() => void saveRoomTitle()}
              onKeyDown={(e) => {
                if (e.key === "Enter") void saveRoomTitle();
                if (e.key === "Escape") setEditingTitle(false);
              }}
              className="h-7 rounded-[6px] border border-[var(--team-border-strong)] bg-transparent px-2 text-[14.5px] font-semibold text-[var(--team-ink)] outline-none"
            />
          ) : (
            <button
              type="button"
              onDoubleClick={() => {
                if (room.kind === "captain") return;
                setDraftTitle(room.name);
                setEditingTitle(true);
              }}
              title={room.kind === "group" ? "双击重命名团队群聊" : undefined}
              className="truncate text-[15px] font-semibold tracking-tight text-[var(--team-ink)]"
            >
              {room.name}
            </button>
          )}

          <span className="inline-flex max-w-[260px] items-center gap-1.5 truncate rounded-[6px] bg-[var(--team-chip)] px-2 py-0.5 font-mono text-[11.5px] text-[var(--team-muted)]">
            <Folder className="size-3 shrink-0 opacity-75" />
            <span className="truncate">{displayPath}</span>
          </span>

          <span className="hidden items-center gap-1.5 rounded-[6px] bg-[var(--team-chip)] px-2 py-0.5 font-mono text-[11.5px] text-[var(--team-muted)] sm:inline-flex">
            <Monitor className="size-3 shrink-0 opacity-75" />
            <span>{hostBadge}</span>
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <AgentAvatarStack seeds={roomMembers.map((m) => m.avatarSeed)} size={20} max={4} />
          {room.kind === "group" ? (
            <button
              type="button"
              onClick={() =>
                useTeamStore.getState().setInviteModal({ open: true, roomId: room.id })
              }
              className="inline-flex h-7 items-center gap-1 rounded-[6px] border border-[var(--team-border)] px-2 text-[12px] text-[var(--team-muted)] transition-colors hover:border-[var(--team-border-strong)] hover:text-[var(--team-ink)]"
            >
              <UserPlus className="size-3.5" />
              <span className="hidden md:inline">成员</span>
            </button>
          ) : null}
          <button
            type="button"
            title="切换右侧团队成员与任务栏"
            onClick={() => {
              const shell = useShell.getState();
              if (shell.inspectorOpen && shell.inspectorTab === "members") {
                shell.closeWorkbenchPanel("inspector");
              } else {
                shell.openWorkbenchPanel("inspector", { inspectorTab: "members" });
              }
            }}
            className={`grid size-7 place-items-center rounded-[6px] border transition-colors ${
              inspectorOpen
                ? "border-[var(--team-border-strong)] bg-[var(--team-selected)] text-[var(--team-ink)]"
                : "border-transparent text-[var(--team-muted)] hover:bg-[var(--team-hover)] hover:text-[var(--team-ink)]"
            }`}
          >
            <PanelRight className="size-3.5" />
          </button>
        </div>
      </header>

      {/* 中部共享对话时间线 */}
      <div
        ref={scrollerRef}
        className="min-h-0 flex-1 overflow-y-auto overscroll-none px-5 py-6"
      >
        <div className="mx-auto flex w-full max-w-4xl flex-col gap-6">
          {mainEntries.length === 0 ? (
            <EmptyTeamRoomWelcome room={room} members={roomMembers} />
          ) : (
            mainEntries.map((entry) => {
              if (entry.kind === "system") {
                return (
                  <div
                    key={entry.id}
                    className="flex items-center justify-center py-1 text-center text-[12px] text-[var(--team-faint)]"
                  >
                    <span className="rounded-full bg-[var(--team-sidebar)] px-3 py-1 border border-[var(--team-border)]">
                      {entry.text}
                    </span>
                  </div>
                );
              }

              if (entry.authorKind === "user") {
                return (
                  <div key={entry.id} className="flex flex-col items-end">
                    <div className="max-w-[76%] rounded-[12px] bg-[var(--team-user-bubble)] px-4 py-2.5 text-[14px] leading-relaxed text-[var(--team-ink)]">
                      <p className="whitespace-pre-wrap break-words">{entry.text}</p>
                    </div>
                  </div>
                );
              }

              // Stand-alone cards without a parent turnMessageId
              if (
                entry.kind === "task_draft" ||
                entry.kind === "task_card" ||
                entry.kind === "artifact_card"
              ) {
                return (
                  <TeamTurnCards
                    key={entry.id}
                    roomId={room.id}
                    projectCwd={room.projectCwd}
                    cards={[entry]}
                    members={members}
                    tasks={tasks}
                  />
                );
              }

              // Member reply or agent-to-agent `@mention` row
              const author = entry.memberId ? memberById.get(entry.memberId) : undefined;
              const isSteward = Boolean(author && room.stewardMemberId === author.id);
              const streaming = entry.status === "working" || entry.status === "queued";
              const attachedCards = cardsByTurn.get(entry.id) ?? [];

              return (
                <article key={entry.id} className="flex flex-col gap-2">
                  {/* 署名头：头像 + 成员名 + 主理人标签 + 时间戳 */}
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <AgentFace
                        seed={author?.avatarSeed ?? entry.memberId ?? "agent"}
                        size={22}
                        working={streaming}
                      />
                      <span className="text-[13.5px] font-semibold text-[var(--team-ink)]">
                        {author?.name ?? "成员"}
                      </span>
                      {isSteward ? (
                        <span className="rounded-[4px] bg-[var(--team-chip)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--team-muted)]">
                          主理人
                        </span>
                      ) : null}
                      {entry.kind === "mention" && entry.mentions.length > 0 ? (
                        <span className="text-[11.5px] text-[var(--team-blue)]">
                          → @{entry.mentions.map((id) => memberById.get(id)?.name ?? id).join(" @")}
                        </span>
                      ) : null}
                    </div>
                    <span className="team-tabular text-[11.5px] text-[var(--team-faint)]">
                      {formatClockTime(entry.createdAt)}
                    </span>
                  </div>

                  {/* 过程折叠条 + 日志入口 */}
                  <div className="pl-0.5">
                    <TeamProcessBar
                      status={entry.status}
                      summary={entry.data.processSummary}
                      onOpenLog={
                        entry.memberId
                          ? () =>
                              useTeamStore.getState().setInspectTarget({
                                roomId: room.id,
                                memberId: entry.memberId,
                              })
                          : undefined
                      }
                    />

                    {/* 回答正文 */}
                    {entry.text.trim() ? (
                      <div className="text-[14px] leading-[1.68] text-[var(--team-ink-secondary)]">
                        <Markdown content={entry.text} animated={streaming} />
                      </div>
                    ) : streaming ? (
                      <div className="py-1 text-[13px] text-[var(--team-faint)]">
                        正在组织思考…
                      </div>
                    ) : null}

                    {/* 消息下方三联交互卡片 (产物卡 / 任务卡 / 草案卡) */}
                    {attachedCards.length > 0 ? (
                      <TeamTurnCards
                        roomId={room.id}
                        projectCwd={room.projectCwd}
                        cards={attachedCards}
                        members={members}
                        tasks={tasks}
                      />
                    ) : null}
                  </div>
                </article>
              );
            })
          )}
        </div>
      </div>

      {/* 底部瑞士风输入框 */}
      <TeamComposer room={room} members={members} />
    </div>
  );
});

function EmptyTeamRoomWelcome({
  room,
  members,
}: {
  room: TeamRoom;
  members: readonly TeamMember[];
}) {
  const steward = members.find((m) => m.id === room.stewardMemberId) ?? members[0];
  const starters =
    room.kind === "captain"
      ? [
          "巡检当前所有团队群聊的待审任务与阻塞项，给出处理建议",
          "检查当前仓库的最近提交与开放事项，整理一份简报",
        ]
      : [
          "先梳理一下当前仓库的结构与未提交改动，拆解下一步开发任务",
          "帮我检查最近的代码变更，起草并行修复与测试任务交由队友执行",
        ];

  return (
    <div className="my-8 rounded-[12px] border border-[var(--team-border)] bg-[var(--team-sidebar)] p-6">
      <div className="flex flex-wrap items-center gap-3">
        <AgentAvatarStack seeds={members.map((m) => m.avatarSeed)} size={28} max={5} />
        <div>
          <h2 className="text-[15px] font-semibold text-[var(--team-ink)]">
            {room.kind === "captain" ? "Captain 全局巡检控制台" : `${room.name} · 团队协同作战室`}
          </h2>
          <p className="mt-0.5 text-[12.5px] text-[var(--team-muted)]">
            {room.kind === "captain"
              ? "统管跨群待办、盯守 PR 与归档闭环任务。"
              : `当前共 ${members.length} 位 Pi 成员驻留${steward ? `，默认由 ${steward.name}（群主理人）接待统筹` : ""}。直接发话唤醒主理人，或输入 @ 点名专职成员。`}
          </p>
        </div>
      </div>

      <div className="mt-4 flex flex-wrap gap-2">
        {starters.map((prompt) => (
          <button
            key={prompt}
            type="button"
            onClick={() => void sendTeamUserMessage({ roomId: room.id, text: prompt })}
            className="rounded-[8px] border border-[var(--team-border)] bg-[var(--team-canvas)] px-3 py-1.5 text-left text-[12.5px] text-[var(--team-ink-secondary)] transition-colors hover:border-[var(--team-border-strong)] hover:text-[var(--team-ink)]"
          >
            {prompt}
          </button>
        ))}
      </div>
    </div>
  );
}
