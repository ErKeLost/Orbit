import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  DINGTALK_EVOLUTION_KEY,
  dingtalkSkillEvolution,
  type DingtalkEvalReport,
  type DingtalkEvolutionAction,
  type DingtalkSkillContent,
  type DingtalkSkillTelemetry,
} from "../../../lib/dingtalk";
import { Button, Disclosure, Notice, Row, Toggle } from "../../../shared/ui/controls";
import { Sparkles } from "../../../shared/ui/icons";
import { toast } from "../../../shared/ui/toast";
import { evalDingtalkSkill, reviewDingtalkSkill } from "../../dingtalk/model/skillEvolution";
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

function acceptRate(telemetry?: DingtalkSkillTelemetry): number | null {
  if (!telemetry || telemetry.injected <= 0) return null;
  return Math.round((telemetry.accepted / telemetry.injected) * 100);
}

function telemetryInline(telemetry?: DingtalkSkillTelemetry): string {
  const rate = acceptRate(telemetry);
  if (rate == null || !telemetry) return "";
  return ` · 命中 ${telemetry.injected} 次 / 直出 ${rate}%`;
}

function TelemetryStrip({ telemetry }: { telemetry?: DingtalkSkillTelemetry }) {
  if (!telemetry || telemetry.injected === 0) {
    return (
      <div className="mb-2 rounded-md border border-dashed border-line px-2.5 py-1.5 text-2xs text-ink-3">
        线上效用：暂未命中（下一次同群起草或开发注入后自动统计采纳率与改稿/纠偏率）
      </div>
    );
  }
  const rate = acceptRate(telemetry) ?? 0;
  const problems = telemetry.edited + telemetry.corrected + telemetry.reworked;
  return (
    <div className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md border border-line bg-fill px-2.5 py-1.5 text-2xs tabular-nums text-ink-2">
      <span className="font-medium text-ink-1">线上效用</span>
      <span>注入 {telemetry.injected} 次</span>
      <span className="text-positive">直出 {telemetry.accepted} ({rate}%)</span>
      {problems > 0 ? (
        <span className="text-negative">
          改稿 {telemetry.edited} / 纠偏 {telemetry.corrected} / 返工 {telemetry.reworked}
        </span>
      ) : (
        <span className="text-ink-3">零改稿/纠偏</span>
      )}
    </div>
  );
}

function verdictStyle(verdict: string): { label: string; badge: string } {
  if (verdict === "pass") {
    return { label: "Eval 建议采用", badge: "border-positive/35 bg-positive/10 text-positive" };
  }
  if (verdict === "fail") {
    return { label: "Eval 存在退化", badge: "border-negative/35 bg-negative/10 text-negative" };
  }
  return { label: "Eval 需人工复核", badge: "border-line bg-fill text-ink-2" };
}

function formatDelta(value: number): string {
  return value >= 0 ? `+${value.toFixed(1)}` : value.toFixed(1);
}

