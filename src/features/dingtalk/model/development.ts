import { configuredExtraRoots, normalizeProjectPath, sessionPathKey } from "../../../lib/projects";
import { rememberWorktreeProjects } from "../../../lib/worktree-projects";
import { useWorkspace } from "../../../lib/store";
import { connectionCwd, connectionOwningSession, connectionSnapshot, request, sendPrompt } from "../../../lib/rpc";
import { attachTaskRoots, rootsAttached, taskParts, workspaceBelongsTo, workspaceRoots } from "./taskWorkspace";
import { armContext } from "../../channels/channelContext";
import { applySessionProvider } from "../../channels/sessionProvider";
import { updateComposerDraft } from "../../chat/composerDrafts";
import { sessionComposerKey, type ImageAttachment } from "../../chat/composerModel";
import type { RpcSessionState } from "../../../lib/protocol";
import type { DingtalkDevTask, DingtalkPreparedTask, DingtalkRecord, DingtalkStatusReport } from "../../../lib/dingtalk";
import { linkInboxSession } from "../../inbox/model/inboxLinks";
import { requestOpenInboxItem } from "../../inbox/model/inboxNavigation";

/** 钉钉开发会话的文件：旧版按记录哈希命名，现在每个 root 的独立工作树各有一份按 UUID 命名的。 */
export function isDevelopmentSession(file?: string): file is string {
  return Boolean(file && /(?:^|[/\\])orbit-(?:[a-f0-9]{20}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.jsonl$/.test(file));
}

export function taskInScope(record: DingtalkRecord, status?: DingtalkStatusReport): boolean {
  return Boolean(record.ownerProfile && status?.auth.authenticated && record.ownerProfile === status.auth.ownerProfile &&
    status.config.bindings.some(b => b.enabled && b.id === record.bindingId && b.conversationId === record.conversationId && normalizeProjectPath(b.cwd) === normalizeProjectPath(record.cwd)));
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
export function openDevelopmentSession(record: DingtalkRecord, task: DingtalkPreparedTask,
  open: (session: { path: string; cwd: string }) => Promise<void>, getStatus: () => DingtalkStatusReport | undefined): Promise<void> {
  const openKey = sessionPathKey(task.sessionPath);
  const pending = opening.get(openKey);
  if (pending) return pending;
  const run = async () => {
    const inScope = () => taskInScope(record, getStatus());
    if (!inScope() || !workspaceBelongsTo(task.workspaces[0], record.cwd, configuredExtraRoots(record.cwd))) throw new Error("钉钉账号或项目绑定已变更");
    const cwd = task.cwd;
    const cwdKey = normalizeProjectPath(cwd);
    const roots = workspaceRoots(task.workspaces);
    rememberWorktreeProjects(task.workspaces.flatMap(ws => ws.worktree ? [{ cwd: ws.worktree.cwd, project: ws.root }] : []));
    await open({ cwd, path: task.sessionPath });
    const id = connectionOwningSession(task.sessionPath);
    const owns = () => Boolean(id && connectionOwningSession(task.sessionPath) === id && normalizeProjectPath(connectionCwd(id) ?? "") === cwdKey && sessionPathKey(connectionSnapshot(id)?.state?.sessionFile ?? "") === openKey);
    if (!id || !owns()) throw new Error("无法定位任务的 Pi 会话");
    const state = await request<RpcSessionState>({ type: "get_state" }, 15_000, id);
    if (sessionPathKey(state.sessionFile ?? "") !== openKey) throw new Error("Pi 未打开选定的开发会话");
    useWorkspace.getState().set({ panel: "chat" });
    if (state.isStreaming || state.isCompacting || (record.orbitOnly && record.status === "running")) return;
    await attachTaskRoots(id, roots);
    const continuation = !!record.taskOriginId && record.status === "needs_you";
    if (!continuation && state.messageCount !== 0) return;
    const config = getStatus()?.config;
    const binding = config?.bindings.find(item => item.id === record.bindingId);
    if (!binding || !config || !inScope()) throw new Error("群绑定已变更");
    const { systemPrompt, message, images } = await taskParts(record, binding, config, roots, undefined, task.workspaces);
    const model = await applySessionProvider(id, config.sessionProvider, state.model, Boolean(images?.length), config.sessionModel, config.sessionThinkingLevel);
    if (images?.length && model?.input && !model.input.includes("image")) {
      throw new Error("当前开发模型不支持图片输入");
    }
    // 规范进系统提示，用户消息只有需求；装不上就不开工。
    if (!(await armContext(id, systemPrompt))) throw new Error("开发回合的规范没有装进系统提示，已停止这次开发");
    const check = () => {
      if (!inScope() || !owns() || !rootsAttached(id, roots)) throw new Error("任务会话或群绑定已变更");
    };
    if (continuation) {
      check();
      const key = sessionComposerKey(task.sessionPath);
      if (!key) return;
      const attachments: ImageAttachment[] = (images ?? []).map((image, index) => ({
        kind: "image",
        id: crypto.randomUUID(),
        name: `钉钉图片 ${index + 1}`,
        mimeType: image.mimeType,
        blob: new Blob([Uint8Array.from(atob(image.data), char => char.charCodeAt(0))], { type: image.mimeType }),
      }));
      updateComposerDraft(key, (draft) => draft.text || draft.attachments.length ? draft : { text: message, attachments });
      return;
    }
    await sendPrompt({ type: "prompt", message, ...(images?.length && { images }) }, id, false, check);
  };
  const operation = run().finally(() => opening.delete(openKey));
  opening.set(openKey, operation);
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
