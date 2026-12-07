import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Button, Disclosure, Group, Input, Row, Segmented, Select, Slider, TextArea, Toggle } from "../../../shared/ui/controls";
import { useWorkspace } from "../../../lib/store";
import { useProjects, activeProjects, projectRoots } from "../../../lib/projects";
import { ProjectPicker } from "../../channels/ProjectPicker";
import { SkillPicker } from "../../dingtalk/SkillPicker";
import { EmployeePanel } from "../../dingtalk/EmployeePanel";
import { toast } from "../../../shared/ui/toast";
import { Plus, Trash } from "../../../shared/ui/icons";
import {
  DINGTALK_GROUPS_KEY,
  DINGTALK_INBOX_KEY,
  DINGTALK_STATUS_KEY,
  dingtalkGroups,
  dingtalkInbox,
  dingtalkInstall,
  dingtalkLogin,
  dingtalkLogout,
  dingtalkMemoryClear,
  dingtalkSaveConfig,
  dingtalkSkills,
  dingtalkStatus,
  type DingtalkBinding,
  type DingtalkConfig,
} from "../../../lib/dingtalk";
import { STATUS_LABEL, MODE_LABEL, effectiveMode, effectiveSkills, listenerText } from "../../dingtalk/model/draft";
import { curateAllMemory } from "../../dingtalk/model/curateMemory";
import { isolatedTurn } from "../../channels/channelRuntime";

/**
 * 钉钉桥接的设置页。核心是最后那一组：**每个群对应一个项目**——@ 你的消息在那个项目里
 * 开会话起草，agent 才知道问题属于哪个项目。其余是「怎么回、什么时候不回」的闸。
 */

const AI_TAG_OPTIONS = [
  { value: "auto", label: "自动发的才带" },
  { value: "always", label: "都带" },
  { value: "never", label: "都不带" },
];

/** 这个项目是单 root 还是多 root：agent 会拿到全部 root，这里说清楚，免得用户以为附加目录没带上。 */
function RootsNote({ cwd, roots }: { cwd: string; roots: ReturnType<typeof projectRoots> }) {
  if (roots.length <= 1) return <span className="text-ink-3">单 root：<code>{cwd.split("/").filter(Boolean).at(-1) || cwd}</code></span>;
  return (
    <span className="text-ink-3" title={roots.join("\n")}>
      多 root 项目：主目录 + {roots.length - 1} 个附加 root
      <span className="ml-1 max-w-[16rem] inline-block truncate align-bottom font-mono">（{roots.slice(1).join("，")}）</span>
    </span>
  );
}

function newBinding(cwd: string, conversationId = "", title = ""): DingtalkBinding {
  return { id: "", conversationId, title, cwd, enabled: true, mode: "", permission: "readonly", allowedSenders: [], allowCode: false, sessionPath: "" };
}

/** 用户目录里的技能：默认技能只能从这里选，它不知道会落在哪个项目。 */
const userSkills = () => dingtalkSkills().catch(() => []);

/** 一个群的技能：跟随全局默认，或者从用户目录 + 这个项目的技能里挑。 */
function BindingSkills({ binding, draft, roots, onChange }: { binding: DingtalkBinding; draft: DingtalkConfig; roots: string[]; onChange: (next: Partial<DingtalkBinding>) => void }) {
  const desktop = useWorkspace((state) => state.runtimeTarget === "desktop");
  const catalog = useQuery({ queryKey: ["dingtalk", "skills", binding.cwd, roots], queryFn: () => dingtalkSkills(binding.cwd, roots), enabled: desktop, staleTime: 5 * 60_000 });
  const own = binding.skills !== undefined;
  const effective = effectiveSkills(draft, binding);
  const name = binding.title || "这个群";
  return (
    <div className="mt-3 flex flex-wrap items-start gap-3 text-xs">
      <span className="mt-2 text-ink-3">技能</span>
      <Segmented
        label={`${name}的技能`}
        value={own ? "own" : ""}
        options={[{ value: "", label: "跟随默认" }, { value: "own", label: "本群指定" }]}
        onChange={(value) => onChange(value === "own" ? { skills: effective } : { skills: undefined })}
      />
      {own ? (
        <SkillPicker skills={catalog.data ?? []} selected={binding.skills ?? []} onChange={(skills) => onChange({ skills })} label={`${name}的技能`} />
      ) : (
        <span className="mt-2 text-ink-3">→ {effective.length ? effective.join("、") : "不用技能"}</span>
      )}
    </div>
  );
}

