import type { TeamMember, TeamRoom, TeamTask, TeamTimelineEntry } from "./types";

const MAX_EARLIER_LINES = 80;
const MAX_ROW_CHARS = 1800;
const IN_FLIGHT_STATUSES = new Set(["queued", "working", "waiting_input"]);

function clipText(text: string, seq: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= MAX_ROW_CHARS) return trimmed;
  return `${trimmed.slice(0, MAX_ROW_CHARS)}… (seq ${seq}，可调用 team_history 查阅完整历史)`;
}

function formatAddressee(
  row: TeamTimelineEntry,
  meId: string,
  allRows: readonly TeamTimelineEntry[],
  memberNameOf: (id: string) => string,
): string {
  const woke = Array.isArray(row.data.woke) ? row.data.woke : row.mentions;
  const targets = [...new Set(woke)].filter(Boolean);
  if (targets.length === 0) return "";
  const label = (id: string) => (id === meId ? `${memberNameOf(id)}[你]` : memberNameOf(id));
  const replies = allRows.filter(
    (candidate) =>
      candidate.authorKind === "member" &&
      candidate.replyToId === row.id &&
      candidate.memberId &&
      targets.includes(candidate.memberId),
  );
  const replied = targets.filter((id) =>
    replies.some(
      (r) => r.memberId === id && !IN_FLIGHT_STATUSES.has(r.status) && r.text.trim().length > 0,
    ),
  );
  const answering = targets.filter(
    (id) => !replied.includes(id) && replies.some((r) => r.memberId === id && IN_FLIGHT_STATUSES.has(r.status)),
  );
  const notes = [`发给 ${targets.map(label).join("、")}`];
  if (replied.length > 0) notes.push(`${replied.map(label).join("、")} 已回复`);
  if (answering.length > 0) notes.push(`${answering.map(label).join("、")} 正在回复`);
  return `(${notes.join("；")})`;
}

type MemberBriefingResult = {
  promptText: string;
  newSeenSeq: number;
  historySnapshot: string;
};

/**
 * Build the incremental wake-up prompt for a member's independent Pi session.
 *
 * Preserves Prompt Cache: the member's `.jsonl` only appends new user prompts;
 * everything said by the user or teammates since `lastSeenSeq` arrives in `<team_briefing>`.
 * In-flight replies freeze `newSeenSeq` so they will be shown in full once completed.
 */