function EvalReportCard({ report }: { report: DingtalkEvalReport }) {
  const meta = verdictStyle(report.verdict);
  return (
    <div className="my-2 rounded-md border border-line bg-fill p-2.5 text-2xs">
      <div className="flex flex-wrap items-center gap-2">
        <span className={`inline-flex items-center rounded-full border px-2 py-0.5 font-medium ${meta.badge}`}>
          {meta.label}
        </span>
        <span className="tabular-nums text-ink-1">{report.summary}</span>
      </div>
      <div className="mt-1.5 flex flex-wrap gap-x-3 gap-y-1 tabular-nums text-ink-3">
        <span>原题：{report.triggerBefore.toFixed(1)} → {report.triggerAfter.toFixed(1)} ({formatDelta(report.triggerDelta)})</span>
        {report.goldenCount > 0 ? (
          <span>历史回归：{report.goldenPassed}/{report.goldenCount}（均分 {report.goldenBeforeMean.toFixed(1)} → {report.goldenAfterMean.toFixed(1)}）</span>
        ) : null}
        {report.actionRegressions > 0 ? (
          <span className="text-negative">动作退化：{report.actionRegressions} 题</span>
        ) : null}
        <span>提示词变化：{report.deltaChars >= 0 ? `+${report.deltaChars}` : report.deltaChars} 字符</span>
      </div>
      {report.cases.length > 0 ? (
        <Disclosure title={`逐题 Before / After 明细（${report.cases.length} 题）`} className="mt-2">
          <div className="space-y-1.5 pt-1">
            {report.cases.map((item) => (
              <div key={item.caseId} className="rounded border border-line bg-fill-weak px-2 py-1.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-medium text-ink-1">{item.label}</span>
                  <span className={`tabular-nums font-medium ${item.delta > 0 ? "text-positive" : item.delta < 0 ? "text-negative" : "text-ink-3"}`}>
                    {item.before.score.toFixed(1)} → {item.after.score.toFixed(1)} ({formatDelta(item.delta)})
                  </span>
                </div>
                <div className="mt-0.5 text-ink-3">
                  期望动作：{item.expectedAction} · Before：{item.before.action} · After：{item.after.action}
                </div>
                {item.after.failures?.length ? (
                  <div className="mt-0.5 text-negative">After 扣分项：{item.after.failures.join("；")}</div>
                ) : null}
              </div>
            ))}
          </div>
        </Disclosure>
      ) : null}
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
  const evaluate = useMutation({
    mutationFn: (taskId: string) => evalDingtalkSkill(taskId, owner),
    onSuccess: (report) => {
      toast.success("A/B 回归评测完成", { description: report.summary });
    },
    onError: (err) => {
      toast.error("A/B 评测失败", { description: err instanceof Error ? err.message : String(err) });
    },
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

  const busy = update.isPending || review.isPending || evaluate.isPending || exportSkill.isPending;
  const reviewing = view.reviewing || review.isPending;
  const error = update.error ?? review.error ?? evaluate.error;
  const hasSkillsOrSuggestions = view.skills.length > 0 || view.suggestions.length > 0;
  return (
    <div className="space-y-3 px-4 pb-4">
      <div className="flex items-center justify-between gap-4 rounded-lg border border-line bg-fill-weak px-3 py-2.5">
        <div className="min-w-0">
          <p className="text-xs font-medium text-ink-1">启用 Skill 自进化</p>
          <p className="mt-1 text-xs text-ink-3">优先复盘人工改稿、群内纠偏与返工任务，支持上线前 A/B 回归评测与上线后效用追踪。</p>
        </div>
        <Toggle label="启用 Skill 自进化" on={view.enabled} disabled={busy} onChange={(enabled) => update.mutate({ op: "setEnabled", enabled })} />
      </div>
      {error && <p role="alert" className="break-words text-xs text-negative">{String(error)}</p>}
      {reviewing && <p role="status" className="text-xs text-ink-2">Pi 正在复盘任务…</p>}
      {evaluate.isPending && <p role="status" className="text-xs text-ink-2">正在跑 Before / After A/B 回归评测…</p>}
      {review.isSuccess && review.data && !reviewing && <p role="status" className="text-xs text-ink-2">复盘完成。可查看建议、运行 A/B 评测或任务下方的复盘结果。</p>}
      {hasSkillsOrSuggestions ? (
        <div className="grid items-start gap-3 text-xs @min-[760px]/settings:grid-cols-2">
          <section aria-label="待确认建议">
            <h3 className="mb-2 flex items-baseline gap-2 font-medium text-ink-1">待确认建议 <span className="tabular-nums text-ink-3">{view.suggestions.length}</span></h3>
            {!view.suggestions.length && <p className="text-ink-3">暂无建议</p>}
            {view.suggestions.map(({ taskId, group, title, proposal, before, deltaChars, signalLabel, evalReport }) => {
              const verdictMeta = evalReport ? verdictStyle(evalReport.verdict) : null;
              const header = [
                `${proposal.content.name} · ${group}`,
                verdictMeta ? verdictMeta.label : signalLabel,
              ].filter(Boolean).join(" · ");
              const evaluatingThis = evaluate.isPending && evaluate.variables === taskId;
              return (
                <div key={taskId} className="mb-2 rounded-lg border border-line bg-fill-weak px-3 py-2 text-ink-2 last:mb-0">
                  <Disclosure title={header}>
                    <p className="my-2 whitespace-pre-wrap break-words">{proposal.reason}</p>
                    {(signalLabel || typeof deltaChars === "number") ? (
                      <div className="mb-2 flex flex-wrap gap-x-3 gap-y-1 text-2xs text-ink-3">
                        {signalLabel ? <span>触发信号：{signalLabel}</span> : null}
                        {typeof deltaChars === "number" ? <span>提示词增减：{deltaChars >= 0 ? `+${deltaChars}` : deltaChars} 字符</span> : null}
                      </div>
                    ) : null}
                    {evalReport ? (
                      <EvalReportCard report={evalReport} />
                    ) : (
                      <p className="my-2 rounded-md border border-dashed border-line px-2.5 py-1.5 text-2xs text-ink-3">
                        尚未运行 A/B 评测：点击下方「运行 A/B 评测」用原题 + 本群近期历史用例对比采用前后的得分与回归情况。
                      </p>
                    )}
                    <div className="grid gap-2">
                      {before && <SkillText title={`现有版本 ${before.version}`} content={before.content} />}
                      <SkillText title={proposal.skillId ? "建议版本" : "新建 Skill"} content={proposal.content} />
                    </div>
                    <div className="mt-2 flex flex-wrap items-center gap-2">
                      <Button variant="outline" disabled={busy} onClick={() => evaluate.mutate(taskId)}>
                        {evaluatingThis ? "评测中…" : evalReport ? "重新评测" : "运行 A/B 评测"}
                      </Button>
                      <Button variant="outline" onClick={() => openDingtalkRecord(taskId)} title={title}>查看来源任务</Button>
                      <Button variant="outline" disabled={busy} onClick={() => update.mutate({ op: "decide", taskId, apply: false })}>忽略建议</Button>
                      <Button variant={evalReport?.verdict === "fail" ? "outline" : "default"} disabled={busy} onClick={() => update.mutate({ op: "decide", taskId, apply: true })}>
                        采用建议
                      </Button>
                    </div>
                  </Disclosure>
                </div>
              );
            })}
          </section>
          <section aria-label="已沉淀 Skill">
            <h3 className="mb-2 flex items-baseline gap-2 font-medium text-ink-1">已沉淀 Skill <span className="tabular-nums text-ink-3">{view.skills.length}</span></h3>
            {!view.skills.length && <p className="text-ink-3">暂无已采用的 Skill</p>}
            {view.skills.map(({ id, group, enabled, allowEvolution, revisions, regressionAlert }) => {
              const current = revisions.at(-1)!;
              const statsTitle = telemetryInline(current.telemetry);
              const alertBadge = regressionAlert ? " · ⚠ 效果退化" : "";
              return (
                <div key={id} className="mb-2 rounded-lg border border-line bg-fill-weak px-3 py-2 text-ink-2 last:mb-0">
                  <Disclosure title={`${current.content.name} · ${group} · 版本 ${current.version}${statsTitle}${alertBadge}`}>
                    {regressionAlert ? (
                      <div role="status" className="mb-2 flex flex-wrap items-center justify-between gap-2 rounded-md border border-negative/35 bg-negative/10 px-2.5 py-2 text-2xs text-negative">
                        <span className="min-w-0 flex-1">{regressionAlert.message}</span>
                        {regressionAlert.rollbackVersion ? (
                          <Button
                            variant="outline"
                            disabled={busy}
                            onClick={() => update.mutate({ op: "restore", skillId: id, version: regressionAlert.rollbackVersion!, expectedVersion: current.version })}
                          >
                            一键回滚 v{regressionAlert.rollbackVersion}
                          </Button>
                        ) : null}
                      </div>
                    ) : null}
                    <TelemetryStrip telemetry={current.telemetry} />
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
                        <Disclosure
                          key={revision.version}
                          title={`版本 ${revision.version} · ${new Date(revision.savedAt).toLocaleString()}${telemetryInline(revision.telemetry)}`}
                          className="mb-1"
                        >
                          <TelemetryStrip telemetry={revision.telemetry} />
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
          {view.available.map(({ taskId, group, title, error: failed, reviewed, outcome, signalLabel }) => (
            <Row key={taskId} label={title || "任务"} description={[group, signalLabel, failed || outcome].filter(Boolean).join(" · ")}>
              <Button variant="outline" disabled={busy || reviewing} onClick={() => review.mutate(taskId)}>{failed ? "重试复盘" : reviewed ? "重新复盘" : "复盘"}</Button>
            </Row>
          ))}
        </Disclosure>
      )}
    </div>
  );
}
