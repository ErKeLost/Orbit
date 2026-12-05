import { useWorkspace } from "../../../lib/store";
import { connectionCwd, connectionOwningSession, connectionSnapshot, request, sendPrompt } from "../../../lib/rpc";
import { attachTaskRoots, rootsAttached, sameRoots, taskMessage, taskRoots } from "./taskWorkspace";
import type { RpcSessionState } from "../../../lib/protocol";
import type { DingtalkDevTask, DingtalkProjectSession, DingtalkRecord, DingtalkStatusReport } from "../../../lib/dingtalk";
import { linkInboxSession } from "../../inbox/model/inboxLinks";
import { requestOpenInboxItem } from "../../inbox/model/inboxNavigation";

export function isDevelopmentSession(file?: string): file is string {
  return Boolean(file && /(?:^|[/\\])orbit-[a-f0-9]{20}\.jsonl$/.test(file));
}

export function taskInScope(record: DingtalkRecord, status?: DingtalkStatusReport): boolean {
  return Boolean(record.ownerProfile && status?.auth.authenticated && record.ownerProfile === status.auth.ownerProfile &&
    status.config.bindings.some(b => b.enabled && b.id === record.bindingId && b.conversationId === record.conversationId && b.cwd === record.cwd));
}

export function linkDevelopmentSession(task: DingtalkDevTask) {
  const { mr } = task;
  if (!mr) return;
  linkInboxSession({ itemKey: `gitlab:${mr.repo}:pr:${mr.number}`, provider: "gitlab", kind: "pr", ...mr,
    purpose: "development", sessionFile: task.sessionPath, cwd: task.worktree, title: task.branch });
}

export function openTaskMr(task: DingtalkDevTask) {
  if (task.mr) requestOpenInboxItem({ provider: "gitlab", kind: "pr", ...task.mr });
}

// A normal session switch may fall back to an empty session. Use the live Pi
// state before handing any message data to the connection. Reopening a task
// with conversation history only focuses the existing session.
const opening = new Map<string, Promise<void>>();
export function openDevelopmentSession(record: DingtalkRecord, task: DingtalkProjectSession,
  open: (session: { path: string; cwd: string }) => Promise<void>, getStatus: () => DingtalkStatusReport | undefined): Promise<void> {
  const pending = opening.get(task.sessionPath);
  if (pending) return pending;
  const run = async () => {
    const inScope = () => taskInScope(record, getStatus());
    if (!inScope() || task.cwd !== record.cwd) throw new Error("钉钉账号或项目绑定已变更");
    const cwd = task.cwd;
    await open({ cwd, path: task.sessionPath });
    const id = connectionOwningSession(task.sessionPath);
    const owns = () => Boolean(id && connectionOwningSession(task.sessionPath) === id && connectionCwd(id) === cwd && connectionSnapshot(id)?.state?.sessionFile === task.sessionPath);
    if (!id || !owns()) throw new Error("无法定位任务的 Pi 会话");
    const state = await request<RpcSessionState>({ type: "get_state" }, 15_000, id);
    if (state.sessionFile !== task.sessionPath) throw new Error("Pi 未打开选定的开发会话");
    useWorkspace.getState().set({ panel: "chat" });
    if (state.isStreaming || (record.orbitOnly && record.status === "running")) return;
    const roots = taskRoots(record);
    await attachTaskRoots(id, roots);
    if (state.messageCount !== 0) return;
    const binding = getStatus()?.config.bindings.find(item => item.id === record.bindingId);
    if (!binding || !inScope()) throw new Error("群绑定已变更");
    const message = await taskMessage(record, binding, roots);
    await sendPrompt({ type: "prompt", message }, id, false, () => {
      if (!inScope() || !owns() || !sameRoots(roots, taskRoots(record)) || !rootsAttached(id, roots)) throw new Error("任务会话或群绑定已变更");
    });
  };
  const operation = run().finally(() => opening.delete(task.sessionPath));
  opening.set(task.sessionPath, operation);
  return operation;
}

// The destination may mount after the click, or already be on screen.
let pendingRecord = "";
let selectRecord: ((id: string) => void) | undefined;
export function openDingtalkRecord(id: string) {
  pendingRecord = id;
  useWorkspace.getState().set({ panel: "dingtalk" });
  if (selectRecord) { selectRecord(id); pendingRecord = ""; }
}
export function subscribeRecordSelection(select: (id: string) => void) {
  selectRecord = select;
  if (pendingRecord) { select(pendingRecord); pendingRecord = ""; }
  return () => { if (selectRecord === select) selectRecord = undefined; };
}
