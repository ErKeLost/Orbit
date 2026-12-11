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
      <div className="body-glass flex h-full flex-1 items-center justify-center text-xs text-ink-3">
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
    <div
      data-chat-pane
      className="body-glass flex h-full min-h-0 min-w-0 flex-1 flex-col text-ink-1"
    >
      {/* 顶部群聊信息栏，复用 Orbit 面板顶栏高度与语义 token */}
      <header className="flex h-10 shrink-0 items-center justify-between gap-3 border-b border-stroke px-4">
        <div className="flex min-w-0 items-center gap-2">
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
              className="h-7 rounded-sm border border-line-strong bg-fill-weak px-2 text-sm font-semibold text-ink-1 outline-none"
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
              className="truncate text-sm font-semibold tracking-tight text-ink-1"
            >
              {room.name}
            </button>
          )}

          <span className="inline-flex h-6 max-w-[260px] items-center gap-1.5 truncate rounded-sm bg-fill px-2 font-mono text-2xs text-ink-2">
            <Folder className="size-3 shrink-0 text-accent" />
            <span className="truncate">{displayPath}</span>
          </span>

          <span className="hidden h-6 items-center gap-1.5 rounded-sm bg-fill px-2 font-mono text-2xs text-ink-2 sm:inline-flex">
            <Monitor className="size-3 shrink-0 opacity-75" />
            <span>{hostBadge}</span>
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <AgentAvatarStack seeds={roomMembers.map((m) => m.avatarSeed)} size={20} max={4} />
          {room.kind === "group" ? (
            <button
              type="button"
              onClick={() =>
                useTeamStore.getState().setInviteModal({ open: true, roomId: room.id })
              }
              className="inline-flex h-7 items-center gap-1 rounded-sm border border-line px-2 text-xs text-ink-2 transition-colors hover:border-line-strong hover:bg-fill-strong hover:text-ink-1"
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
            className={`grid size-7 place-items-center rounded-sm transition-colors ${
              inspectorOpen
                ? "bg-selection text-ink-1"
                : "text-ink-3 hover:bg-fill-strong hover:text-ink-1"
            }`}
          >
            <PanelRight className="size-3.5" />
          </button>
        </div>
      </header>

      {/* 中部共享对话时间线 */}
      <div
        ref={scrollerRef}
        className="min-h-0 flex-1 overflow-y-auto overscroll-none px-4 py-5"
      >
        <div className="mx-auto flex w-full max-w-4xl flex-col gap-5">
          {mainEntries.length === 0 ? (
            <EmptyTeamRoomWelcome room={room} members={roomMembers} />
          ) : (
            mainEntries.map((entry) => {
              if (entry.kind === "system") {
                return (
                  <div
                    key={entry.id}
                    className="flex items-center justify-center py-1 text-center text-xs text-ink-3"
                  >
                    <span className="rounded-full border border-line bg-fill-weak px-3 py-1">
                      {entry.text}
                    </span>
                  </div>
                );
              }

              if (entry.authorKind === "user") {
                return (
                  <div key={entry.id} className="flex flex-col items-end">
                    <div className="user-message-bubble max-w-[min(100%,36rem)] rounded-card border border-line bg-fill-strong px-3.5 py-2 text-sm leading-relaxed text-ink-1">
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
                      <span className="text-ui font-semibold text-ink-1">
                        {author?.name ?? "成员"}
                      </span>
                      {isSteward ? (
                        <span className="rounded-xs bg-fill px-1.5 py-0.5 text-2xs font-medium text-ink-2">
                          主理人
                        </span>
                      ) : null}
                      {entry.kind === "mention" && entry.mentions.length > 0 ? (
                        <span className="text-xs text-accent-ink">
                          → @{entry.mentions.map((id) => memberById.get(id)?.name ?? id).join(" @")}
                        </span>
                      ) : null}
                    </div>
                    <span className="tabular-nums text-2xs text-ink-3">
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
                      <div className="text-sm leading-relaxed text-ink-2">
                        <Markdown content={entry.text} animated={streaming} />
                      </div>
                    ) : streaming ? (
                      <div className="py-1 text-ui text-ink-3">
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

      {/* 底部输入框，复用主会话 Composer 共享原语与 token 体系 */}
      <TeamComposer room={room} members={members} visible={visible} />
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
    <div className="my-8 rounded-card border border-line bg-fill-weak p-5">
      <div className="flex flex-wrap items-center gap-3">
        <AgentAvatarStack seeds={members.map((m) => m.avatarSeed)} size={28} max={5} />
        <div>
          <h2 className="text-sm font-semibold text-ink-1">
            {room.kind === "captain" ? "Captain 全局巡检控制台" : `${room.name} · 团队协同作战室`}
          </h2>
          <p className="mt-0.5 text-xs text-ink-3">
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
            className="rounded-control border border-line bg-surface-card px-3 py-1.5 text-left text-xs text-ink-2 transition-colors hover:border-line-strong hover:text-ink-1"
          >
            {prompt}
          </button>
        ))}
      </div>
    </div>
  );
}
