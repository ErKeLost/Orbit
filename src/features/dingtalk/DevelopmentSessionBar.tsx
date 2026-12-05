import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { DINGTALK_INBOX_KEY, dingtalkTaskPublish, type DingtalkDevTask } from "../../lib/dingtalk";
import { useWorkspace } from "../../lib/store";
import { Disclosure, Input, SecondaryButton, TextArea } from "../../shared/ui/controls";
import { linkDevelopmentSession, openDingtalkRecord, openTaskMr } from "./model/development";
import { useDevelopmentOrigin } from "./useDevelopmentOrigin";

/** Only a historical worktree can have an unfinished publication draft. */
function LegacyPublication({ id, task }: { id: string; task: DingtalkDevTask }) {
  const client = useQueryClient();
  const [title, setTitle] = useState(task.publicationDraft?.title ?? "");
  const [description, setDescription] = useState(task.publicationDraft?.description ?? "");
  const publish = useMutation({
    retry: false,
    mutationFn: () => dingtalkTaskPublish(id, title.trim(), description.trim()),
    onSuccess: saved => { linkDevelopmentSession(saved); void client.invalidateQueries({ queryKey: ["inbox", "list"] }); },
    onSettled: () => { void client.invalidateQueries({ queryKey: DINGTALK_INBOX_KEY }); },
  });
  return <div className="grid gap-2 py-1">
    <p className="text-2xs text-ink-3">{task.branch} → {task.remote}/{task.baseBranch}</p>
    <Input aria-label="草稿 MR 标题" placeholder="草稿 MR 标题" maxLength={200} value={title} onChange={e => setTitle(e.target.value)} />
    <TextArea aria-label="MR 说明（可选）" placeholder="说明（可选）" rows={2} maxLength={4000} value={description} onChange={e => setDescription(e.target.value)} />
    <SecondaryButton disabled={publish.isPending || !title.trim()} onClick={() => publish.mutate()}>推送并创建草稿 MR</SecondaryButton>
    {publish.isError && <p role="alert" className="text-negative">{String(publish.error)}</p>}
  </div>;
}

export function DevelopmentSessionBar({ sessionFile }: { sessionFile: string }) {
  const record = useDevelopmentOrigin(sessionFile, "session");
  const desktop = useWorkspace(state => state.runtimeTarget === "desktop");
  const legacy = record?.devTask?.sessionPath === sessionFile ? record.devTask : undefined;
  if (!record) return null;
  return <nav aria-label="钉钉开发任务" className="flex min-w-0 shrink-0 items-start gap-3 border-b border-line px-4 py-1 text-xs text-ink-2">
    <button type="button" onClick={() => openDingtalkRecord(record.id)} className="truncate rounded py-1 hover:text-ink-1 hover:underline">钉钉原消息 · {record.title}</button>
    {legacy?.mr && <button type="button" onClick={() => openTaskMr(legacy)} className="shrink-0 rounded py-1 hover:text-ink-1 hover:underline">MR !{legacy.mr.number}</button>}
    {desktop && legacy && !legacy.mr && <Disclosure title="发布历史改动"><LegacyPublication id={record.id} task={legacy} /></Disclosure>}
  </nav>;
}
