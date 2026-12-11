import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import {
  DINGTALK_INBOX_KEY,
  dingtalkEmployee,
  type DingtalkBinding,
  type DingtalkDefinition,
  type DingtalkEmployeeScope,
  type DingtalkEmployeeView,
  type DingtalkRecord,
  type DingtalkRevision,
  type DingtalkSchedule,
} from "../../lib/dingtalk";
import { useWorkspace } from "../../lib/store";
import { relativeFromNow } from "../../lib/automations";
import { Button, Disclosure, Input, SecondaryButton, Select, TextArea, Toggle } from "../../shared/ui/controls";
import { toast } from "../../shared/ui/toast";
import { openDingtalkRecord } from "./model/development";
import { formatFlowScript, fromLocalInput, newSchedule, parseFlowScript, stageLabel, toLocalInput } from "./model/employee";
import { STATUS_LABEL } from "./model/draft";

const REMOVE = "grid size-7 place-items-center rounded-md text-ink-3 hover:bg-fill-strong hover:text-ink-1";

type EmployeeDraft = { draft: DingtalkDefinition | null; editedFlows: string | null; input: string; flow: string; revision?: number };
export type EmployeeDraftCache = Map<string, EmployeeDraft>;
const emptyDraft: EmployeeDraft = { draft: null, editedFlows: null, input: "", flow: "" };

/**
 * 设置页里一个群的数字员工：岗位、流程脚本、资料、计划；保存带版本，可恢复；也能在这里发起任务、看任务记录。
 * 定义只存在 Rust 里（按账号 + 群隔离），这里的草稿改了要显式保存。
 */