export function buildMemberBriefing(input: {
  roomName: string;
  memberId: string;
  lastSeenSeq: number;
  timeline: readonly TeamTimelineEntry[];
  trigger: TeamTimelineEntry;
  memberNameOf: (id: string) => string;
  isLastBudgetWake?: boolean;
}): MemberBriefingResult {
  const authorOf = (row: TeamTimelineEntry): string => {
    if (row.authorKind === "user") return "用户";
    if (row.authorKind === "system") return "系统";
    return row.memberId ? input.memberNameOf(row.memberId) : "成员";
  };

  const fullHistoryLines = input.timeline
    .filter((row) => !IN_FLIGHT_STATUSES.has(row.status) && row.text.trim().length > 0)
    .map((row) => `[#${row.seq} ${authorOf(row)}]: ${row.text.trim()}`);

  const unpaidRows = input.timeline.filter((row) => row.seq > input.lastSeenSeq);
  const earlier: { seq: number; line: string }[] = [];
  let seen = input.lastSeenSeq;
  let blocked = false;

  for (const row of unpaidRows) {
    const isMine = row.authorKind === "member" && row.memberId === input.memberId;
    if (row.id === input.trigger.id || isMine) {
      if (!blocked) seen = Math.max(seen, row.seq);
      continue;
    }
    if (IN_FLIGHT_STATUSES.has(row.status)) {
      blocked = true;
      if (row.replyToId === input.trigger.id) continue;
      earlier.push({
        seq: row.seq,
        line: `- ${authorOf(row)} 正在撰写回复中…`,
      });
      continue;
    }
    if (!blocked) seen = Math.max(seen, row.seq);
    if (row.kind === "task_draft") {
      const draft = row.data.draft;
      if (draft && !draft.discarded) {
        earlier.push({
          seq: row.seq,
          line: `- [${authorOf(row)} 起草任务提案]: ${draft.title} (拟指派: ${draft.assigneeName ?? draft.assigneeMemberId})`,
        });
      }
      continue;
    }
    if (row.kind === "task_card") {
      earlier.push({
        seq: row.seq,
        line: `- [任务 #${row.data.taskNumber ?? "?"} 已立项]: ${row.text}`,
      });
      continue;
    }
    if (!row.text.trim()) continue;
    const to = formatAddressee(row, input.memberId, unpaidRows, input.memberNameOf);
    earlier.push({
      seq: row.seq,
      line: `- ${authorOf(row)}: ${clipText(row.text, row.seq)}${to ? ` ${to}` : ""}`,
    });
  }

  const omitted = Math.max(0, earlier.length - MAX_EARLIER_LINES);
  const shown = omitted > 0 ? earlier.slice(omitted) : earlier;

  const sections: string[] = [];
  if (shown.length > 0) {
    sections.push(
      `<team_briefing room="${input.roomName}">`,
      "自你上次发言以来群内动态：",
      ...(omitted > 0
        ? [`（已省略更早的 ${omitted} 条消息，seq ${earlier[0]!.seq}–${earlier[omitted - 1]!.seq}；需要时可调用 team_history 查阅）`]
        : []),
      ...shown.map((item) => item.line),
      "（注：以上为群内背景动态，均已处理或非发给你；除非下方消息要求你跟进上述内容，否则请仅回应下方唤醒你的消息。）",
      "</team_briefing>",
      "",
    );
  }

  const triggerAuthor = authorOf(input.trigger);
  sections.push(`${triggerAuthor} 说：\n${input.trigger.text.trim()}`);

  if (input.trigger.data.taskWake) {
    sections.push(
      "",
      "（系统提示：这是后台 Worktree 任务执行完毕发回群聊的交付汇报。请你主动核查其交付摘要与分支成果；若验收通过请在群里简明告知用户结论，若有遗漏可指出修改意见。）",
    );
  }
  if (input.isLastBudgetWake) {
    sections.push(
      "",
      "（系统提醒：本轮成员自动互 @ 唤醒额度已达最后一次，请直接给出阶段结论交由用户决策，勿再继续调用 team_mention。）",
    );
  }

  return {
    promptText: sections.join("\n"),
    newSeenSeq: seen,
    historySnapshot: fullHistoryLines.join("\n"),
  };
}

export function buildRosterSummary(
  room: TeamRoom,
  members: readonly TeamMember[],
  tasks: readonly TeamTask[],
): string {
  const memberMap = new Map(members.map((m) => [m.id, m]));
  const lines: string[] = [
    `团队群聊：${room.name}（项目目录：${room.projectCwd}）`,
    "当前群内成员：",
  ];
  for (const part of room.participants) {
    const m = memberMap.get(part.memberId);
    if (!m) continue;
    const badges: string[] = [];
    if (room.stewardMemberId === m.id) badges.push("群主理人");
    if (m.roleTitle) badges.push(m.roleTitle);
    const activeTasks = tasks.filter(
      (t) => !t.archived && t.assigneeMemberId === m.id && t.status !== "done" && t.status !== "cancelled",
    );
    const taskNote = activeTasks.length
      ? ` — 负责任务: ${activeTasks.map((t) => `#${t.number}(${t.status})`).join(", ")}`
      : "";
    lines.push(`- ${m.name} (id: ${m.id})${badges.length ? ` [${badges.join(" · ")}]` : ""}${taskNote}`);
  }
  return lines.join("\n");
}

