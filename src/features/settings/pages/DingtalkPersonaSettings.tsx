import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { dingtalkPersona, type DingtalkPersona } from "../../../lib/dingtalk";
import { Button, Group, Notice, Row, TextArea } from "../../../shared/ui/controls";
import { toast } from "../../../shared/ui/toast";
import { DingtalkSkillEvolution } from "./DingtalkSkillEvolution";

export function DingtalkPersonaSettings({ owner }: { owner?: string }) {
  return (
    <Group title="我的分身" description="这个账号下的群共用你的表达偏好。每个群的项目资料和历史问答由各自的绑定管理。">
      {owner ? <PersonaEditor key={owner} owner={owner} /> : <Notice>登录并保存账号设置后，即可编辑分身偏好。</Notice>}
      {owner && <DingtalkSkillEvolution key={owner} owner={owner} />}
    </Group>
  );
}

function PersonaEditor({ owner }: { owner: string }) {
  const queryClient = useQueryClient();
  const key = ["dingtalk", "persona", owner];
  const profile = useQuery({ queryKey: key, queryFn: () => dingtalkPersona(owner), retry: false });
  const [edited, setEdited] = useState<DingtalkPersona | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const current = edited ?? profile.data;
  const reload = async () => {
    const result = await profile.refetch();
    if (result.isSuccess) {
      setEdited(null);
      setError("");
    }
  };
  const save = async () => {
    if (!edited || saving) return;
    setSaving(true);
    setError("");
    try {
      const saved = await dingtalkPersona(owner, edited);
      queryClient.setQueryData(key, saved);
      setEdited(null);
      toast.success("分身偏好已保存");
    } catch (cause) {
      setError(String(cause));
    } finally {
      setSaving(false);
    }
  };
  if (!current) return profile.isError
    ? <Row label="读取分身偏好失败" description={String(profile.error)}><Button onClick={reload}>重新读取</Button></Row>
    : <Notice>正在读取分身偏好…</Notice>;

  const saved = profile.data;
  const dirty = Boolean(edited && (edited.replyStyle !== saved?.replyStyle || edited.replyExample !== saved?.replyExample));
  // 两个框都空时没什么可「已保存」的；只要有一个有字且和磁盘一致，就说清楚，免得灰按钮被当成不让存。
  const hint = dirty ? "有没保存的修改"
    : saved?.replyStyle || saved?.replyExample ? "偏好已保存，从下一次普通群聊起草开始生效。"
    : "偏好保存后，从下一次普通群聊起草开始生效。";
  return (
    <form onSubmit={(event) => { event.preventDefault(); if (dirty) void save(); }} className="px-4 pt-4 pb-3">
      <div className="grid gap-4 @min-[680px]/settings:grid-cols-2">
        <label className="grid min-w-0 gap-2">
          <span className="text-ui font-medium text-ink-1">表达偏好</span>
          <TextArea aria-label="表达偏好" rows={3} maxLength={240} disabled={saving} value={current.replyStyle}
            placeholder="先给结论。有需要时再列出步骤。"
            onChange={(event) => setEdited({ ...current, replyStyle: event.target.value })}
            className="min-h-20 bg-surface-sunken! px-3 py-2 placeholder:text-ink-2/85! focus:border-accent/70 disabled:opacity-60" />
        </label>
        <label className="grid min-w-0 gap-2">
          <span className="flex items-baseline gap-2 text-ui font-medium text-ink-1">回复示例 <span aria-hidden="true" className="text-2xs font-normal text-ink-3">可选</span></span>
          <TextArea aria-label="回复示例" rows={3} maxLength={400} disabled={saving} value={current.replyExample}
            placeholder="我确认了，这个问题已修复。你可以用最新版本再试一次。"
            onChange={(event) => setEdited({ ...current, replyExample: event.target.value })}
            className="min-h-20 bg-surface-sunken! px-3 py-2 placeholder:text-ink-2/85! focus:border-accent/70 disabled:opacity-60" />
        </label>
      </div>
      <div className="mt-3 flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        {error ? <p role="alert" className="min-w-0 flex-1 basis-52 break-words text-xs text-negative">{error}</p>
          : <p className="text-xs text-ink-3">{hint}</p>}
        <div className="ml-auto flex flex-wrap justify-end gap-2">
          {error && <Button disabled={saving} onClick={reload}>重新载入已保存的偏好</Button>}
          <Button type="submit" variant="default" disabled={!dirty || saving}>{saving ? "正在保存…" : "保存分身偏好"}</Button>
        </div>
      </div>
    </form>
  );
}