export function EmployeePanel({ binding, owner, draftCache }: { binding: DingtalkBinding; owner?: string; draftCache?: EmployeeDraftCache }) {
  const desktop = useWorkspace((state) => state.runtimeTarget === "desktop");
  const client = useQueryClient();
  const scope: DingtalkEmployeeScope | null = owner && binding.id ? { owner, bindingId: binding.id, conversationId: binding.conversationId, cwd: binding.cwd } : null;
  const key = ["dingtalk", "employee", binding.id, owner ?? "", binding.conversationId, binding.cwd] as const;
  const view = useQuery({ queryKey: key, queryFn: () => dingtalkEmployee<DingtalkEmployeeView>(scope!, { op: "get" }), enabled: desktop && Boolean(scope), staleTime: 60_000 });
  const cacheKey = JSON.stringify(key);
  const [form, setForm] = useState(() => draftCache?.get(cacheKey) ?? emptyDraft);
  const { draft, editedFlows, input, flow } = form;
  function updateForm(changes: Partial<EmployeeDraft>) {
    const next = { ...form, ...changes };
    draftCache?.set(cacheKey, next);
    setForm(next);
  }

  const run = useMutation({
    mutationFn: async ({ task }: { task: () => Promise<unknown>; done?: string }) => task(),
    onSuccess: (_result, { done }) => {
      void client.invalidateQueries({ queryKey: ["dingtalk", "employee", binding.id] });
      void client.invalidateQueries({ queryKey: DINGTALK_INBOX_KEY });
      updateForm({ ...emptyDraft, revision: undefined, flow });
      if (done) toast.success(done);
    },
    onError: (error) => toast.error("没有完成", { description: error instanceof Error ? error.message : String(error) }),
  });

  if (!desktop || !scope) return null;
  const current = view.data?.current;
  const spec = draft ?? current?.spec;
  const savedScript = current ? formatFlowScript(current.spec) : "";
  const flowText = editedFlows ?? savedScript;
  if (!spec || !current) return <p className="px-4 py-3 text-xs text-ink-3">{view.isError ? `读取失败：${String(view.error)}` : "正在读取员工定义…"}</p>;
  const parsed = parseFlowScript(flowText, spec.workers.map((worker) => worker.name));
  const dirty = JSON.stringify(spec) !== JSON.stringify(current.spec) || flowText !== formatFlowScript(current.spec);
  const revision = form.revision ?? current.revision;
  const patch = (next: Partial<DingtalkDefinition>) => updateForm({ draft: { ...spec, ...next }, revision });
  const withFlows = () => ({ ...spec, flows: parsed.flows, fallback: parsed.fallback });
  const save = () => {
    if (parsed.errors.length) { toast.error("流程脚本有问题", { description: parsed.errors.join("；") }); return; }
    const next = withFlows();
    run.mutate({ task: () => dingtalkEmployee<{ current: DingtalkRevision }>(scope, { op: "save", revision, spec: next }), done: `已保存为版本 ${revision + 1}` });
  };
  const restore = (version: number) => {
    run.mutate({ task: () => dingtalkEmployee<{ current: DingtalkRevision }>(scope, { op: "restore", revision: current.revision, version }), done: `已恢复到版本 ${version}（现为版本 ${current.revision + 1}）` });
  };
  // 没选流程时用默认流程；没有默认就用第一个。
  const launchFlow = flow || spec.fallback || spec.flows[0]?.name || "";
  const launch = () => {
    run.mutate({
      task: async () => {
        const record = await dingtalkEmployee<DingtalkRecord>(scope, { op: "launch", revision: current.revision, flow: launchFlow, input, key: crypto.randomUUID() });
        openDingtalkRecord(record.id);
      },
      done: "任务已发起",
    });
  };

  return (
    <Disclosure title={`数字员工 · 岗位 / 路由 / 流程 · ${binding.title || "这个群"}`} className="mt-3 border-t border-line pt-3">
      <div className="flex flex-col gap-4 py-2 text-xs">
        <p className="text-ink-3">
          版本 {current.revision} · {current.savedAt ? relativeFromNow(current.savedAt) : "尚未保存"} · {spec.workers.length} 个岗位 · {spec.flows.length} 个流程。
          Agent 结合群聊、路由提示和阶段条件选择流程。普通对话照常起草，流程走完后由你确认发送。
        </p>

        <section className="flex flex-col gap-2" aria-label="岗位">
          <h4 className="font-medium text-ink-2">岗位</h4>
          {spec.workers.map((worker, index) => (
            <div key={index} className="flex flex-wrap items-center gap-2">
              <Input aria-label="岗位名称" value={worker.name} placeholder="名称，如 项目协调" className="w-36" onChange={(event) => patch({ workers: spec.workers.map((item, i) => i === index ? { ...item, name: event.target.value } : item) })} />
              <Input aria-label="岗位职责" value={worker.duty} placeholder="负责什么、不负责什么" className="w-96" onChange={(event) => patch({ workers: spec.workers.map((item, i) => i === index ? { ...item, duty: event.target.value } : item) })} />
              <button type="button" aria-label="删除岗位" className={REMOVE} onClick={() => patch({ workers: spec.workers.filter((_, i) => i !== index) })}>×</button>
            </div>
          ))}
          <div><SecondaryButton onClick={() => patch({ workers: [...spec.workers, { name: "", duty: "" }] })}>添加岗位</SecondaryButton></div>
        </section>

        <section className="flex flex-col gap-2" aria-label="流程脚本">
          <h4 className="font-medium text-ink-2">流程脚本</h4>
          <TextArea aria-label="流程脚本" rows={6} value={flowText} spellCheck={false} onChange={(event) => updateForm({ editedFlows: event.target.value, revision })} className="font-mono text-2xs leading-relaxed" />
          {parsed.errors.length ? <ul className="flex flex-col gap-0.5 text-negative">{parsed.errors.map((error, index) => <li key={index}>{error}</li>)}</ul> : null}
        </section>

        <section className="flex flex-col gap-2" aria-label="资料">
          <h4 className="font-medium text-ink-2">资料</h4>
          {spec.references.map((item, index) => (
            <div key={index} className="flex flex-col gap-1.5 rounded-md border border-line p-2">
              <div className="flex flex-wrap items-center gap-2">
                <Input aria-label="资料标题" value={item.title} placeholder="标题" className="w-48" onChange={(event) => patch({ references: spec.references.map((old, i) => i === index ? { ...old, title: event.target.value } : old) })} />
                <Input aria-label="资料来源" value={item.source} placeholder="来源（可选）" className="w-48" onChange={(event) => patch({ references: spec.references.map((old, i) => i === index ? { ...old, source: event.target.value } : old) })} />
                <Select label="可见岗位" value={item.worker} className="max-w-40" options={[{ value: "", label: "全部岗位" }, ...spec.workers.filter((w) => w.name).map((w) => ({ value: w.name, label: w.name }))]} onChange={(worker) => patch({ references: spec.references.map((old, i) => i === index ? { ...old, worker } : old) })} />
                <Input aria-label="仅对这位成员可见" value={item.member} placeholder="仅对某位成员（发送人 ID，可选）" className="w-56" onChange={(event) => patch({ references: spec.references.map((old, i) => i === index ? { ...old, member: event.target.value } : old) })} />
                <button type="button" aria-label="删除资料" className={`${REMOVE} ml-auto`} onClick={() => patch({ references: spec.references.filter((_, i) => i !== index) })}>×</button>
              </div>
              <TextArea aria-label="资料正文" rows={2} maxLength={8000} value={item.content} placeholder="稳定、可复用的资料正文" onChange={(event) => patch({ references: spec.references.map((old, i) => i === index ? { ...old, content: event.target.value } : old) })} />
            </div>
          ))}
          <div><SecondaryButton onClick={() => patch({ references: [...spec.references, { title: "", content: "", source: "", worker: "", member: "" }] })}>添加资料</SecondaryButton></div>
        </section>

        <section className="flex flex-col gap-2" aria-label="定时计划">
          <h4 className="font-medium text-ink-2">定时计划</h4>
          {spec.schedules.map((item, index) => <ScheduleRow key={index} item={item} spec={withFlows()} onChange={(next) => patch({ schedules: spec.schedules.map((old, i) => i === index ? next : old) })} onRemove={() => patch({ schedules: spec.schedules.filter((_, i) => i !== index) })} />)}
          <div><SecondaryButton disabled={!spec.flows.length} onClick={() => patch({ schedules: [...spec.schedules, newSchedule(withFlows())] })}>添加计划</SecondaryButton></div>
        </section>

        <div className="flex flex-wrap items-center gap-2">
          <Button variant="outline" disabled={!dirty || run.isPending} onClick={save}>{run.isPending ? "保存中…" : "保存员工定义"}</Button>
          {dirty ? <SecondaryButton disabled={run.isPending} onClick={() => updateForm({ draft: null, editedFlows: null, revision: undefined })}>放弃更改</SecondaryButton> : null}
        </div>

        <Disclosure title={`版本历史（${view.data?.history.length ?? 0}）`}>
          <ul className="flex flex-col gap-1 py-1.5">
            {[...(view.data?.history ?? [])].reverse().map((item) => (
              <li key={item.revision} className="flex items-center gap-2 text-2xs text-ink-3">
                <span className="tabular-nums">版本 {item.revision}</span>
                <span>{relativeFromNow(item.savedAt)}</span>
                <span>{item.spec.workers.length} 岗位 · {item.spec.flows.length} 流程</span>
                <SecondaryButton disabled={run.isPending} onClick={() => restore(item.revision)}>恢复</SecondaryButton>
              </li>
            ))}
          </ul>
        </Disclosure>

        <Disclosure title="发起任务">
          <div className="flex flex-col gap-2 py-1.5">
            <Select label="流程" value={flow} options={[{ value: "", label: spec.fallback ? `默认（${spec.fallback}）` : "选一个流程…" }, ...spec.flows.map((item) => ({ value: item.name, label: item.name }))]} onChange={value => updateForm({ flow: value })} />
            <TextArea aria-label="任务输入" rows={3} maxLength={8000} value={input} placeholder="目标、范围、输入、约束、交付" onChange={event => updateForm({ input: event.target.value })} />
            <div><SecondaryButton disabled={run.isPending || !input.trim() || !launchFlow} onClick={launch}>发起</SecondaryButton></div>
          </div>
        </Disclosure>

        <Disclosure title={`任务记录（${view.data?.runs.length ?? 0}）`}>
          <ul className="flex flex-col gap-1 py-1.5">
            {(view.data?.runs ?? []).map((item) => (
              <li key={item.id}>
                <button type="button" className="flex w-full items-center gap-2 rounded px-1.5 py-1 text-left text-2xs text-ink-2 hover:bg-fill" onClick={() => openDingtalkRecord(item.id)}>
                  <span className="min-w-0 flex-1 truncate">{item.text}</span>
                  <span className="shrink-0 text-ink-3">{item.assignment?.source} · {STATUS_LABEL[item.status]} · {stageLabel(item)}</span>
                  <span className="shrink-0 tabular-nums text-ink-3">{relativeFromNow(item.createdAt)}</span>
                </button>
              </li>
            ))}
          </ul>
        </Disclosure>
      </div>
    </Disclosure>
  );
}

