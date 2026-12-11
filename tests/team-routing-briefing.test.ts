import { describe, expect, test } from "bun:test";
import { buildAgentAvatarDataUri } from "../src/features/team/model/agent-avatar";
import {
  buildMemberBriefing,
  buildRosterSummary,
  buildTaskInitialPrompt,
  buildTeamSystemPrompt,
} from "../src/features/team/model/briefing";
import {
  extractMentionedMembers,
  GROUP_WAKE_BUDGET,
  judgeWakeBudget,
  resolveNamedMembers,
  routeTeamUserMessage,
  WAKE_BUDGET,
} from "../src/features/team/model/routing";
import type { TeamMember, TeamRoom, TeamTask, TeamTimelineEntry } from "../src/features/team/model/types";

const MEMBERS: TeamMember[] = [
  {
    id: "neon",
    name: "Neon",
    roleTitle: "架构与 PR 统筹",
    avatarSeed: "preset:neon",
    avatarHistory: ["preset:neon"],
    instructions: "主理人",
    skills: [],
    createdAt: 1,
    updatedAt: 1,
  },
  {
    id: "hydrogen",
    name: "Hydrogen",
    roleTitle: "并发执行",
    avatarSeed: "preset:hydrogen",
    avatarHistory: ["preset:hydrogen"],
    instructions: "执行器",
    skills: [],
    createdAt: 1,
    updatedAt: 1,
  },
  {
    id: "golden-cat",
    name: "金渐层",
    roleTitle: "适配审查",
    avatarSeed: "preset:golden-cat",
    avatarHistory: ["preset:golden-cat"],
    instructions: "审查",
    skills: [],
    createdAt: 1,
    updatedAt: 1,
  },
];

describe("team routing & wake budgets", () => {
  test("routes unmentioned message to Steward and @mentioned message to named members", () => {
    const fallback = routeTeamUserMessage({
      kind: "group",
      participantIds: ["neon", "hydrogen", "golden-cat"],
      stewardMemberId: "neon",
      mentionedIds: [],
    });
    expect(fallback).toEqual({
      targets: ["neon"],
      named: [],
      reason: "steward",
    });

    const inline = extractMentionedMembers("请 @Hydrogen 和 @金渐层 并行检查这两个模块", MEMBERS);
    expect(inline).toEqual(["hydrogen", "golden-cat"]);

    const explicit = routeTeamUserMessage({
      kind: "group",
      participantIds: ["neon", "hydrogen", "golden-cat"],
      stewardMemberId: "neon",
      mentionedIds: inline,
    });
    expect(explicit).toEqual({
      targets: ["hydrogen", "golden-cat"],
      named: ["hydrogen", "golden-cat"],
      reason: "mention",
    });
  });

  test("enforces 5-wake agent mention budget and resolves member names case-insensitively", () => {
    expect(WAKE_BUDGET).toBe(5);
    expect(GROUP_WAKE_BUDGET).toBe(3);
    expect(judgeWakeBudget(1)).toBe("wake");
    expect(judgeWakeBudget(5)).toBe("wake_last");
    expect(judgeWakeBudget(6)).toBe("capped");

    const resolved = resolveNamedMembers(["@hydrogen", "金渐层", "unknown"], MEMBERS, "neon");
    expect(resolved).toEqual({
      ids: ["hydrogen", "golden-cat"],
      unknown: ["unknown"],
    });
  });
});

describe("team incremental briefing & prompt cache watermark", () => {
  test("freezes lastSeenSeq watermark before in-flight replies so concurrent turns are never missed", () => {
    const timeline: TeamTimelineEntry[] = [
      {
        id: "m1",
        roomId: "r1",
        seq: 1,
        kind: "user",
        authorKind: "user",
        status: "done",
        text: "1302 1309 这些先合并了吧",
        mentions: [],
        data: { woke: ["neon"] },
        createdAt: 100,
        updatedAt: 100,
      },
      {
        id: "m2",
        roomId: "r1",
        seq: 2,
        kind: "reply",
        authorKind: "member",
        memberId: "neon",
        replyToId: "m1",
        status: "done",
        text: "已合并 6 个 PR，冲突交由 Hydrogen。",
        mentions: [],
        data: {},
        createdAt: 110,
        updatedAt: 110,
      },
      {
        id: "m3",
        roomId: "r1",
        seq: 3,
        kind: "reply",
        authorKind: "member",
        memberId: "golden-cat",
        status: "working", // Still streaming!
        text: "正在核对字体模块…",
        mentions: [],
        data: {},
        createdAt: 120,
        updatedAt: 120,
      },
      {
        id: "m4",
        roomId: "r1",
        seq: 4,
        kind: "mention",
        authorKind: "member",
        memberId: "neon",
        status: "done",
        text: "@Hydrogen 请处理 #1322 冲突",
        mentions: ["hydrogen"],
        data: { woke: ["hydrogen"] },
        createdAt: 130,
        updatedAt: 130,
      },
    ];

    const res = buildMemberBriefing({
      roomName: "eta",
      memberId: "hydrogen",
      lastSeenSeq: 0,
      timeline,
      trigger: timeline[3]!,
      memberNameOf: (id) => MEMBERS.find((m) => m.id === id)?.name ?? id,
      isLastBudgetWake: true,
    });

    // Watermark stops at seq 2 because seq 3 (`golden-cat`) is still `working`!
    expect(res.newSeenSeq).toBe(2);
    expect(res.promptText).toContain("<team_briefing room=\"eta\">");
    expect(res.promptText).toContain("金渐层 正在撰写回复中…");
    expect(res.promptText).toContain("Neon 说：\n@Hydrogen 请处理 #1322 冲突");
    expect(res.promptText).toContain("最后一次");
  });

  test("builds team system prompts, task initial prompt, and deterministic SVG avatars", () => {
    const room: TeamRoom = {
      id: "r1",
      projectCwd: "/repo/eta",
      name: "eta",
      kind: "group",
      stewardMemberId: "neon",
      participants: [
        { memberId: "neon", lastSeenSeq: 2, joinedAt: 1 },
        { memberId: "hydrogen", lastSeenSeq: 0, joinedAt: 1 },
      ],
      wakeSpent: 0,
      readSeq: 2,
      nextSeq: 2,
      pendingDraftCount: 0,
      archived: false,
      createdAt: 1,
      updatedAt: 1,
    };
    const task: TeamTask = {
      id: "t1",
      number: 811,
      projectCwd: "/repo/eta",
      roomId: "r1",
      title: "解冲突并合并 #1322/#1323",
      description: "Rebase onto main",
      acceptanceCriteria: ["编译通过"],
      status: "in_progress",
      assigneeMemberId: "hydrogen",
      workspaceMode: "worktree",
      branch: "orbit/task-811",
      steps: [],
      comments: [],
      groupWakesSpent: 0,
      archived: false,
      createdAt: 1,
      updatedAt: 1,
    };

    expect(buildRosterSummary(room, MEMBERS, [task])).toContain("#811");
    expect(
      buildTeamSystemPrompt({
        lane: "task",
        room,
        member: MEMBERS[1]!,
        members: MEMBERS,
        tasks: [task],
        task,
      }),
    ).toContain("orbit/task-811");
    expect(buildTaskInitialPrompt(task, "eta")).toContain("#811");
    expect(buildAgentAvatarDataUri("preset:neon")).toStartWith("data:image/svg+xml;charset=utf-8,");
    expect(buildAgentAvatarDataUri("preset:neon")).not.toBe(
      buildAgentAvatarDataUri("preset:hydrogen"),
    );
  });
});
