import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { relativeFromNow } from "../../lib/automations";
import {
  dingtalkListTeamFacts,
  dingtalkRemoveTeamFact,
  dingtalkUpsertTeamFact,
  type DingtalkBinding,
  type DingtalkTeamFact,
  type DingtalkTeamFactUpsert,
} from "../../lib/dingtalk";
import { useWorkspace } from "../../lib/store";
import { Disclosure, Input, SecondaryButton, Select, Toggle } from "../../shared/ui/controls";
import { toast } from "../../shared/ui/toast";

const CATEGORY_OPTIONS: { value: DingtalkTeamFact["category"]; label: string }[] = [
  { value: "release_branch", label: "发版分支" },
  { value: "glossary", label: "术语黑话" },
  { value: "ownership", label: "职责边界" },
  { value: "convention", label: "团队约定" },
];

const CATEGORY_LABEL: Record<DingtalkTeamFact["category"], string> = {
  release_branch: "发版分支",
  glossary: "术语黑话",
  ownership: "职责边界",
  convention: "团队约定",
};

const AUTHORITY_LABEL: Record<string, string> = {
  owner: "本人录入",
  lead: "负责人声明",
  verified: "对话沉淀",
};

type FormState = {
  category: DingtalkTeamFact["category"];
  key: string;
  value: string;
  branch: string;
  projectWide: boolean;
  ttlDays: string;
};

const EMPTY_FORM: FormState = {
  category: "glossary",
  key: "",
  value: "",
  branch: "",
  projectWide: false,
  ttlDays: "",
};

