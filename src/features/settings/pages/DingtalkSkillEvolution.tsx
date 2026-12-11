import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  DINGTALK_EVOLUTION_KEY,
  dingtalkSkillEvolution,
  type DingtalkEvolutionAction,
  type DingtalkSkillContent,
} from "../../../lib/dingtalk";
import { Button, Disclosure, Notice, Row, Toggle } from "../../../shared/ui/controls";
import { Sparkles } from "../../../shared/ui/icons";
import { toast } from "../../../shared/ui/toast";
import { reviewDingtalkSkill } from "../../dingtalk/model/skillEvolution";
import { openDingtalkRecord } from "../../dingtalk/model/development";

export function DingtalkSkillEvolution({ owner }: { owner: string }) {
  return (
    <div className="border-t border-line bg-background-base/35">
      <Disclosure
        title={<span className="flex items-center gap-2.5 text-ui font-medium text-ink-1">
          <Sparkles aria-hidden="true" className="size-4 shrink-0 text-accent-ink" />
          自进化 Skill
        </span>}
        className="[&>button]:w-full [&>button]:gap-3 [&>button]:px-4 [&>button]:py-3 [&>button]:hover:bg-fill [&>button>span]:flex-1 [&>button>svg]:order-last [&>div]:pt-0"
      >
        <EvolutionSettings owner={owner} />
      </Disclosure>
    </div>
  );
}

function SkillText({ title, content }: { title: string; content: DingtalkSkillContent }) {
  return (
    <div className="min-w-0 rounded-md border border-line bg-fill p-3">
      <div className="text-2xs text-ink-3">{title}</div>
      <div className="mt-1 font-medium text-ink-1">{content.name}</div>
      <p className="mt-1 break-words text-ink-2">{content.description}</p>
      {content.routingHint ? (
        <p className="mt-1.5 rounded bg-fill-weak px-2 py-1 text-2xs text-ink-2">路由提示：{content.routingHint}</p>
      ) : null}
      <p className="mt-2 max-h-56 overflow-auto whitespace-pre-wrap break-words">{content.instructions}</p>
    </div>
  );
}