// Apply only the fields changed in the form. Runtime session paths and changes from
// the paired inbox can arrive while the user is editing an unrelated field.
function changedFields<T extends object>(base: T, edited: T): Partial<T> {
  const changes: Partial<T> = {};
  for (const key of Object.keys(edited) as (keyof T)[]) {
    if (JSON.stringify(edited[key]) !== JSON.stringify(base[key])) changes[key] = edited[key];
  }
  return changes;
}

function rebaseDraft(saved: DingtalkConfig, base: DingtalkConfig, draft: DingtalkConfig): DingtalkConfig {
  const bindings = saved.bindings.flatMap((live) => {
    const original = base.bindings.find((item) => item.id === live.id);
    if (!original) return [live];
    const edited = draft.bindings.find((item) => item.id === live.id);
    return edited ? [{ ...live, ...changedFields(original, edited), sessionPath: live.sessionPath }] : [];
  });
  bindings.push(...draft.bindings.filter((item) => !item.id));
  return { ...saved, ...changedFields(base, draft), bindings };
}

export function DingtalkSettingsPage() {
  const desktop = useWorkspace((state) => state.runtimeTarget === "desktop");
  const cwd = useWorkspace((state) => state.cwd);
  const { projects } = useProjects();
  const queryClient = useQueryClient();
  const status = useQuery({ queryKey: DINGTALK_STATUS_KEY, queryFn: () => dingtalkStatus(true), enabled: desktop });
  const inbox = useQuery({ queryKey: DINGTALK_INBOX_KEY, queryFn: dingtalkInbox, enabled: desktop });
  // 我加入的群：登录了才列得出来；列不出来就手抄 openConversationId。
  const owner = status.data?.auth.authenticated ? status.data.auth.ownerProfile : undefined;
  const groups = useQuery({
    queryKey: [...DINGTALK_GROUPS_KEY, owner ?? ""],
    queryFn: () => dingtalkGroups(owner),
    enabled: desktop && Boolean(status.data?.dws.installed && owner),
    staleTime: 10 * 60_000,
  });
  const skills = useQuery({ queryKey: ["dingtalk", "skills", "user"], queryFn: userSkills, enabled: desktop, staleTime: 5 * 60_000 });
  const [draft, setDraft] = useState<DingtalkConfig | null>(null);
  const [busy, setBusy] = useState("");

  const saved = status.data?.config;
  const lastSaved = useRef<DingtalkConfig | undefined>(undefined);
  useEffect(() => {
    if (!saved) return;
    const base = lastSaved.current;
    lastSaved.current = saved;
    setDraft((current) => current && base && current !== base ? rebaseDraft(saved, base, current) : saved);
  }, [saved]);
  const dirty = Boolean(draft && saved && JSON.stringify(draft) !== JSON.stringify(saved));
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: DINGTALK_STATUS_KEY });
    void queryClient.invalidateQueries({ queryKey: DINGTALK_INBOX_KEY });
  };

  const myGroups = useMemo(() => (groups.data ?? []).filter((group) => !draft?.bindings.some((binding) => binding.conversationId === group.conversationId)), [groups.data, draft?.bindings]);
  const groupOptions = (includeUnbound: boolean) => [
    { value: "", label: groups.isLoading ? "正在读取群列表…" : myGroups.length ? "从我的群里选…" : "没有可选的群", disabled: true },
    ...myGroups.map((group) => ({ value: group.conversationId, label: group.title || group.conversationId })),
    ...(includeUnbound && inbox.data?.some((r) => owner && r.ownerProfile === owner && r.status === "unbound" && !myGroups.some((g) => g.conversationId === r.conversationId))
      ? [{ value: "__unbound__", label: "收件箱里还有没绑定的群，见下方 ↓", disabled: true }]
      : []),
  ];
  const addFromGroup = (conversationId: string) => {
    if (!draft || !conversationId) return;
    const group = (groups.data ?? []).find((item) => item.conversationId === conversationId);
    const fromInbox = inbox.data?.find((r) => r.ownerProfile === owner && r.conversationId === conversationId)?.title;
    patch({ bindings: [...draft.bindings, newBinding(fallbackCwd, conversationId, group?.title || fromInbox || "")] });
  };
  const unboundGroups = useMemo(() => {
    const seen = new Map<string, string>();
    for (const record of inbox.data ?? []) {
      if (owner && record.ownerProfile === owner && record.status === "unbound" && !seen.has(record.conversationId)) seen.set(record.conversationId, record.title);
    }
    return [...seen].map(([conversationId, title]) => ({ value: conversationId, label: title ? `${title}（${conversationId.slice(0, 8)}…）` : conversationId }));
  }, [inbox.data, owner]);

  const patch = (next: Partial<DingtalkConfig>) => setDraft((current) => (current ? { ...current, ...next } : current));
  const patchBinding = (index: number, next: Partial<DingtalkBinding>) =>
    setDraft((current) => (current ? { ...current, bindings: current.bindings.map((binding, i) => (i === index ? { ...binding, ...next } : binding)) } : current));

  const save = async () => {
    if (!draft) return;
    setBusy("save");
    try {
      const result = await dingtalkSaveConfig(draft);
      lastSaved.current = result;
      setDraft(result);
      refresh();
      toast.success("钉钉设置已保存", { description: result.enabled ? listenerText(status.data?.listener ?? { state: "stopped", error: "", retryIn: null, lastEventAt: null }) : "桥接现在是关着的", showTimestamp: false });
    } catch (error) {
      toast.error("没保存成功", { description: error instanceof Error ? error.message : String(error) });
    } finally {
      setBusy("");
    }
  };

  const curate = () => {
    if (!draft) return;
    setBusy("memory-curate");
    void curateAllMemory(draft.bindings, isolatedTurn)
      .then((result) => {
        refresh();
        const description = result.groups
          ? `${result.groups} 个群，agent 清掉 ${result.dropped} 条${result.notes.length ? `；${result.notes.join("；")}` : ""}`
          : "账本里还没有可整理的问答";
        toast.success("记忆整理完了", { description, showTimestamp: false });
      })
      .catch((error) => toast.error("整理记忆没完成", { description: error instanceof Error ? error.message : String(error) }))
      .finally(() => setBusy(""));
  };

  const act = (name: string, task: () => Promise<unknown>, done: string) => {
    setBusy(name);
    void task()
      .then(() => {
        refresh();
        if (done) toast.success(done);
      })
      .catch((error) => toast.error(error instanceof Error ? error.message : String(error)))
      .finally(() => setBusy(""));
  };

  if (!draft || !status.data) {
    if (desktop && status.isError) return <p className="settings-empty-note" role="alert">读取钉钉设置失败：{String(status.error)}</p>;
    return <p className="settings-empty-note">{desktop ? "正在读取…" : "请在电脑端管理钉钉桥接。dws 和会话都跑在运行 Pi 的电脑上。"}</p>;
  }
  const { dws, auth, listener, login, install, memoryStatus } = status.data;
  // 新建绑定默认落在项目列表的第一个；当前目录只有在它本身是个项目时才算（家目录不算）。
  const fallbackCwd = activeProjects(projects).find((item) => item.path === cwd)?.path ?? activeProjects(projects)[0]?.path ?? cwd;

  return (
    <div className="flex flex-col gap-6">
      <Group title="连接" description="钉钉这一侧用官方开源的 dws 命令行，以你本人的身份收发：机器人收不到「@ 你本人」的消息，个人事件订阅可以。">
        <Row label="dws 命令行" anchorId="dingtalk-dws" description={dws.installed ? `${dws.version ?? ""} ${dws.managed ? "· Orbit 自己装的那份" : ""}` : dws.error || "没有找到 dws"}>
          <Input aria-label="dws 路径" value={draft.dwsPath} placeholder={dws.installed ? dws.path : "留空自动查找；或填 /path/to/dws"} onChange={(event) => patch({ dwsPath: event.target.value })} className="w-72" />
          {!dws.installed ? (
            <Button variant="outline" disabled={busy !== ""} onClick={() => act("install", dingtalkInstall, "")}>
              {install.state === "running" ? "正在安装…" : "安装到 Orbit"}
            </Button>
          ) : null}
          {install.state === "running" ? <span className="text-xs text-ink-3">{install.message}</span> : null}
          {install.state === "failed" ? <span className="text-xs text-[var(--color-negative,#dc2626)]">{install.message}</span> : null}
        </Row>
        {dws.installed ? (
          <Row label="钉钉账号" description={auth.authenticated ? auth.who || "已登录" : auth.failed ? `登录状态未知：${auth.message}` : "还没有登录"} anchorId="dingtalk-account">
            {auth.authenticated ? (
              <Button variant="outline" disabled={busy !== "" || !owner || draft.profile !== saved?.profile || draft.dwsPath !== saved?.dwsPath} onClick={() => act("logout", () => dingtalkLogout(owner), "已退出当前账号")}>
                退出登录
              </Button>
            ) : (
              <Button variant="outline" disabled={busy !== "" || login.state === "running" || draft.profile !== saved?.profile || draft.dwsPath !== saved?.dwsPath} onClick={() => act("login", dingtalkLogin, "")}>
                {login.state === "running" ? "等浏览器里授权…" : "登录钉钉"}
              </Button>
            )}
            {login.state === "running" ? <span className="text-xs text-ink-3">{login.message}</span> : null}
            {login.state === "failed" ? <span className="text-xs text-[var(--color-negative,#dc2626)]">{login.message}</span> : null}
          </Row>
        ) : null}
        <Row label="监听 @ 我" description={saved?.enabled ? listenerText(listener) : "监听已关闭，新消息不会入队。"}>
          <Toggle label="监听 @ 我" on={draft.enabled} onChange={(enabled) => patch({ enabled })} />
        </Row>
        <Row label="dws profile" description="钉钉多组织时可指定账号；保存后用于登录、退出和群列表。">
          <Input aria-label="dws profile" value={draft.profile} placeholder="default" onChange={(event) => patch({ profile: event.target.value })} className="w-52" />
        </Row>
      </Group>

      <Group title="回复方式" description="两种模式都会先在群绑定的项目里起草。会话默认只读，权限由群绑定决定。">
        <Row label="默认回复方式" anchorId="dingtalk-mode" description="未单独配置的群使用这个设置。">
          <Segmented label="默认回复方式" value={draft.mode} options={[{ value: "auto", label: MODE_LABEL.auto }, { value: "draft", label: MODE_LABEL.draft }]} onChange={(mode) => patch({ mode })} />
        </Row>
        <Row label="自动发送的把握阈值" description="低于这个把握值的草稿留给你确认。">
          <Slider label="把握阈值" value={draft.minConfidence} display={`${Math.round(draft.minConfidence * 100)}%`} min={0.5} max={1} step={0.05} onChange={(minConfidence) => patch({ minConfidence })} />
        </Row>
        <Row label="回复形式" description="引用原消息时钉钉会把回复挂在对方那条下面。">
          <Segmented label="回复形式" value={draft.replyStyle} options={[{ value: "plain", label: "普通消息" }, { value: "quote", label: "引用原消息" }]} onChange={(replyStyle) => patch({ replyStyle: replyStyle as DingtalkConfig["replyStyle"] })} />
        </Row>
        <Row label="@ 提问的人">
          <Toggle label="@ 提问的人" on={draft.atSender} onChange={(atSender) => patch({ atSender })} />
        </Row>
        <Row
          label="默认技能"
          anchorId="dingtalk-default-skills"
          description="数字员工的行为规范（Agent Skills，SKILL.md）。没单独指定的群用这一份：起草时按技能的「判断」标准区分聊天、需求和要本人决定的事；需要开发时，开发会话开工前先读完整规范，按它的流程实现、验证、提 MR。这里只能选用户目录里的技能；项目仓库里的技能在群绑定里选。"
        >
          <SkillPicker skills={skills.data ?? []} selected={draft.defaultSkills ?? []} onChange={(defaultSkills) => patch({ defaultSkills })} label="默认技能" />
        </Row>
        <Row label="钉钉的 AI 角标" description="钉钉会给由 AI 生成的消息打角标。">
          <Select label="AI 角标" value={draft.aiTag} options={AI_TAG_OPTIONS} onChange={(aiTag) => patch({ aiTag: aiTag as DingtalkConfig["aiTag"] })} />
        </Row>
        <Row
          label="群聊记录"
          anchorId="dingtalk-context"
          description="每条 @ 都带三层（照 Mastra Memory 的做法）：群里最近几条总是带，不管相关不相关；这条 @ 之前、之后各几句；再往前翻一段，按用词相关度找几条，每条各带前后一句，命中的那行用 ▶ 标给 agent。数字员工自己的回复标着「我」。哪一层填 0 就关掉。"
        >
          <Slider label="最近几条" value={draft.contextMessages} display={`最近 ${draft.contextMessages} 条`} min={0} max={30} onChange={(contextMessages) => patch({ contextMessages })} />
          <Slider label="@ 之前几句" value={draft.contextBefore ?? 3} display={`@ 前 ${draft.contextBefore ?? 3} 句`} min={0} max={20} onChange={(contextBefore) => patch({ contextBefore })} />
          <Slider label="@ 之后几句" value={draft.contextAfter ?? 1} display={`@ 后 ${draft.contextAfter ?? 1} 句`} min={0} max={10} onChange={(contextAfter) => patch({ contextAfter })} />
          <Slider label="相关片段" value={draft.contextRecall ?? 3} display={`相关 ${draft.contextRecall ?? 3} 条`} min={0} max={10} onChange={(contextRecall) => patch({ contextRecall })} />
          <Slider label="往前翻多少条" value={draft.contextWindow ?? 80} display={`往前翻 ${draft.contextWindow ?? 80} 条`} min={10} max={200} step={10} onChange={(contextWindow) => patch({ contextWindow })} />
        </Row>
        <Row label="项目记忆" description="按钉钉账号保留已发送的问答。起草时参考同群同项目的人工确认问答，以及你保存的可跨群个人经验。记不记由起草会话的 agent 判断；「整理记忆」让 agent 过一遍账本，清掉骂人、刷屏、乱码和过时的条目（账本每多 20 条也会自动整理一次）。">
          <Toggle label="项目记忆" on={draft.memory} onChange={(memory) => patch({ memory })} />
          <Button variant="outline" disabled={busy !== "" || !draft.memory} onClick={curate}>{busy === "memory-curate" ? "整理中…" : "整理记忆"}</Button>
          <Button variant="outline" disabled={busy !== ""} onClick={() => act("memory-clear", dingtalkMemoryClear, "记忆已清空")}>清空记忆</Button>
          {memoryStatus ? <span className="text-xs text-ink-3">本机 {memoryStatus.local} 条 · 排查方法 {memoryStatus.learned ?? 0} 条 · 已索引 {memoryStatus.indexed} 条</span> : null}
          {memoryStatus?.error && draft.memory && (draft.hindsightPersonal || draft.bindings.some((binding) => binding.hindsight)) ? <span className="text-xs text-ink-3">{memoryStatus.error}</span> : null}
        </Row>
        <Row label="自动学习排查方法" description="钉钉起草时记录实际读过的依据，发送成功后保存。跨群只带入本次工作区能核对的源码位置和原文。">
          <Toggle label="自动学习排查方法" on={draft.learnFromDrafts !== false} disabled={!draft.memory} onChange={(learnFromDrafts) => patch({ learnFromDrafts })} />
        </Row>
        <Row label="个人经验语义检索" description="用本机 Hindsight 检索同一账号保存的经验。服务不可用时，仍可按关键词找回。">
          <Toggle label="个人经验语义检索" on={Boolean(draft.hindsightPersonal)} disabled={!draft.memory} onChange={(hindsightPersonal) => patch({ hindsightPersonal })} />
        </Row>
        <Row label="回复长度上限" description="超过会截断。钉钉纯文本消息放不下长文。">
          <Slider label="回复长度上限" value={draft.maxReplyChars} display={`${draft.maxReplyChars} 字`} min={200} max={4000} step={100} onChange={(maxReplyChars) => patch({ maxReplyChars })} />
        </Row>
        <Row label="不回骂人和刷屏" anchorId="dingtalk-junk-filter" description="开着时，起草会话的 agent 可以把一条 @ 判为 ignore——骂人、脏话、刷屏、广告、乱码——记为已忽略，不回也不进记忆（要回就点「重新起草」）。寒暄、致谢、确认、闲聊都照常回、照常记：群里说的话都是这个群的语境。判断靠理解，不靠词表。">
          <Toggle label="不回骂人和刷屏" on={draft.junkFilter !== false} onChange={(junkFilter) => patch({ junkFilter })} />
        </Row>
        <Row label="没绑定项目的群 @ 你" description="「进收件箱」：消息留下，等你绑定项目再处理；「忽略」：当没看见。">
          <Segmented label="未绑定群" value={draft.unbound} options={[{ value: "inbox", label: "进收件箱" }, { value: "ignore", label: "忽略" }]} onChange={(unbound) => patch({ unbound: unbound as DingtalkConfig["unbound"] })} />
        </Row>
      </Group>

      <Group title="限额" description="防止一波 @ 把模型和你自己的会话都挤掉。">
        <Row label="每个群每小时最多起草" description="超出的消息记为已忽略，不耗 token。">
          <Slider label="每小时起草上限" value={draft.maxRunsPerHour} display={`${draft.maxRunsPerHour} 次`} min={1} max={60} onChange={(maxRunsPerHour) => patch({ maxRunsPerHour })} />
        </Row>
        <Row label="每个群每小时最多自动回复" description="只管自动发的；你手动确认的不算。">
          <Slider label="每小时自动回复上限" value={draft.maxRepliesPerHour} display={`${draft.maxRepliesPerHour} 条`} min={1} max={60} onChange={(maxRepliesPerHour) => patch({ maxRepliesPerHour })} />
        </Row>
        <Row label="消息多久之内还算新鲜" description="电脑睡了一觉醒来，一小时前的 @ 就不该再答。">
          <Slider label="消息时效" value={draft.maxMessageAgeSecs} display={`${Math.round(draft.maxMessageAgeSecs / 60)} 分钟`} min={60} max={3600} step={60} onChange={(maxMessageAgeSecs) => patch({ maxMessageAgeSecs })} />
        </Row>
        <Row label="一轮起草最多等多久" description="超时就记为失败；会话还在侧栏里，可以点进去看。">
          <Slider label="起草超时" value={draft.turnTimeoutSecs} display={`${Math.round(draft.turnTimeoutSecs / 60)} 分钟`} min={60} max={1800} step={30} onChange={(turnTimeoutSecs) => patch({ turnTimeoutSecs })} />
        </Row>
      </Group>

      <Group
        title={`群 ↔ 项目${draft.bindings.length ? `（${draft.bindings.length}）` : ""}`}
        description="每个钉钉群对应一个项目：群里 @ 你的消息，Orbit 在这个项目里开会话起草，agent 才知道问题属于哪个项目。多 root 项目的附加 root 按项目配置一并交给 agent（和普通会话一样），只读围栏也放开到它们。群的 openConversationId 在第一次 @ 你时会自动出现在收件箱里。"
        action={
          <span className="flex items-center gap-2">
            <Select label="从我的群里选" value="" className="max-w-56" options={groupOptions(true)} onChange={addFromGroup} />
            <Button variant="outline" onClick={() => patch({ bindings: [...draft.bindings, newBinding(fallbackCwd)] })}>
              <Plus className="size-3.5" /> 手动添加
            </Button>
          </span>
        }
      >
        {!draft.bindings.length ? (
          <div data-setting-id="dingtalk-bindings" className="flex flex-wrap items-center gap-2 px-4 py-3 text-xs text-ink-3">
            还没有绑定。
            {unboundGroups.length ? (
              <Select
                label="从收件箱里选一个群"
                value=""
                className="max-w-72"
                options={[{ value: "", label: "从收件箱里选一个群…", disabled: true }, ...unboundGroups]}
                onChange={addFromGroup}
              />
            ) : null}
          </div>
        ) : (
          <div data-setting-id="dingtalk-bindings" className="divide-y divide-line">
            {draft.bindings.map((binding, index) => {
              return (
                <div key={binding.id || `new-${index}`} className="px-4 py-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <Input aria-label="群名" value={binding.title} placeholder={groups.data?.find((group) => group.conversationId === binding.conversationId)?.title || "群名（备注用）"} onChange={(event) => patchBinding(index, { title: event.target.value })} className="w-48" />
                    <Input aria-label="openConversationId" value={binding.conversationId} placeholder="群的 openConversationId" onChange={(event) => patchBinding(index, { conversationId: event.target.value })} className="w-72 font-mono" />
                    <span className="ml-auto flex items-center gap-2">
                      <Toggle label={`启用 ${binding.title || "这个群"}`} on={binding.enabled} onChange={(enabled) => patchBinding(index, { enabled })} />
                      <button type="button" aria-label="删除这个绑定" title="删除这个绑定" onClick={() => patch({ bindings: draft.bindings.filter((_, i) => i !== index) })} className="grid size-7 place-items-center rounded-md text-ink-3 hover:bg-fill-strong hover:text-ink-1">
                        <Trash className="size-3.5" strokeWidth={1.75} />
                      </button>
                    </span>
                  </div>
                  <div className="mt-3 flex flex-wrap items-center gap-4 text-xs">
                    <span className="flex items-center gap-2 text-ink-3">
                      项目
                      <ProjectPicker value={binding.cwd} onChange={(path) => patchBinding(index, { cwd: path })} />
                    </span>
                    <RootsNote cwd={binding.cwd} roots={projectRoots(activeProjects(projects).find((item) => item.path === binding.cwd) ?? { path: binding.cwd, name: "" })} />
                    {binding.sessionPath ? <span className="text-ink-3" title={binding.sessionPath}>最近起草会话 {binding.sessionPath.split("/").at(-1)}</span> : null}
                  </div>
                  <div className="mt-3 flex flex-wrap items-center gap-4 text-xs">
                    <label className="flex items-center gap-2">
                      <span className="text-ink-3">模式</span>
                      <Segmented
                        label="群的模式"
                        value={binding.mode}
                        options={[{ value: "", label: "跟随全局" }, { value: "auto", label: MODE_LABEL.auto }, { value: "draft", label: MODE_LABEL.draft }]}
                        onChange={(mode) => patchBinding(index, { mode })}
                      />
                      <span className="text-ink-3">→ {MODE_LABEL[effectiveMode(draft, binding)]}</span>
                    </label>
                    <label className="flex items-center gap-2">
                      <span className="text-ink-3">起草会话</span>
                      <Segmented
                        label="会话权限"
                        value={binding.permission}
                        options={[{ value: "readonly", label: "只读" }, { value: "full", label: "全部工具" }]}
                        onChange={(permission) => patchBinding(index, { permission: permission as DingtalkBinding["permission"] })}
                      />
                    </label>
                    <label className="flex items-center gap-2">
                      <span className="text-ink-3">允许代码块</span>
                      <Toggle label="允许代码块" on={binding.allowCode} onChange={(allowCode) => patchBinding(index, { allowCode })} />
                    </label>
                    <label className="flex items-center gap-2">
                      <span className="text-ink-3">Hindsight 语义记忆</span>
                      <Toggle label={`Hindsight 语义记忆 · ${binding.title || "这个群"}`} on={Boolean(binding.hindsight)} disabled={!draft.memory} onChange={(hindsight) => patchBinding(index, { hindsight })} />
                    </label>
                  </div>
                  <BindingSkills
                    binding={binding}
                    draft={draft}
                    roots={projectRoots(activeProjects(projects).find((item) => item.path === binding.cwd) ?? { path: binding.cwd, name: "" })}
                    onChange={(next) => patchBinding(index, next)}
                  />
                  <Disclosure title="任务参考（可选）" className="mt-3">
                    <div className="grid max-w-lg gap-2 pl-5 text-xs text-ink-2">
                      <label>补充说明
                        <TextArea aria-label="任务补充说明" rows={2} maxLength={4000} value={binding.taskInstructions ?? ""} placeholder="例如要参考的分支、项目规范或验收命令" onChange={event => patchBinding(index, { taskInstructions: event.target.value })} />
                      </label>
                      <div className="flex items-center gap-2">
                        附上项目目录对应的 GitLab 链接
                        <Toggle label="附上 GitLab 项目链接" on={Boolean(binding.includeGitlab)} onChange={includeGitlab => patchBinding(index, { includeGitlab })} />
                      </div>
                    </div>
                  </Disclosure>
                  <div className="mt-3 flex flex-wrap items-center gap-2 text-xs">
                    <span className="text-ink-3">只响应这些人</span>
                    <Input aria-label="发送人名单" value={binding.allowedSenders.join(", ")} placeholder="留空 = 群里任何人；填 openDingTalkId，多个用逗号分开" onChange={(event) => patchBinding(index, { allowedSenders: event.target.value.split(/[,，\s]+/).filter(Boolean) })} className="w-96 max-w-full" />
                  </div>
                  {binding.id ? <EmployeePanel key={binding.id} binding={binding} owner={owner} /> : null}
                </div>
              );
            })}
          </div>
        )}
        {unboundGroups.length && draft.bindings.length ? (
          <div className="flex flex-wrap items-center gap-2 border-t border-line px-4 py-2.5 text-xs text-ink-3">
            收件箱里还有没绑定的群：
            <Select
              label="从收件箱里选一个群"
              value=""
              className="max-w-72"
              options={[{ value: "", label: "选一个群…", disabled: true }, ...unboundGroups.filter((group) => !draft.bindings.some((binding) => binding.conversationId === group.value))]}
              onChange={addFromGroup}
            />
          </div>
        ) : null}
      </Group>

      <div className="sticky bottom-0 -mx-5 flex items-center gap-3 border-t border-line bg-background/90 px-5 py-3 @min-[560px]/settings:-mx-8 @min-[560px]/settings:px-8">
        <span className="text-xs text-ink-3">{dirty ? "有没保存的修改" : "所有修改都已保存"}</span>
        <span className="ml-auto flex items-center gap-2">
          <Button variant="ghost" disabled={!dirty || busy !== ""} onClick={() => setDraft(saved ?? null)}>
            放弃修改
          </Button>
          <Button disabled={!dirty || busy !== ""} onClick={() => void save()}>
            保存
          </Button>
        </span>
      </div>
      <p className="text-2xs text-ink-3">状态说明：{Object.values(STATUS_LABEL).join(" / ")}</p>
    </div>
  );
}

export default DingtalkSettingsPage;