/** 群设置里的 L2 本群动态事实与跨组黑话表可视化管理面板。 */
export function TeamFactsPanel({ binding }: { binding: DingtalkBinding }) {
  const desktop = useWorkspace((state) => state.runtimeTarget) === "desktop";
  const client = useQueryClient();
  const queryKey = ["dingtalk", "team-facts", binding.id] as const;
  const [form, setForm] = useState<FormState>(EMPTY_FORM);
  const [editingKey, setEditingKey] = useState<string | null>(null);

  const list = useQuery({
    queryKey,
    queryFn: () => dingtalkListTeamFacts(binding.id),
    enabled: desktop && Boolean(binding.id),
    retry: false,
  });

  const save = useMutation({
    mutationFn: async (payload: DingtalkTeamFactUpsert & { replaceId?: string }) => {
      const { replaceId, ...upsert } = payload;
      const saved = await dingtalkUpsertTeamFact(binding.id, upsert);
      if (replaceId && replaceId !== saved.id) {
        await dingtalkRemoveTeamFact(replaceId).catch(() => undefined);
      }
      return saved;
    },
    onSuccess: async (saved) => {
      setForm(EMPTY_FORM);
      setEditingKey(null);
      toast.success(`已保存「${saved.key}」（v${saved.revision}）`);
      await client.invalidateQueries({ queryKey });
    },
    onError: (error) => toast.error("词条保存失败", { description: error instanceof Error ? error.message : String(error) }),
  });

  const remove = useMutation({
    mutationFn: (id: string) => dingtalkRemoveTeamFact(id),
    onSuccess: async (_result, id) => {
      client.setQueryData<DingtalkTeamFact[]>(queryKey, (current) => current?.filter((item) => item.id !== id));
      toast.success("已删除词条");
      await client.invalidateQueries({ queryKey });
    },
    onError: (error) => toast.error("词条删除失败", { description: error instanceof Error ? error.message : String(error) }),
  });

  if (!desktop || !binding.id) return null;

  const facts = list.data ?? [];
  const busy = save.isPending || remove.isPending;

  const submit = () => {
    const key = form.key.trim();
    const value = form.value.trim();
    if (!key || !value) {
      toast.error("请填写名称和对应说明");
      return;
    }
    const parsedTtl = form.ttlDays.trim() ? Number(form.ttlDays.trim()) : undefined;
    if (parsedTtl !== undefined && (!Number.isFinite(parsedTtl) || parsedTtl < 1 || parsedTtl > 365)) {
      toast.error("有效天数需为 1 至 365 之间的整数");
      return;
    }
    save.mutate({
      category: form.category,
      key,
      value,
      ...(form.branch.trim() && { branch: form.branch.trim() }),
      projectWide: form.projectWide,
      ...(parsedTtl !== undefined && { ttlDays: Math.round(parsedTtl) }),
      ...(editingKey ? { replaceId: editingKey } : {}),
    });
  };

  const startEdit = (item: DingtalkTeamFact) => {
    setEditingKey(item.id);
    const remainingDays = item.expiresAt
      ? Math.max(1, Math.min(365, Math.ceil((item.expiresAt - Date.now()) / (24 * 60 * 60 * 1000))))
      : undefined;
    setForm({
      category: item.category,
      key: item.key,
      value: item.value,
      branch: item.branch ?? "",
      projectWide: item.conversationId === "*",
      ttlDays: remainingDays ? String(remainingDays) : "",
    });
  };

  return (
    <Disclosure
      title={`动态事实与黑话表 · ${facts.length} 条 · ${binding.title || "这个群"}`}
      className="mt-3 border-t border-line pt-3"
    >
      <div className="flex flex-col gap-3 py-2 text-xs">
        <p className="text-ink-3">
          用于消除跨组黑话（如「老支付弹窗」→ 真实组件路径）和动态发版基线（如「4.35」→ <code>release/4.35</code>）。起草与分支路由会自动引用；手动录入优先级最高。
        </p>

        {list.isError ? (
          <p role="alert" className="text-negative">读取失败：{String(list.error)}</p>
        ) : facts.length === 0 ? (
          <p className="rounded-md border border-dashed border-line px-3 py-2 text-ink-3">
            {list.isPending ? "正在读取本群动态事实…" : "还没有词条。群里宣布发版分支时会自动沉淀，也可以直接在下面手工录入。"}
          </p>
        ) : (
          <ul className="flex flex-col gap-1.5" aria-label="已记录的动态事实与术语">
            {facts.map((item) => (
              <li
                key={item.id}
                className="flex flex-wrap items-start gap-2 rounded-md border border-line bg-fill/20 px-2.5 py-2"
              >
                <span className="inline-flex shrink-0 items-center rounded bg-accent/10 px-1.5 py-0.5 text-2xs font-medium text-accent">
                  {CATEGORY_LABEL[item.category]}
                </span>
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-medium text-ink-1">{item.key}</span>
                    <span className="text-ink-3">→</span>
                    <span className="break-words text-ink-2">{item.value}</span>
                  </div>
                  <div className="flex flex-wrap items-center gap-2 text-2xs text-ink-3">
                    {item.branch ? <code className="rounded bg-fill px-1 py-px text-ink-2">分支 {item.branch}</code> : null}
                    <span>{item.conversationId === "*" ? "同项目跨群通用" : "仅本群生效"}</span>
                    <span>{AUTHORITY_LABEL[item.authority] ?? item.authority} · v{item.revision}</span>
                    <span className="tabular-nums">{relativeFromNow(item.updatedAt)}</span>
                    {item.previousValue ? <span title={`上一版本：${item.previousValue}`}>已覆盖旧值</span> : null}
                  </div>
                </div>
                <span className="ml-auto flex shrink-0 items-center gap-1">
                  <SecondaryButton disabled={busy} onClick={() => startEdit(item)}>编辑</SecondaryButton>
                  <button
                    type="button"
                    aria-label={`删除词条 ${item.key}`}
                    title="删除词条"
                    disabled={busy}
                    onClick={() => remove.mutate(item.id)}
                    className="grid size-6 place-items-center rounded text-ink-3 hover:bg-fill-strong hover:text-ink-1 disabled:opacity-40"
                  >
                    ×
                  </button>
                </span>
              </li>
            ))}
          </ul>
        )}

        <div className="flex flex-col gap-2 rounded-md border border-line p-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <Select
              label="词条类型"
              value={form.category}
              options={CATEGORY_OPTIONS}
              onChange={(category) => setForm((current) => ({ ...current, category: category as DingtalkTeamFact["category"] }))}
            />
            <Input
              aria-label="词条名称"
              value={form.key}
              placeholder={form.category === "release_branch" ? "简称，如 4.35 / 本周封版" : "黑话或模块名，如 老支付弹窗"}
              onChange={(event) => setForm((current) => ({ ...current, key: event.target.value }))}
              className="w-44"
            />
            <Input
              aria-label="词条说明"
              value={form.value}
              placeholder={form.category === "release_branch" ? "说明，如 本周紧急修复统一合入 release/4.35" : "映射到真实代码路径、组件或负责组"}
              onChange={(event) => setForm((current) => ({ ...current, value: event.target.value }))}
              className="min-w-56 flex-1"
            />
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <Input
              aria-label="关联分支（可选）"
              value={form.branch}
              placeholder="关联 Git 分支（可选，如 release/4.35）"
              onChange={(event) => setForm((current) => ({ ...current, branch: event.target.value }))}
              className="w-56 font-mono"
            />
            <Input
              aria-label="有效天数（可选）"
              type="number"
              min={1}
              max={365}
              value={form.ttlDays}
              placeholder={form.category === "release_branch" ? "有效天数（默认 21）" : "有效天数（留空长期）"}
              onChange={(event) => setForm((current) => ({ ...current, ttlDays: event.target.value }))}
              className="w-36"
            />
            <label className="flex items-center gap-1.5 text-ink-3" title="开启后同一项目目录绑定的所有群均可使用该词条">
              同项目跨群通用
              <Toggle
                label="同项目跨群通用"
                on={form.projectWide}
                onChange={(projectWide) => setForm((current) => ({ ...current, projectWide }))}
              />
            </label>
            <span className="ml-auto flex items-center gap-1.5">
              {editingKey ? (
                <SecondaryButton disabled={busy} onClick={() => { setForm(EMPTY_FORM); setEditingKey(null); }}>
                  取消编辑
                </SecondaryButton>
              ) : null}
              <SecondaryButton disabled={busy || !form.key.trim() || !form.value.trim()} onClick={submit}>
                {editingKey ? "更新词条" : "新增词条"}
              </SecondaryButton>
            </span>
          </div>
        </div>
      </div>
    </Disclosure>
  );
}
