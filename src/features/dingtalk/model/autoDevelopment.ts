import { dingtalkInbox, dingtalkStatus, dingtalkTaskFinish, dingtalkTaskPrepare, type DingtalkRecord } from "../../../lib/dingtalk";
import { messagePlainText, type PiMessage, type RpcSessionState } from "../../../lib/protocol";
import { connectionCwd, connectionOwningSession, connectionSnapshot, request, subscribeSessionEvents } from "../../../lib/rpc";
import { sendPrompt } from "../../../lib/rpc-session";
import { workspaceTabs } from "../../shell/use-workspace-tabs";
import { taskInScope } from "./development";
import { parseDraft } from "./draft";
import { attachTaskRoots, rootsAttached, sameRoots, taskMessage, taskRoots } from "./taskWorkspace";

/** The two headers describe delivery only. Pi uses the project's ordinary tools for the task itself. */
const deliveryInstructions = "结束时，第一行写 CONFIDENCE: 0 到 1 的把握值，第二行写 REPLY_ACTION: answer 或 owner_review。空一行后，answer 写给群友的实际结果，owner_review 写给我的受阻原因。只报告你实际核实的范围。";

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
    return binding;
  };
  const binding = await liveBinding();
  const message = `${await taskMessage(record, binding, roots)}\n\n${deliveryInstructions}`;
  if (binding.includeGitlab) await liveBinding(); // Optional repo lookup may take time, especially off the intranet.
  let unsubscribe = () => {};
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const output = await new Promise<string>((resolve, reject) => {
      let last: PiMessage | undefined;
      unsubscribe = subscribeSessionEvents(id, ({ sessionFile, event }) => {
        if (sessionFile !== file) return;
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
    return await dingtalkTaskFinish(record.id, run, file, result.body, result.confidence, result.basis);
  } finally {
    unsubscribe();
    clearTimeout(timer);
  }
}