function EvolutionSettings({ owner }: { owner: string }) {
  const client = useQueryClient();
  const key = [...DINGTALK_EVOLUTION_KEY, owner];
  const query = useQuery({
    queryKey: key,
    queryFn: () => dingtalkSkillEvolution({ op: "get" }, owner),
    retry: false,
    refetchInterval: 15_000,
  });
  const update = useMutation({
    mutationFn: async (action: DingtalkEvolutionAction) => dingtalkSkillEvolution(action, owner),
    onSuccess: (view) => client.setQueryData(key, view),
  });
  const review = useMutation({
    mutationFn: (taskId: string) => reviewDingtalkSkill(taskId, owner),
    onSettled: () => void client.invalidateQueries({ queryKey: key }),
  });
  const exportSkill = useMutation({
    mutationFn: (skillId: string) => dingtalkSkillEvolution<{ exportedPath: string }>({ op: "exportToProject", skillId }, owner),
    onSuccess: (res) => toast.success("已导出为标准仓库 Skill", { description: res.exportedPath }),
    onError: (err) => toast.error("导出 Skill 失败", { description: err instanceof Error ? err.message : String(err) }),
  });
  const view = query.data;
  if (!view) return query.isError
    ? <Row label="读取失败" description={String(query.error)}><Button onClick={() => void query.refetch()}>重试</Button></Row>
    : <Notice>正在读取自进化 Skill…</Notice>;

  const busy = update.isPending || review.isPending || exportSkill.isPending;
  const reviewing = view.reviewing || review.isPending;
  const error = update.error ?? review.error;
  const hasSkillsOrSuggestions = view.skills.length > 0 || view.suggestions.length > 0;
  return (
    <div className="space-y-3 px-4 pb-4">
      <div className="flex items-center justify-between gap-4 rounded-lg border border-line bg-fill-weak px-3 py-2.5">
        <div className="min-w-0">
          <p className="text-xs font-medium text-ink-1">启用 Skill 自进化</p>
          <p className="mt-1 text-xs text-ink-3">Pi 会复盘新交付的任务。采用建议后，Skill 在来源群生效。</p>
        </div>
        <Toggle label="启用 Skill 自进化" on={view.enabled} disabled={busy} onChange={(enabled) => update.mutate({ op: "setEnabled", enabled })} />
      </div>
      {error && <p role="alert" className="break-words text-xs text-negative">{String(error)}</p>}
      {reviewing && <p role="status" className="text-xs text-ink-2">Pi 正在复盘任务…</p>}
      {review.isSuccess && review.data && !reviewing && <p role="status" className="text-xs text-ink-2">复盘完成。可查看建议或任务下方的复盘结果。</p>}
      {hasSkillsOrSuggestions ? (
        <div className="grid items-start gap-3 text-xs @min-[760px]/settings:grid-cols-2">
          <section aria-label="待确认建议">
            <h3 className="mb-2 flex items-baseline gap-2 font-medium text-ink-1">待确认建议 <span className="tabular-nums text-ink-3">{view.suggestions.length}</span></h3>
            {!view.suggestions.length && <p className="text-ink-3">暂无建议</p>}
            {view.suggestions.map(({ taskId, group, title, proposal, before }) => (
              <div key={taskId} className="mb-2 rounded-lg border border-line bg-fill-weak px-3 py-2 text-ink-2 last:mb-0">
                <Disclosure title={`${proposal.content.name} · ${group}`}>
                  <p className="my-2 whitespace-pre-wrap break-words">{proposal.reason}</p>
                  <div className="grid gap-2">
                    {before && <SkillText title={`现有版本 ${before.version}`} content={before.content} />}
                    <SkillText title={proposal.skillId ? "建议版本" : "新建 Skill"} content={proposal.content} />
                  </div>
                  <div className="mt-2 flex flex-wrap items-center gap-2">
                    <Button variant="outline" onClick={() => openDingtalkRecord(taskId)} title={title}>查看来源任务</Button>
                    <Button variant="outline" disabled={busy} onClick={() => update.mutate({ op: "decide", taskId, apply: false })}>忽略建议</Button>
                    <Button variant="default" disabled={busy} onClick={() => update.mutate({ op: "decide", taskId, apply: true })}>采用建议</Button>
                  </div>
                </Disclosure>
              </div>
            ))}
          </section>
          <section aria-label="已沉淀 Skill">
            <h3 className="mb-2 flex items-baseline gap-2 font-medium text-ink-1">已沉淀 Skill <span className="tabular-nums text-ink-3">{view.skills.length}</span></h3>
            {!view.skills.length && <p className="text-ink-3">暂无已采用的 Skill</p>}
            {view.skills.map(({ id, group, enabled, allowEvolution, revisions }) => {
              const current = revisions.at(-1)!;
              return (
                <div key={id} className="mb-2 rounded-lg border border-line bg-fill-weak px-3 py-2 text-ink-2 last:mb-0">
                  <Disclosure title={`${current.content.name} · ${group} · 版本 ${current.version}`}>
                    <SkillText title="当前版本" content={current.content} />
                    <Row label="在本群启用">
                      <Toggle label={`启用 ${current.content.name}`} on={enabled} disabled={busy} onChange={(on) => update.mutate({ op: "configure", skillId: id, enabled: on, allowEvolution })} />
                    </Row>
                    <Row label="允许提出新版本">
                      <Toggle label={`允许 ${current.content.name} 自进化`} on={allowEvolution} disabled={busy} onChange={(on) => update.mutate({ op: "configure", skillId: id, enabled, allowEvolution: on })} />
                    </Row>
                    <Row label="晋升为项目标准技能" description="导出为项目 .agents/skills/<name>/SKILL.md 便于随 Git 团队共享">
                      <Button variant="outline" disabled={busy} onClick={() => exportSkill.mutate(id)}>导出到仓库</Button>
                    </Row>
                    <Disclosure title="历史版本" className="mt-2">
                      {[...revisions].reverse().map((revision) => (
                        <Disclosure key={revision.version} title={`版本 ${revision.version} · ${new Date(revision.savedAt).toLocaleString()}`} className="mb-1">
                          <SkillText title={revision.version === current.version ? "当前版本" : "历史版本"} content={revision.content} />
                          <div className="mt-2 flex flex-wrap gap-2">
                            <Button variant="outline" onClick={() => openDingtalkRecord(revision.taskId)}>查看来源任务</Button>
                            {revision.version !== current.version && <Button variant="outline" disabled={busy} onClick={() => update.mutate({ op: "restore", skillId: id, version: revision.version, expectedVersion: current.version })}>恢复此版本</Button>}
                          </div>
                        </Disclosure>
                      ))}
                    </Disclosure>
                  </Disclosure>
                </div>
              );
            })}
          </section>
        </div>
      ) : (
        <p className="rounded-lg border border-dashed border-line px-3 py-2.5 text-xs text-ink-3">
          {view.enabled ? "暂无 Skill 建议。任务复盘后，可在这里查看和采用建议。" : "开启后，可在这里查看复盘建议和已采用的 Skill。"}
        </p>
      )}
      {view.enabled && view.available.length > 0 && (
        <Disclosure title="复盘已完成任务" className="rounded-lg border border-line px-3 py-1.5">
          {view.available.map(({ taskId, group, title, error: failed, reviewed, outcome }) => (
            <Row key={taskId} label={title || "任务"} description={[group, failed || outcome].filter(Boolean).join(" · ")}>
              <Button variant="outline" disabled={busy || reviewing} onClick={() => review.mutate(taskId)}>{failed ? "重试复盘" : reviewed ? "重新复盘" : "复盘"}</Button>
            </Row>
          ))}
        </Disclosure>
      )}
    </div>
  );
}
