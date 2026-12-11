import type { DingtalkRecord } from "../../../lib/dingtalk";

export type TaskGroup = {
  parent: DingtalkRecord;
  children: DingtalkRecord[];
  rollup?: DingtalkRecord;
  done: number;
  total: number;
  hasActiveChild: boolean;
};

type InboxEntry =
  | { kind: "single"; record: DingtalkRecord }
  | { kind: "group"; group: TaskGroup };

function isDoneStatus(status: DingtalkRecord["status"]): boolean {
  return status === "drafted" || status === "sent";
}

function isActiveStatus(status: DingtalkRecord["status"]): boolean {
  return status === "queued" || status === "running" || status === "drafted" || status === "needs_you";
}

/**
 * 把「一拆多」父记录、子工作树任务与收口总汇报草稿聚合成树形组。
 * 若筛选器下命中了某个子任务或总汇报，其父任务卡片也会保留在列表中便于整体查看进度。
 */
export function groupInboxRecords(
  records: readonly DingtalkRecord[],
  visible: readonly DingtalkRecord[],
): InboxEntry[] {
  const byId = new Map(records.map((item) => [item.id, item]));
  const visibleIds = new Set(visible.map((item) => item.id));
  const groups = new Map<string, TaskGroup>();
  const attached = new Set<string>();

  for (const record of records) {
    if (!record.subTaskIds?.length) continue;
    const subSet = new Set(record.subTaskIds);
    const children = record.subTaskIds
      .map((id) => byId.get(id))
      .filter((item): item is DingtalkRecord => Boolean(item));
    const rollup = records.find((item) => item.parentId === record.id && !subSet.has(item.id));
    for (const child of children) attached.add(child.id);
    if (rollup) attached.add(rollup.id);
    const done = children.filter((child) => isDoneStatus(child.status)).length;
    const hasActiveChild =
      children.some((child) => isActiveStatus(child.status))
      || Boolean(rollup && isActiveStatus(rollup.status));
    groups.set(record.id, {
      parent: record,
      children,
      rollup,
      done,
      total: record.subTaskIds.length,
      hasActiveChild,
    });
  }

  const result: InboxEntry[] = [];
  for (const record of records) {
    const group = groups.get(record.id);
    if (group) {
      const groupVisible =
        visibleIds.has(record.id)
        || group.children.some((child) => visibleIds.has(child.id))
        || Boolean(group.rollup && visibleIds.has(group.rollup.id));
      if (groupVisible) result.push({ kind: "group", group });
      continue;
    }
    if (attached.has(record.id)) continue;
    if (visibleIds.has(record.id)) result.push({ kind: "single", record });
  }
  return result;
}

/** 给详情页返回当前记录的父子任务、依赖上游与收口总汇报关系。 */
export function describeTaskLinks(record: DingtalkRecord, records: readonly DingtalkRecord[]) {
  const byId = new Map(records.map((item) => [item.id, item]));
  const parent = record.parentId ? byId.get(record.parentId) : undefined;
  const dependsOn = record.dependsOnId ? byId.get(record.dependsOnId) : undefined;
  const subIds = record.subTaskIds ?? [];
  const subSet = new Set(subIds);
  const children = subIds
    .map((id) => byId.get(id))
    .filter((item): item is DingtalkRecord => Boolean(item));
  const rollup = subIds.length
    ? records.find((item) => item.parentId === record.id && !subSet.has(item.id))
    : undefined;
  const isRollup = Boolean(parent && parent.subTaskIds?.length && !parent.subTaskIds.includes(record.id));
  const done = children.filter((child) => isDoneStatus(child.status)).length;
  return { parent, dependsOn, children, rollup, isRollup, done, total: subIds.length };
}
