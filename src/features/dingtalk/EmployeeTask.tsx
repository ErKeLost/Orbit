import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { DINGTALK_INBOX_KEY, DINGTALK_STATUS_KEY, dingtalkEmployee, type DingtalkEmployeeAction, type DingtalkRecord } from "../../lib/dingtalk";
import { useWorkspace } from "../../lib/store";
import { relativeFromNow } from "../../lib/automations";
import { Disclosure, SecondaryButton, TextArea } from "../../shared/ui/controls";
import { toast } from "../../shared/ui/toast";
import { employeeScope } from "./employeeScope";
import { stageLabel } from "./model/employee";

const TRACE_LABEL: Record<string, string> = {
  routed: "路由", stage_done: "阶段完成", wait_confirm: "等确认", wait_input: "等补充", decided: "已处理",
  finished: "完成", rejected: "已拒绝", skipped: "已跳过", stage_queued: "阶段就绪", retried: "重试",
};

/** 收件箱里一件流程任务的详情：走到哪个阶段、上游结果、执行记录，以及此刻要你做的事。 */
export function EmployeeTask({ record }: { record: DingtalkRecord }) {
  const work = record.assignment;
  const desktop = useWorkspace((state) => state.runtimeTarget === "desktop");
  const client = useQueryClient();
  const [answer, setAnswer] = useState("");
  const act = useMutation({
    mutationFn: async (action: DingtalkEmployeeAction) => dingtalkEmployee<DingtalkRecord>(await employeeScope(record), action),
    onSuccess: () => {
      setAnswer("");
      void client.invalidateQueries({ queryKey: DINGTALK_INBOX_KEY });
      void client.invalidateQueries({ queryKey: DINGTALK_STATUS_KEY });
    },
    onError: (error) => toast.error("任务操作失败", { description: error instanceof Error ? error.message : String(error) }),
  });
  if (!work) return null;
  const waiting = work.waiting;
  const canRetry = desktop && !work.finished && !waiting && !["queued", "running", "drafted", "sent"].includes(record.status);
  return (
    <section className="flex flex-col gap-2 rounded-lg border border-line bg-fill-weak p-3 text-xs" aria-label="流程任务">
      <header className="flex flex-wrap items-center gap-2">
        <span className="font-medium text-ink-1">流程「{work.flow}」</span>
        <span className="text-ink-3">{work.source} · 版本 {work.revision} · {stageLabel(record)}</span>
      </header>
      {work.history.map((item, index) => (
        <div key={index} className="rounded-md bg-fill-weak px-3 py-2 leading-relaxed">
          <div className="mb-1 flex items-center gap-2 text-ink-3">
            <span>{index + 1}.</span>
            <span>{item.author}</span>
            {item.stage !== "本人补充" && item.author !== "本人补充" ? <span>阶段「{item.stage}」</span> : <span>补充到阶段「{item.stage}」</span>}
          </div>
          <p className="whitespace-pre-wrap break-words text-ink-2">{item.text}</p>
        </div>
      ))}
      {work.trace.length ? (
        <Disclosure title={`执行记录（${work.trace.length}）`}>
          <ol className="flex flex-col gap-1 py-1.5 text-2xs leading-relaxed text-ink-3">
            {work.trace.map((item, index) => (
              <li key={index} className="break-words">
                <span className="tabular-nums">{relativeFromNow(item.at)}</span> · {TRACE_LABEL[item.kind] ?? item.kind} · {item.text}
              </li>
            ))}
          </ol>
        </Disclosure>
      ) : null}
      {desktop && waiting === "confirm" ? (
        <div className="flex flex-col gap-2">
          <p className="text-ink-2">{work.history.length ? "确认上游结果后进入下一阶段。拒绝会结束这件任务（已发生的修改不会撤销）。" : "确认任务后开始执行，拒绝会结束这件任务。"}</p>
          <div className="flex flex-wrap gap-2">
            <SecondaryButton disabled={act.isPending} onClick={() => act.mutate({ op: "decide", id: record.id, cursor: work.cursor, answer: "", reject: false })}>确认继续</SecondaryButton>
            <SecondaryButton danger disabled={act.isPending} onClick={() => act.mutate({ op: "decide", id: record.id, cursor: work.cursor, answer: "", reject: true })}>拒绝并结束</SecondaryButton>
          </div>
        </div>
      ) : null}
      {desktop && waiting === "input" ? (
        <div className="flex flex-col gap-2">
          <p className="text-ink-2">岗位需要你补充信息，提交后会带着它重跑本阶段。</p>
          <TextArea aria-label="补充信息" rows={3} maxLength={4000} value={answer} placeholder="写清楚岗位问的问题" onChange={(event) => setAnswer(event.target.value)} />
          <div><SecondaryButton disabled={act.isPending || !answer.trim()} onClick={() => act.mutate({ op: "decide", id: record.id, cursor: work.cursor, answer, reject: false })}>提交补充，重跑本阶段</SecondaryButton></div>
        </div>
      ) : null}
      {canRetry ? (
        <div className="flex gap-2">
          <SecondaryButton disabled={act.isPending} onClick={() => act.mutate({ op: "retry", id: record.id })}>重试本阶段</SecondaryButton>
        </div>
      ) : null}
    </section>
  );
}