function ScheduleRow({ item, spec, onChange, onRemove }: { item: DingtalkSchedule; spec: DingtalkDefinition; onChange: (next: DingtalkSchedule) => void; onRemove: () => void }) {
  return (
    <div className="flex flex-col gap-1.5 rounded-md border border-line p-2">
      <div className="flex flex-wrap items-center gap-2">
        <Input aria-label="计划名称" value={item.id} placeholder="名称" className="w-32" onChange={(event) => onChange({ ...item, id: event.target.value })} />
        <Select label="计划的流程" value={item.flow} options={spec.flows.map((flow) => ({ value: flow.name, label: flow.name }))} onChange={(flow) => onChange({ ...item, flow })} />
        <label className="flex items-center gap-1 text-ink-3">首次 <input type="datetime-local" aria-label="首次运行时间" value={toLocalInput(item.startAt)} onChange={(event) => onChange({ ...item, startAt: fromLocalInput(event.target.value) ?? item.startAt })} className="h-7 rounded-md border border-stroke bg-transparent px-2 text-xs" /></label>
        <label className="flex items-center gap-1 text-ink-3">每 <input type="number" aria-label="间隔分钟" min={10} value={item.intervalMinutes} onChange={(event) => onChange({ ...item, intervalMinutes: Math.max(10, Number(event.target.value) || 10) })} className="w-20 rounded-md border border-stroke bg-transparent px-2 py-1 text-xs" /> 分钟</label>
        <label className="flex items-center gap-1 text-ink-3">最多 <input type="number" aria-label="最多运行次数" min={0} value={item.limit} onChange={(event) => onChange({ ...item, limit: Math.max(0, Number(event.target.value) || 0) })} className="w-20 rounded-md border border-stroke bg-transparent px-2 py-1 text-xs" /> 次</label>
        <label className="flex items-center gap-1 text-ink-3">截止 <input type="datetime-local" aria-label="截止时间" value={toLocalInput(item.until)} onChange={(event) => onChange({ ...item, until: fromLocalInput(event.target.value) })} className="h-7 rounded-md border border-stroke bg-transparent px-2 text-xs" /></label>
        <span className="ml-auto flex items-center gap-2">
          <label className="flex items-center gap-1 text-2xs text-ink-3" title="开启后定时任务跑完自动回群（仍受出站过滤和权限边界约束）">
            自动发
            <Toggle label={`${item.id || "计划"} 完成后自动发送`} on={Boolean(item.autoSend)} onChange={(autoSend) => onChange({ ...item, autoSend })} />
          </label>
          <Toggle label={`启用 ${item.id || "计划"}`} on={item.enabled} onChange={(enabled) => onChange({ ...item, enabled })} />
          <button type="button" aria-label="删除计划" className={REMOVE} onClick={onRemove}>×</button>
        </span>
      </div>
      <TextArea aria-label="计划的任务输入" rows={2} maxLength={8000} value={item.input} placeholder="每次触发都执行的任务描述（目标 / 输入 / 规则 / 输出 / 禁止操作）" onChange={(event) => onChange({ ...item, input: event.target.value })} />
    </div>
  );
}
