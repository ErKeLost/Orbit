import { expect, test } from "vitest";
import type { DingtalkRecord } from "../../../lib/dingtalk";
import { describeTaskLinks, groupInboxRecords } from "./taskTree";

function rec(overrides: Partial<DingtalkRecord>): DingtalkRecord {
  return {
    id: "r1",
    messageId: "m1",
    conversationId: "cid1",
    title: "研发群",
    sender: "王总",
    text: "原消息",
    quoted: "",
    createdAt: 1000,
    receivedAt: 1000,
    status: "drafted",
    bindingId: "b1",
    cwd: "/repo/app",
    sessionPath: "",
    draft: "草稿",
    confidence: 0.9,
    needsHuman: false,
    reply: "",
    sentAt: null,
    auto: false,
    attempts: 0,
    notes: [],
    error: "",
    ...overrides,
  };
}

test("groupInboxRecords nests subtasks and rollup under their parent and keeps the parent visible when a child matches the filter", () => {
  const parent = rec({ id: "p1", status: "sent", reply: "收到，已拆 2 项", subTaskIds: ["c1", "c2"] });
  const c1 = rec({ id: "c1", parentId: "p1", status: "drafted", text: "修登录超时", taskBranch: "fix/login" });
  const c2 = rec({ id: "c2", parentId: "p1", dependsOnId: "c1", status: "running", text: "补错误提示" });
  const rollup = rec({ id: "roll1", parentId: "p1", status: "drafted", text: "【总汇报】登录与提示", draft: "【多任务总汇报】" });
  const single = rec({ id: "s1", status: "drafted", text: "单独咨询" });

  const all = [parent, c1, c2, rollup, single];
  // Waiting filter only matches c1, rollup, single — NOT parent (sent) or c2 (running).
  const waitingVisible = [c1, rollup, single];
  const entries = groupInboxRecords(all, waitingVisible);

  expect(entries).toHaveLength(2);
  expect(entries[0]).toMatchObject({
    kind: "group",
    group: {
      parent: { id: "p1" },
      done: 1,
      total: 2,
      hasActiveChild: true,
      rollup: { id: "roll1" },
    },
  });
  if (entries[0].kind === "group") {
    expect(entries[0].group.children.map((item) => item.id)).toEqual(["c1", "c2"]);
  }
  expect(entries[1]).toEqual({ kind: "single", record: single });

  expect(describeTaskLinks(c2, all)).toMatchObject({
    parent: { id: "p1" },
    dependsOn: { id: "c1" },
    isRollup: false,
  });
  expect(describeTaskLinks(rollup, all)).toMatchObject({
    parent: { id: "p1" },
    isRollup: true,
  });
  expect(describeTaskLinks(parent, all)).toMatchObject({
    done: 1,
    total: 2,
    rollup: { id: "roll1" },
  });
});