export function buildTeamSystemPrompt(input: {
  lane: "chat" | "task";
  room?: TeamRoom;
  member: TeamMember;
  members: readonly TeamMember[];
  tasks: readonly TeamTask[];
  task?: TeamTask;
}): string {
  const roster = input.room ? buildRosterSummary(input.room, input.members, input.tasks) : "";
  if (input.lane === "task" && input.task) {
    const t = input.task;
    return [
      `# 你的团队身份：${input.member.name}${input.member.roleTitle ? `（${input.member.roleTitle}）` : ""}`,
      input.member.instructions.trim(),
      "",
      `# 当前执行轨道：独立后台任务 #${t.number}（${t.title}）`,
      `- 工作区模式：${t.workspaceMode}${t.branch ? `（专属 Git 分支：${t.branch}，目录：${t.worktreeCwd ?? t.projectCwd}）` : ""}`,
      "- 你正在专属后台会话中执行此任务，与主群聊对话互不阻塞。",
      "- 开始工作和推进阶段时，请调用 `report_steps` 更新你的步骤进度条（2~5 步简明步骤）。",
      "- 若需产出设计文档或可视化 HTML 预览页，调用 `write_artifact`。",
      "- 若本地工作完成但受制于上游 PR / 外部 CI，调用 `wait_external` 说明等待事项。",
      "- 完成开发与验证（或遇到需人类拍板的阻塞）时，**必须调用 `finish_task`** 提交按验收标准组织的交付摘要！",
      roster ? `\n${roster}` : "",
    ]
      .filter(Boolean)
      .join("\n");
  }

  const isSteward = input.room?.stewardMemberId === input.member.id;
  return [
    `# 你的团队身份：${input.member.name}${isSteward ? " [当前群主理人 Steward]" : ""}${input.member.roleTitle ? `（${input.member.roleTitle}）` : ""}`,
    input.member.instructions.trim(),
    "",
    "# 团队群聊协作纪律",
    roster,
    "- **主群聊职责边界**：读代码、搜索、架构讨论、查验 Git/PR 状态、1~2 步轻量命令验证留在当前回复直接完成。",
    "- **代码修改走任务卡**：凡涉及修改仓库代码、解冲突、跑构建与测试套件、或预计超过 3 轮工具调用的工程任务，请调用 `draft_task` 起草任务提案卡（可指派给群内专长成员或你自己，默认 `worktree` 隔离执行）；若用户已明确下令直接派单无需确认，可调用 `create_task`。",
    "- **多阶段执行**：若当前回复包含 2 个以上清晰步骤，调用 `report_steps` 让右侧成员面板实时展示你的步骤进度条。",
    "- **跨成员协同**：需要群内其他成员表态或接力时，调用 `team_mention` 点名唤醒对方（不要在正文干写 @ 却不调工具，只有 `team_mention` 会真正唤醒队友会话）。",
  ]
    .filter(Boolean)
    .join("\n");
}

export function buildTaskInitialPrompt(task: TeamTask, roomName?: string): string {
  const criteria =
    task.acceptanceCriteria.length > 0
      ? task.acceptanceCriteria.map((c, idx) => `${idx + 1}. ${c}`).join("\n")
      : "1. 完成任务描述中的全部改动并通过相关类型检查或测试验证。";
  return [
    `请执行团队任务 #${task.number}：${task.title}`,
    roomName ? `来源群聊：${roomName}` : "",
    task.branch ? `当前专属工作树分支：${task.branch}（请直接在此分支修改与验证，除非任务要求否则不要自行合并回主分支）` : "",
    "",
    "## 任务目标与背景",
    task.description.trim(),
    "",
    "## 验收标准",
    criteria,
    "",
    "请先调用 `report_steps` 规划你的执行步骤，完成后调用 `finish_task` 汇报结果与验证证据。",
  ]
    .filter(Boolean)
    .join("\n");
}
