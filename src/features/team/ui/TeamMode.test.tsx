import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../../../lib/native", () => ({
  invoke: vi.fn(async (cmd: string) => {
    if (cmd === "team_room_get") {
      const state = useTeamStore.getState();
      return {
        room: state.rooms[0],
        timeline: state.timelines[state.rooms[0]!.id] ?? [],
        tasks: state.tasks,
      };
    }
    if (cmd === "list_artifacts") {
      return [
        {
          id: "art-1",
          title: "Eta 概念重设计：瑞士国际主义 × 张小龙减法",
          kind: "html",
          sourceCwd: "/Users/dev/Developer/eta",
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
      ];
    }
    return null;
  }),
  listen: vi.fn(async () => () => {}),
  isDesktop: () => true,
  isTauri: () => true,
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { useTeamStore } from "../teamStore";
import { TeamChatPane } from "./TeamChatPane";
import { TeamInspectModal } from "./TeamInspectModal";
import { TeamMembersPanel } from "./TeamMembersPanel";
import { TeamModals } from "./TeamModals";
import { TeamRailSection } from "./TeamRailSection";
import { TeamArtifactsPanel, TeamTasksPanel } from "./TeamTasksPanel";

let activeUnmount: (() => Promise<void>) | null = null;

async function mount(node: React.ReactNode) {
  const host = document.body.appendChild(document.createElement("div"));
  const queries = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const root = createRoot(host);
  await act(async () => {
    root.render(<QueryClientProvider client={queries}>{node}</QueryClientProvider>);
  });
  const unmount = async () => {
    await act(async () => {
      root.unmount();
    });
    queries.clear();
    host.remove();
  };
  activeUnmount = unmount;
  return { host, unmount };
}

function setInputValue(el: HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

afterEach(async () => {
  if (activeUnmount) {
    await activeUnmount();
    activeUnmount = null;
  }
});

describe("Team Mode Eta-grade UI Surfaces", () => {
  it("renders the War Room timeline, 3-card inline grid, dynamic @ routing, Members telemetry, Tasks, Artifacts, and Captain rail", async () => {
    const now = Date.now();
    useTeamStore.setState({
      loaded: true,
      loading: false,
      members: [
        {
          id: "neon",
          name: "Neon",
          roleTitle: "架构与 PR 统筹",
          avatarSeed: "preset:neon",
          avatarHistory: ["preset:neon"],
          instructions: "主理人",
          skills: [],
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "hydrogen",
          name: "Hydrogen",
          roleTitle: "并发执行",
          avatarSeed: "preset:hydrogen",
          avatarHistory: ["preset:hydrogen"],
          instructions: "执行器",
          skills: [],
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "golden-cat",
          name: "金渐层",
          roleTitle: "适配审查",
          avatarSeed: "preset:golden-cat",
          avatarHistory: ["preset:golden-cat"],
          instructions: "审查",
          skills: [],
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "captain",
          name: "Captain",
          roleTitle: "全局巡检总控",
          avatarSeed: "preset:captain",
          avatarHistory: ["preset:captain"],
          instructions: "巡检",
          skills: [],
          systemRole: "captain",
          createdAt: now,
          updatedAt: now,
        },
      ],
      rooms: [
        {
          id: "room-eta",
          projectCwd: "/Users/dev/Developer/eta",
          name: "eta",
          kind: "group",
          stewardMemberId: "neon",
          participants: [
            { memberId: "neon", piSessionPath: "/tmp/neon.jsonl", lastSeenSeq: 5, ctxFraction: 0.42, joinedAt: now },
            { memberId: "hydrogen", piSessionPath: "/tmp/h2.jsonl", lastSeenSeq: 5, ctxFraction: 0.28, joinedAt: now },
            { memberId: "golden-cat", lastSeenSeq: 0, joinedAt: now },
          ],
          wakeSpent: 0,
          readSeq: 5,
          nextSeq: 5,
          pendingDraftCount: 1,
          archived: false,
          createdAt: now,
          updatedAt: now,
        },
      ],
      tasks: [
        {
          id: "task-811",
          number: 811,
          projectCwd: "/Users/dev/Developer/eta",
          roomId: "room-eta",
          title: "解冲突并合并 stacked PR #1322 与 #1323",
          description: "Rebase onto main",
          acceptanceCriteria: [],
          status: "in_progress",
          assigneeMemberId: "hydrogen",
          workspaceMode: "worktree",
          branch: "orbit/task-811",
          steps: [
            { id: "s1", title: "检出分支", status: "completed" },
            { id: "s2", title: "解决冲突", status: "in_progress" },
          ],
          comments: [],
          groupWakesSpent: 0,
          archived: false,
          startedAt: now - 180_000,
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "task-808",
          number: 808,
          projectCwd: "/Users/dev/Developer/eta",
          roomId: "room-eta",
          title: "nsh-directories 0.9",
          description: "Wait upstream",
          acceptanceCriteria: [],
          status: "wait_external",
          assigneeMemberId: "golden-cat",
          workspaceMode: "worktree",
          externalWaitNote: "等待 harmonyos PR #79",
          steps: [],
          comments: [],
          groupWakesSpent: 0,
          archived: false,
          createdAt: now,
          updatedAt: now,
        },
      ],
      captain: {
        enabled: true,
        archivedCount: 23,
        watchedPrCount: 17,
        pendingApprovalCount: 2,
        headline: "巡检正常",
      },
      timelines: {
        "room-eta": [
          {
            id: "u1",
            roomId: "room-eta",
            seq: 1,
            kind: "user",
            authorKind: "user",
            status: "done",
            text: "1302 1309 1314 这些先合并了吧",
            mentions: [],
            data: {},
            createdAt: now,
            updatedAt: now,
          },
          {
            id: "r1",
            roomId: "room-eta",
            seq: 2,
            kind: "reply",
            authorKind: "member",
            memberId: "neon",
            replyToId: "u1",
            status: "done",
            text: "6 个 PR 已 squash 合并进 main；冲突交由 Hydrogen 解冲突并合并。",
            mentions: [],
            data: {
              processSummary: {
                stepCount: 4,
                headline: "已通过 REST / merge-async 合并 6 个 PR",
                durationMs: 35_000,
              },
            },
            createdAt: now,
            updatedAt: now,
          },
          {
            id: "c1",
            roomId: "room-eta",
            seq: 3,
            kind: "artifact_card",
            authorKind: "member",
            memberId: "neon",
            turnMessageId: "r1",
            status: "done",
            text: "Eta 概念重设计：瑞士国际主义 × 张小龙减法",
            mentions: [],
            data: {
              artifact: {
                id: "art-1",
                title: "Eta 概念重设计：瑞士国际主义 × 张小龙减法",
                kind: "html",
                version: 34,
                subtitle: "交互设计稿",
              },
            },
            createdAt: now,
            updatedAt: now,
          },
          {
            id: "c2",
            roomId: "room-eta",
            seq: 4,
            kind: "task_card",
            authorKind: "member",
            memberId: "neon",
            turnMessageId: "r1",
            status: "done",
            text: "解冲突并合并 stacked PR #1322 与 #1323",
            mentions: [],
            data: { taskId: "task-811", taskNumber: 811 },
            createdAt: now,
            updatedAt: now,
          },
          {
            id: "c3",
            roomId: "room-eta",
            seq: 5,
            kind: "task_draft",
            authorKind: "member",
            memberId: "neon",
            turnMessageId: "r1",
            status: "done",
            text: "产物卡片支持 Ctrl/Cmd + 右键浏览器直开",
            mentions: [],
            data: {
              draft: {
                title: "产物卡片支持 Ctrl/Cmd + 右键浏览器直开",
                description: "Add shortcut",
                acceptanceCriteria: [],
                assigneeMemberId: "hydrogen",
                assigneeName: "Hydrogen",
                workspaceMode: "worktree",
              },
            },
            createdAt: now,
            updatedAt: now,
          },
        ],
      },
      liveTelemetry: {
        "room-eta:neon": {
          chatStatus: "working",
          compacting: false,
          tokensPerSec: 54,
          ctxFraction: 0.42,
          steps: [
            { id: "1", title: "读取 PR", status: "completed" },
            { id: "2", title: "合并无冲突项", status: "in_progress" },
            { id: "3", title: "派发冲突任务", status: "pending" },
          ],
          connectionId: null,
          lastActiveAt: now,
        },
      },
    });

    const room = useTeamStore.getState().rooms[0]!;
    const { host } = await mount(
      <div>
        <TeamRailSection />
        <TeamChatPane roomId="room-eta" visible />
        <TeamMembersPanel room={room} />
        <TeamTasksPanel room={room} />
        <TeamArtifactsPanel projectCwd={room.projectCwd} />
        <TeamInspectModal />
        <TeamModals />
      </div>,
    );

    const text = host.textContent ?? "";

    // Left rail Captain patrol & pending badge
    expect(text).toContain("Captain");
    expect(text).toContain("巡检正常");
    expect(text).toContain("刚归档 23 项");
    expect(text).toContain("待处理");

    // Center War Room timeline & 3-column inline card grid
    expect(text).toContain("v34");
    expect(text).toContain("任务 #811");
    expect(text).toContain("待确认");
    expect(text).toContain("确认");
    expect(text).toContain("Neon（群主理人）");
    expect(text).toContain("过程 · 4 步");

    // Right Members Panel 5-metric Swiss cards
    expect(text).toContain("54 t/s");
    expect(text).toContain("后台 1");
    expect(text).toContain("ctx 42%");
    expect(text).toContain("ctx 28%");
    expect(text).toContain("等待外部");
    expect(text).toContain("2 待批");
    expect(text).toContain("邀请成员");

    // Tasks & Artifacts panels
    expect(text).toContain("orbit/task-811");
    expect(text).toContain("Eta 概念重设计：瑞士国际主义 × 张小龙减法");

    // Shared Composer shell & WorkspaceRoots mount inside TeamComposer
    expect(host.querySelector("[data-session-composer] [data-composer-box]")).not.toBeNull();
    expect(host.querySelector("[data-workspace-roots]")).not.toBeNull();

    // Typing `@Hydrogen` dynamically updates the composer wake routing strip & highlight mirror
    const textarea = host.querySelector("textarea") as HTMLTextAreaElement | null;
    expect(textarea).not.toBeNull();
    await act(async () => {
      setInputValue(textarea!, "@Hydrogen 看看冲突解完没");
    });
    expect(host.textContent).toContain("发送后将唤醒");
    expect(host.textContent).toContain("Hydrogen");
    expect(host.querySelector(".composer-highlight .text-mention")?.textContent).toBe("@Hydrogen");

    // Modals & inspect drawer mount cleanly using shared Orbit Modal/GlassBackdrop primitives
    await act(async () => {
      useTeamStore.getState().setInviteModal({ open: true, roomId: room.id });
    });
    expect(document.body.textContent).toContain("管理群聊成员");
    await act(async () => {
      useTeamStore.getState().setInviteModal(null);
      useTeamStore.getState().setInspectTarget({ roomId: room.id, taskId: "task-811" });
    });
    expect(document.body.textContent).toContain("验收通过并结项");
    await act(async () => {
      useTeamStore.getState().setInspectTarget(null);
    });
  });
});
