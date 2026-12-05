import { dingtalkInbox, dingtalkStatus, dingtalkTaskFinish, dingtalkTaskPrepare, type DingtalkRecord } from "../../../lib/dingtalk";
import { messagePlainText, type PiMessage, type RpcSessionState } from "../../../lib/protocol";
import { connectionCwd, connectionOwningSession, connectionSnapshot, request, subscribeSessionEvents } from "../../../lib/rpc";
import { sendPrompt } from "../../../lib/rpc-session";
import { workspaceTabs } from "../../shell/use-workspace-tabs";
import { taskInScope } from "./development";
import { parseDraft } from "./draft";
import { attachTaskRoots, rootsAttached, sameRoots, taskParts, taskRoots } from "./taskWorkspace";
import { armContext } from "../../channels/channelContext";

export async function developRequest(record: DingtalkRecord, timeoutSecs: number): Promise<DingtalkRecord> {
  const run = record.draftRun;
  if (!run || !record.ownerProfile) throw new Error("找不到这次需求所属的账号或处理轮次");
  const { cwd, sessionPath: file } = await dingtalkTaskPrepare(record.id, run);
  if (cwd !== record.cwd) throw new Error("开发会话与群绑定的项目不一致");
  const roots = taskRoots(record);
  const id = connectionOwningSession(file) || await workspaceTabs.openBackground(cwd, { sessionPath: file });
  const ownsSession = () => connectionCwd(id) === cwd && connectionOwningSession(file) === id && connectionSnapshot(id)?.state?.sessionFile === file;
  const state = await request<RpcSessionState>({ type: "get_state" }, 15_000, id);
  if (!ownsSession() || state.sessionFile !== file || state.isStreaming || state.messageCount !== 0) {
    throw new Error("这条需求的开发会话已有活动或已切换，请在 Orbit 中查看");
  }
  await attachTaskRoots(id, roots);
  const ready = () => ownsSession() && rootsAttached(id, roots) && sameRoots(taskRoots(record), roots);
  const liveBinding = async () => {
    const [rows, status] = await Promise.all([dingtalkInbox(), dingtalkStatus()]);
    const live = rows.find(row => row.id === record.id);
    const binding = status.config.bindings.find(item => item.id === record.bindingId);
    if (!ready() || !status.config.enabled || !live || !binding || live.status !== "running" || !live.orbitOnly || live.draftRun !== run || live.taskSession?.sessionPath !== file ||
        live.ownerProfile !== record.ownerProfile || live.bindingId !== record.bindingId || live.cwd !== record.cwd || !taskInScope(live, status) ||
        (binding.allowedSenders?.length && !binding.allowedSenders.includes(live.senderId))) throw new Error("开发会话或群绑定已变更");
    return { binding, config: status.config };
  };
  const { binding, config } = await liveBinding();
  const { systemPrompt, message, skillPaths } = await taskParts(record, binding, config, roots);
  if (binding.includeGitlab) await liveBinding(); // Optional repo lookup may take time, especially off the intranet.
  // 规范进系统提示，用户消息只有需求；装不上就不开工。
  if (!(await armContext(id, systemPrompt))) throw new Error("开发回合的规范没有装进系统提示，已停止这次开发");
  let unsubscribe = () => {};
  let timer: ReturnType<typeof setTimeout> | undefined;
  const reads = new Set<string>();
  try {
    const output = await new Promise<string>((resolve, reject) => {
      let last: PiMessage | undefined;
      unsubscribe = subscribeSessionEvents(id, ({ sessionFile, event }) => {
        if (sessionFile !== file) return;
        // 开工前读没读群勾选的技能：看它实际 read 了哪些文件，不看提示词里写了什么。
        if (event.type === "tool_execution_start" && event.toolName === "read" && typeof event.args?.path === "string") reads.add(event.args.path.replace(/^@/, "").replace(/^\.\//, ""));
        if (event.type === "message_end" && event.message?.role === "assistant") last = event.message;
        if (event.type === "agent_settled") {
          if (event.aborted || last?.stopReason !== "stop") reject(new Error(last?.errorMessage || "本轮开发未完成，请查看开发会话"));
          else resolve(messagePlainText(last));
        }
      });
      timer = setTimeout(() => reject(new Error("等待开发结果超时，可打开原会话查看进度")), timeoutSecs * 1000);
      void sendPrompt({ type: "prompt", message }, id, false, () => {
        if (!ready()) throw new Error("开发会话或项目目录已变更");
      }).then(result => {
        if (result?.disposition && result.disposition !== "started") reject(new Error("开发会话未开始本轮任务"));
      }, reject);
    });
    if (!ready()) throw new Error("开发会话或项目目录已变更");
    const result = parseDraft(output, true);
    if (result.action !== "answer" || result.warnings.length || !result.body || result.confidence == null) {
      throw new Error([result.body, ...result.warnings].filter(Boolean).join("\n") || "请在开发会话中查看处理结果");
    }
    const unread = skillPaths.filter((path) => !reads.has(path));
    const skillNotes = skillPaths.length
      ? [unread.length ? `开发会话没有读取技能：${unread.map((path) => path.split("/").at(-2) ?? path).join("、")}` : `开发会话读取了全部 ${skillPaths.length} 个技能`]
      : [];
    return await dingtalkTaskFinish(record.id, run, file, result.body, result.confidence, result.basis, skillNotes);
  } finally {
    unsubscribe();
    clearTimeout(timer);
  }
}
