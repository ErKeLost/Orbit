import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Button, Disclosure, Group, Input, Row, Segmented, Select, Slider, TextArea, Toggle } from "../../../shared/ui/controls";
import { useWorkspace } from "../../../lib/store";
import { listProviderProfiles } from "../../../lib/rpc-projects";
import { invoke } from "../../../lib/native";
import { useProjects, activeProjects, pathFolderName, projectRoots } from "../../../lib/projects";
import { ProjectPicker } from "../../channels/ProjectPicker";
import { SkillPicker } from "../../dingtalk/SkillPicker";
import { EmployeePanel, type EmployeeDraftCache } from "../../dingtalk/EmployeePanel";
import { TeamFactsPanel } from "../../dingtalk/TeamFactsPanel";
import { DingtalkModelPicker } from "./DingtalkModelPicker";
import { DingtalkPersonaSettings } from "./DingtalkPersonaSettings";
import { toast } from "../../../shared/ui/toast";
import { DingTalkMark } from "../../../shared/ui/DingTalkMark";
import { Plus, Trash, Search } from "../../../shared/ui/icons";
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
import { MODE_LABEL, effectiveMode, effectiveSkills, listenerText } from "../../dingtalk/model/draft";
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

function CommaListInput({
  ariaLabel,
  values,
  placeholder,
  className,
  onChange,
}: {
  ariaLabel: string;
  values: readonly string[];
  placeholder: string;
  className?: string;
  onChange: (next: string[]) => void;
}) {
  const joined = values.join(", ");
  const [raw, setRaw] = useState<string | null>(null);
  return (
    <Input
      aria-label={ariaLabel}
      value={raw ?? joined}
      placeholder={placeholder}
      onChange={(event) => {
        const text = event.target.value;
        setRaw(text);
        onChange(text.split(/[,，\s]+/).filter(Boolean));
      }}
      onBlur={() => setRaw(null)}
      className={className}
    />
  );
}

function DevelopmentBase({ root, value, onChange }: { root: string; value: string; onChange: (value: string) => void }) {
  const checkout = useQuery({
    queryKey: ["git", "session-worktree-refs", root],
    queryFn: () => invoke<{ headCommit?: string; hasHead: boolean; currentBranch?: string; refs: string[] }>("list_session_worktree_refs", { cwd: root }),
    refetchInterval: 10_000,
    retry: false,
  });
  const state = checkout.data;
  const branch = value.trim();
  const missing = state && branch && !state.refs.includes(`refs/heads/${branch}`) && !state.refs.includes(`refs/remotes/origin/${branch}`);
  const current = state?.headCommit
    ? [state.currentBranch, state.headCommit.slice(0, 8)].filter(Boolean).join(" · ")
    : state?.hasHead ? "HEAD" : "";
  const detail = missing ? `本地和 origin 都找不到「${branch}」。请检查分支名，或清空以跟随当前检出。`
    : current ? `当前检出：${current}`
    : checkout.isError ? "无法读取 Git 检出。"
    : state ? "当前目录还没有提交。" : "正在读取当前检出…";
  return (
    <div className="grid gap-1">
      <label className="grid gap-1">
        <span className="truncate" title={root}>{pathFolderName(root)} <span className="text-ink-3">{root}</span></span>
        <Input aria-label={`${root} 的基线分支`} value={value} placeholder="跟随当前检出（自动）" maxLength={200} onChange={(event) => onChange(event.target.value)} />
      </label>
      <span className={missing ? "text-negative" : "text-ink-3"}>{detail}</span>
    </div>
  );
}

function newBinding(cwd: string, conversationId = "", title = ""): DingtalkBinding {
  return { id: `new:${crypto.randomUUID()}`, conversationId, title, cwd, enabled: true, mode: "", allowAutoDevelop: false, permission: "readonly", allowedSenders: [], allowCode: false, sessionPath: "" };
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
  bindings.push(...draft.bindings.filter(item => item.id.startsWith("new:")));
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
  const providers = useQuery({ queryKey: ["provider-profiles"], queryFn: listProviderProfiles, enabled: desktop, staleTime: 10_000 });
  const [draft, setDraft] = useState<DingtalkConfig | null>(null);
  const [selectedId, setSelectedId] = useState("");
  const [groupSearch, setGroupSearch] = useState("");
  const [employeeDrafts] = useState<EmployeeDraftCache>(() => new Map());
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
  const addBinding = (conversationId = "") => {
    if (!draft) return;
    const group = (groups.data ?? []).find((item) => item.conversationId === conversationId);
    const fromInbox = inbox.data?.find((r) => r.ownerProfile === owner && r.conversationId === conversationId)?.title;
    const binding = newBinding(fallbackCwd, conversationId, group?.title || fromInbox || "");
    patch({ bindings: [...draft.bindings, binding] });
    setGroupSearch("");
    setSelectedId(binding.id);
  };
  const unboundGroups = useMemo(() => {
    const seen = new Map<string, string>();
    for (const record of inbox.data ?? []) {
      if (owner && record.ownerProfile === owner && record.status === "unbound" && !seen.has(record.conversationId)) seen.set(record.conversationId, record.title);
    }
    return [...seen].map(([conversationId, title]) => ({ value: conversationId, label: title ? `${title}（${conversationId.slice(0, 8)}…）` : conversationId }));
  }, [inbox.data, owner]);

  const patch = (next: Partial<DingtalkConfig>) => setDraft((current) => (current ? { ...current, ...next } : current));
  const patchBinding = (next: Partial<DingtalkBinding>) =>
    setDraft((current) => (current ? { ...current, bindings: current.bindings.map((item) => (item.id === binding?.id ? { ...item, ...next } : item)) } : current));

  const save = async () => {
    if (!draft) return;
    setBusy("save");
    try {
      // The host assigns permanent IDs when adding a group or changing its project.
      const bindings = draft.bindings.map(item => item.id.startsWith("new:") ? { ...item, id: "" } : item);
      const result = await dingtalkSaveConfig({ ...draft, bindings });
      const selected = result.bindings.find(item => item.conversationId === binding?.conversationId.trim());
      if (selected) setSelectedId(selected.id);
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
    void curateAllMemory(draft.bindings, (turn) => isolatedTurn({ ...turn, provider: saved?.sessionProvider, modelId: saved?.sessionModel, thinkingLevel: saved?.sessionThinkingLevel }))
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
  const sessionProvider = draft.sessionProvider ?? "";
  const sessionModel = draft.sessionModel ?? "";
  const sessionThinkingLevel = draft.sessionThinkingLevel ?? "";
  const routerProvider = draft.routerProvider ?? "";
  const routerModel = draft.routerModel ?? "";
  const routerThinkingLevel = draft.routerThinkingLevel ?? "";
  // 新建绑定默认落在项目列表的第一个；当前目录只有在它本身是个项目时才算（家目录不算）。
  const fallbackCwd = activeProjects(projects).find((item) => item.path === cwd)?.path ?? activeProjects(projects)[0]?.path ?? cwd;

  const needle = groupSearch.trim().toLowerCase();
  const projectName = (item: DingtalkBinding) => projects.find(project => project.path === item.cwd)?.name || item.cwd.split("/").filter(Boolean).at(-1) || item.cwd;
  const matching = draft.bindings.filter(item => [item.title, item.conversationId, item.cwd, projectName(item)].some(value => value.toLowerCase().includes(needle)));
  const binding = matching.find(item => item.id === selectedId) ?? matching[0];
  const savedBinding = saved?.bindings.find(item => item.id === binding?.id);
  const verifiedOwner = draft.profile === saved?.profile && draft.dwsPath === saved?.dwsPath ? owner : undefined;
  const availableUnbound = unboundGroups.filter(group => !draft.bindings.some(item => item.conversationId === group.value));
  const listenerIndicator = saved?.enabled && listener.state === "online" ? "bg-positive"
    : saved?.enabled && listener.state === "error" ? "bg-negative" : "bg-ink-3";

  return (
    <div className="flex flex-col gap-1">
      <Group title="连接" description="Orbit 通过钉钉官方 dws 命令行，以你的身份收发群消息。">
        <div className="grid divide-y divide-line @min-[760px]/settings:grid-cols-[3fr_2fr] @min-[760px]/settings:divide-x @min-[760px]/settings:divide-y-0">
          <div data-setting-id="dingtalk-account" className="flex min-w-0 flex-wrap items-center gap-3 px-4 py-3.5">
            <DingTalkMark className="-ml-1 size-9 shrink-0" />
            <div className="min-w-0 flex-1">
              <p className="text-ui font-medium text-ink-1">钉钉账号</p>
              <p className="mt-0.5 break-words text-xs text-ink-2">
                {auth.authenticated ? auth.who || "已登录" : !dws.installed ? "安装 dws 后可登录" : auth.failed ? `登录状态未知：${auth.message}` : "未登录"}
              </p>
            </div>
            {dws.installed && (auth.authenticated ? (
              <Button variant="outline" disabled={busy !== "" || !owner || draft.profile !== saved?.profile || draft.dwsPath !== saved?.dwsPath} onClick={() => act("logout", () => dingtalkLogout(owner), "已退出当前账号")}>
                退出登录
              </Button>
            ) : (
              <Button variant="default" disabled={busy !== "" || login.state === "running" || draft.profile !== saved?.profile || draft.dwsPath !== saved?.dwsPath} onClick={() => act("login", dingtalkLogin, "")}>
                {login.state === "running" ? "等待授权…" : "登录钉钉"}
              </Button>
            ))}
            {login.state === "running" && <p role="status" className="w-full break-words text-xs text-ink-3">{login.message}</p>}
            {login.state === "failed" && <p role="alert" className="w-full break-words text-xs text-negative">{login.message}</p>}
          </div>
          <div className="flex min-w-0 items-center gap-4 px-4 py-3.5">
            <div className="min-w-0 flex-1">
              <p className="text-ui font-medium text-ink-1">监听 @ 我</p>
              <p className="mt-0.5 flex items-baseline gap-2 break-words text-xs text-ink-2">
                <span aria-hidden="true" className={`relative -top-px size-1.5 shrink-0 rounded-full ${listenerIndicator}`} />
                <span className="min-w-0">{saved?.enabled ? listenerText(listener) : "监听已关闭"}</span>
              </p>
            </div>
            <Toggle label="监听 @ 我" on={draft.enabled} onChange={(enabled) => patch({ enabled })} />
          </div>
        </div>
        <div className="grid items-start gap-4 border-t border-line bg-background-base/35 px-4 py-3.5 @min-[640px]/settings:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
          <div data-setting-id="dingtalk-dws" className="min-w-0">
            <label className="block">
              <span className="mb-1.5 block text-xs font-medium text-ink-1">dws 命令行</span>
              <Input aria-label="dws 路径" value={draft.dwsPath} placeholder={dws.installed ? dws.path : "留空自动查找，或填写可执行文件路径"} onChange={(event) => patch({ dwsPath: event.target.value })} className="bg-surface-sunken! font-mono focus:border-accent/70" />
            </label>
            <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1.5">
              <p className="min-w-0 break-words text-2xs text-ink-3">
                {dws.installed ? [dws.version, dws.managed ? "由 Orbit 安装" : ""].filter(Boolean).join(" · ") : dws.error || "未检测到 dws"}
              </p>
              {!dws.installed && <Button variant="outline" disabled={busy !== ""} onClick={() => act("install", dingtalkInstall, "")}>
                {install.state === "running" ? "正在安装…" : "安装到 Orbit"}
              </Button>}
              {install.state === "running" && <p role="status" className="w-full break-words text-xs text-ink-3">{install.message}</p>}
              {install.state === "failed" && <p role="alert" className="w-full break-words text-xs text-negative">{install.message}</p>}
            </div>
          </div>
          <label className="block min-w-0">
            <span className="mb-1.5 block text-xs font-medium text-ink-1">dws profile</span>
            <Input aria-label="dws profile" value={draft.profile} placeholder="default" onChange={(event) => patch({ profile: event.target.value })} className="bg-surface-sunken! font-mono focus:border-accent/70" />
            <span className="mt-1.5 block text-2xs text-ink-3">多组织时可指定登录和读取群列表的账号。</span>
          </label>
        </div>
      </Group>

      <DingtalkPersonaSettings key={verifiedOwner} owner={verifiedOwner} />

      <Group title="回复方式" description="设置消息如何发送。起草会在群绑定的项目中进行，权限也由群绑定决定。">
        <Row label="会话模型与思考强度" anchorId="dingtalk-session-provider" description={providers.isError ? "读取模型端点失败。" : "用于所有钉钉群的起草、流程和开发会话，支持搜索切换模型与调节 Effort 思考强度，从下一轮开始生效。"}>
          <DingtalkModelPicker
            profiles={providers.data ?? []}
            provider={sessionProvider}
            modelId={sessionModel}
            thinkingLevel={sessionThinkingLevel}
            loading={providers.isLoading}
            error={providers.isError}
            onChange={(next) => patch(next)}
          />
        </Row>
        <Row label="消息路由模型" anchorId="dingtalk-router-provider" description={providers.isError ? "读取模型端点失败。" : "存在正在运行的钉钉会话时，由该独立模型跨群判断新消息应作为 steer 插进哪个活跃会话并中途回复，还是新开独立会话。推荐选响应快的模型；留空则复用主模型（低思考强度）。"}>
          <DingtalkModelPicker
            profiles={providers.data ?? []}
            provider={routerProvider}
            modelId={routerModel}
            thinkingLevel={routerThinkingLevel}
            loading={providers.isLoading}
            error={providers.isError}
            ariaLabel="消息路由模型"
            defaultLabel="复用主会话模型（低思考）"
            defaultDescription="未单独指定时沿用上面的主模型并降到低思考强度"
            onChange={(next) => patch({
              routerProvider: next.sessionProvider,
              routerModel: next.sessionModel,
              routerThinkingLevel: next.sessionThinkingLevel,
            })}
          />
        </Row>
        <Row label="后台起草" description="Orbit 在后台仍可处理普通文字问答。需要 Pi 扩展的模型（如 OpenCode）和复杂任务会转到桌面项目会话。">
          <Toggle label="后台起草" on={Boolean(draft.hostDrafts)} onChange={(hostDrafts) => patch({ hostDrafts })} />
        </Row>
        <Row label="默认回复方式" anchorId="dingtalk-mode" description="未单独配置的群使用这个设置。">
          <Segmented label="默认回复方式" value={draft.mode} options={[{ value: "auto", label: MODE_LABEL.auto }, { value: "draft", label: MODE_LABEL.draft }]} onChange={(mode) => patch({ mode })} />
        </Row>
        <Row label="自动发送的把握阈值" description="低于这个把握值的草稿留给你确认。">
          <Slider label="把握阈值" value={draft.minConfidence} display={`${Math.round(draft.minConfidence * 100)}%`} min={0.5} max={1} step={0.05} onChange={(minConfidence) => patch({ minConfidence })} />
        </Row>
        <Row label="回复形式" description="普通消息支持 Markdown。引用原消息时，钉钉会把纯文本回复挂在对方那条消息下。">
          <Segmented label="回复形式" value={draft.replyStyle} options={[{ value: "plain", label: "普通消息" }, { value: "quote", label: "引用原消息" }]} onChange={(replyStyle) => patch({ replyStyle: replyStyle as DingtalkConfig["replyStyle"] })} />
        </Row>
        <Row label="@ 提问的人">
          <Toggle label="@ 提问的人" on={draft.atSender} onChange={(atSender) => patch({ atSender })} />
        </Row>
        <Row label="钉钉的 AI 角标" description="控制哪些回复带钉钉的 AI 标记。">
          <Select label="AI 角标" value={draft.aiTag} options={AI_TAG_OPTIONS} onChange={(aiTag) => patch({ aiTag: aiTag as DingtalkConfig["aiTag"] })} />
        </Row>
        <Row label="回复长度上限">
          <Slider label="回复长度上限" value={draft.maxReplyChars} display={`${draft.maxReplyChars} 字`} min={200} max={4000} step={100} onChange={(maxReplyChars) => patch({ maxReplyChars })} />
        </Row>
        <Row label="跳过无意义消息" anchorId="dingtalk-junk-filter" description="AI 结合群聊上下文判断是否需要回应。忽略的消息不会进入项目记忆。寒暄、致谢和有上文的接话照常处理。">
          <Toggle label="跳过无意义消息" on={draft.junkFilter !== false} onChange={(junkFilter) => patch({ junkFilter })} />
        </Row>
        <Row label="没绑定项目的群 @ 你" description="选择「进收件箱」，即可在绑定项目后处理。">
          <Segmented label="未绑定群" value={draft.unbound} options={[{ value: "inbox", label: "进收件箱" }, { value: "ignore", label: "忽略" }]} onChange={(unbound) => patch({ unbound: unbound as DingtalkConfig["unbound"] })} />
        </Row>
      </Group>

      <Group title="起草上下文与记忆" description="管理 Orbit 起草回复时参考的群聊、技能和已确认问答。">
        <div data-setting-id="dingtalk-default-skills" className="grid items-start gap-3 border-b border-line px-4 py-4 @min-[640px]/settings:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
          <div>
            <h3 className="text-ui font-medium text-ink-1">默认技能</h3>
            <p className="mt-1 max-w-md text-xs leading-relaxed text-ink-3">在这里选用户技能。项目技能在对应的群绑定中设置。</p>
          </div>
          <SkillPicker skills={skills.data ?? []} selected={draft.defaultSkills ?? []} onChange={(defaultSkills) => patch({ defaultSkills })} label="默认技能" />
        </div>
        <section data-setting-id="dingtalk-context" className="border-b border-line px-4 py-4">
          <h3 className="text-ui font-medium text-ink-1">群聊记录</h3>
          <p className="mt-1 text-xs leading-relaxed text-ink-2">控制起草时带入的消息。将消息或片段数量设为 0 可关闭对应项。</p>
          <div className="mt-3 grid gap-3 @min-[740px]/settings:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
            <div role="group" aria-label="最近对话" className="min-w-0 rounded-lg border border-line bg-background-base/35 p-3">
              <p className="text-xs text-ink-3">最近对话</p>
              <div className="mt-3 grid gap-x-4 gap-y-3 @min-[420px]/settings:grid-cols-3">
                <Slider layout="stacked" label="最近消息" value={draft.contextMessages} display={`${draft.contextMessages} 条`} min={0} max={30} onChange={(contextMessages) => patch({ contextMessages })} />
                <Slider layout="stacked" label="@ 前" value={draft.contextBefore ?? 3} display={`${draft.contextBefore ?? 3} 句`} min={0} max={20} onChange={(contextBefore) => patch({ contextBefore })} />
                <Slider layout="stacked" label="@ 后" value={draft.contextAfter ?? 1} display={`${draft.contextAfter ?? 1} 句`} min={0} max={10} onChange={(contextAfter) => patch({ contextAfter })} />
              </div>
            </div>
            <div role="group" aria-label="相关片段" className="min-w-0 rounded-lg border border-line bg-background-base/35 p-3">
              <p className="text-xs text-ink-3">较早的相关片段</p>
              <div className="mt-3 grid gap-x-4 gap-y-3 @min-[420px]/settings:grid-cols-2">
                <Slider layout="stacked" label="片段数量" value={draft.contextRecall ?? 3} display={`${draft.contextRecall ?? 3} 条`} min={0} max={10} onChange={(contextRecall) => patch({ contextRecall })} />
                <Slider layout="stacked" label="回溯范围" value={draft.contextWindow ?? 80} display={`${draft.contextWindow ?? 80} 条`} min={10} max={200} step={10} onChange={(contextWindow) => patch({ contextWindow })} />
              </div>
            </div>
          </div>
        </section>
        <section className="border-b border-line px-4 py-4">
          <div className="flex items-start gap-4">
            <div className="min-w-0 flex-1">
              <h3 className="text-ui font-medium text-ink-1">项目记忆</h3>
              <p className="mt-1 max-w-2xl text-xs leading-relaxed text-ink-2">按钉钉账号保存已发送问答。起草时参考同群同项目的人工确认问答，以及可跨群使用的个人经验。记忆每新增 20 条会自动整理，也可以手动整理。</p>
            </div>
            <Toggle label="项目记忆" on={draft.memory} onChange={(memory) => patch({ memory })} />
          </div>
          <div className="mt-3 flex flex-wrap items-center justify-between gap-x-4 gap-y-3 border-t border-line pt-3">
            {memoryStatus ? (
              <dl className="flex min-w-0 flex-wrap items-baseline gap-x-4 gap-y-2 text-xs">
                {[["本机问答", memoryStatus.local], ["排查方法", memoryStatus.learned ?? 0], ["已索引", memoryStatus.indexed]].map(([label, count]) => (
                  <div key={label} className="flex items-baseline gap-1.5">
                    <dt className="text-ink-3">{label}</dt>
                    <dd className="whitespace-nowrap tabular-nums text-ink-1">{count} 条</dd>
                  </div>
                ))}
              </dl>
            ) : null}
            <div className="flex flex-wrap gap-2">
              <Button className="h-8" variant="outline" disabled={busy !== "" || !draft.memory} onClick={curate}>{busy === "memory-curate" ? "整理中…" : "整理记忆"}</Button>
              <Button className="h-8" variant="destructive" disabled={busy !== ""} onClick={() => act("memory-clear", dingtalkMemoryClear, "记忆已清空")}>清空记忆</Button>
            </div>
          </div>
          {memoryStatus?.error && draft.memory && (draft.hindsightPersonal || draft.bindings.some((binding) => binding.hindsight)) ? (
            <p role="status" className="mt-2 break-words text-xs text-ink-3">{memoryStatus.error}</p>
          ) : null}
        </section>
        <Row label="自动学习排查方法" description="钉钉起草时记录实际读过的依据，发送成功后保存。跨群只带入本次工作区能核对的源码位置和原文。">
          <Toggle label="自动学习排查方法" on={draft.learnFromDrafts !== false} disabled={!draft.memory} onChange={(learnFromDrafts) => patch({ learnFromDrafts })} />
        </Row>
        <Row label="个人经验语义检索" description="用本机 Hindsight 检索同一账号保存的经验。服务不可用时，仍可按关键词找回。">
          <Toggle label="个人经验语义检索" on={Boolean(draft.hindsightPersonal)} disabled={!draft.memory} onChange={(hindsightPersonal) => patch({ hindsightPersonal })} />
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
      </Group>

      <Group
        title={`群 ↔ 项目${draft.bindings.length ? `（${draft.bindings.length}）` : ""}`}
        description="每个钉钉群对应一个项目：群里 @ 你的消息，Orbit 在这个项目里开会话起草，agent 才知道问题属于哪个项目。多 root 项目的附加 root 按项目配置一并交给 agent（和普通会话一样），只读围栏也放开到它们。群的 openConversationId 在第一次 @ 你时会自动出现在收件箱里。"
        action={
          <span className="flex items-center gap-2">
            <Select label="从我的群里选" value="" className="max-w-56" options={groupOptions(true)} onChange={addBinding} />
            <Button variant="outline" onClick={() => addBinding()}>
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
                onChange={addBinding}
              />
            ) : null}
          </div>
        ) : (
          <div data-setting-id="dingtalk-bindings" className="grid @min-[720px]/settings:grid-cols-[13rem_minmax(0,1fr)]">
            <aside aria-label="群列表" className="min-w-0 border-b border-line bg-fill/30 p-3 @min-[720px]/settings:border-b-0 @min-[720px]/settings:border-r">
              <label className="relative block">
                <Search aria-hidden="true" className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-ink-3" />
                <Input type="search" aria-label="搜索绑定群" placeholder="搜索群或项目" value={groupSearch} onChange={event => setGroupSearch(event.target.value)} className="w-full pl-8" />
              </label>
              <div className="mt-2 max-h-64 space-y-1 overflow-y-auto @min-[720px]/settings:max-h-[32rem]">
                {matching.map(item => {
                  const title = item.title || item.conversationId || "新群绑定";
                  return <button type="button" key={item.id} aria-label={`选择群 · ${title}`} aria-pressed={binding?.id === item.id} onClick={() => setSelectedId(item.id)}
                    className="block w-full min-w-0 rounded-lg px-2.5 py-2 text-left hover:bg-fill aria-pressed:bg-fill-strong">
                    <span className="block truncate text-sm font-medium text-ink-1">{title}</span>
                    <span className="block truncate text-2xs text-ink-3">{projectName(item)} · {item.enabled ? MODE_LABEL[effectiveMode(draft, item)] : "已停用"}</span>
                  </button>;
                })}
              </div>
            </aside>
            {binding ? (
              <section key={binding.id} aria-label="群详情" className="min-w-0 px-4 py-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <Input aria-label="群名" value={binding.title} placeholder={groups.data?.find((group) => group.conversationId === binding.conversationId)?.title || "群名（备注用）"} onChange={(event) => patchBinding({ title: event.target.value })} className="w-48" />
                    <Input aria-label="openConversationId" value={binding.conversationId} readOnly={Boolean(savedBinding)} placeholder="群的 openConversationId" onChange={(event) => patchBinding({ conversationId: event.target.value })} className="w-72 max-w-full font-mono read-only:text-ink-3" />
                    <span className="ml-auto flex items-center gap-2">
                      <Toggle label={`启用 ${binding.title || "这个群"}`} on={binding.enabled} onChange={(enabled) => patchBinding({ enabled })} />
                      <button type="button" aria-label="删除这个绑定" title="删除这个绑定" onClick={() => patch({ bindings: draft.bindings.filter(item => item.id !== binding.id) })} className="grid size-7 place-items-center rounded-md text-ink-3 hover:bg-fill-strong hover:text-ink-1">
                        <Trash className="size-3.5" strokeWidth={1.75} />
                      </button>
                    </span>
                  </div>
                  <div className="mt-3 flex flex-wrap items-center gap-4 text-xs">
                    <span className="flex items-center gap-2 text-ink-3">
                      项目
                      <ProjectPicker value={binding.cwd} onChange={(path) => patchBinding({ cwd: path, ...(path !== binding.cwd && { ownerComputer: "" }) })} />
                    </span>
                    <RootsNote cwd={binding.cwd} roots={projectRoots(activeProjects(projects).find((item) => item.path === binding.cwd) ?? { path: binding.cwd, name: "" })} />
                    {binding.sessionPath ? <span className="text-ink-3" title={binding.sessionPath}>最近起草会话 {binding.sessionPath.split("/").at(-1)}</span> : null}
                  </div>
                  <div className="mt-3 flex flex-wrap items-center gap-4 text-xs">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-ink-3">本群回复方式</span>
                      <Segmented
                        label={`${binding.title || "这个群"}的回复方式`}
                        value={binding.mode}
                        options={[{ value: "", label: "跟随全局" }, { value: "auto", label: MODE_LABEL.auto }, { value: "draft", label: MODE_LABEL.draft }]}
                        onChange={(mode) => patchBinding({ mode })}
                      />
                      <span className="text-ink-3">{binding.mode ? "本群单独设置" : "继承全局设置"}，{MODE_LABEL[effectiveMode(draft, binding)]}</span>
                    </div>
                    <label className="flex items-center gap-2">
                      <span className="text-ink-3">起草会话</span>
                      <Segmented
                        label="会话权限"
                        value={binding.permission}
                        options={[{ value: "readonly", label: "只读" }, { value: "full", label: "全部工具" }]}
                        onChange={(permission) => patchBinding({ permission: permission as DingtalkBinding["permission"] })}
                      />
                    </label>
                    <label className="flex items-center gap-2">
                      <span className="text-ink-3">允许代码块</span>
                      <Toggle label="允许代码块" on={binding.allowCode} onChange={(allowCode) => patchBinding({ allowCode })} />
                    </label>
                    <label className="flex items-center gap-2">
                      <span className="text-ink-3">Hindsight 语义记忆</span>
                      <Toggle label={`Hindsight 语义记忆 · ${binding.title || "这个群"}`} on={Boolean(binding.hindsight)} disabled={!draft.memory} onChange={(hindsight) => patchBinding({ hindsight })} />
                    </label>
                  </div>
                  <div className="mt-3 flex flex-wrap items-center gap-2 text-xs">
                    <span>允许自动开发</span>
                    <Toggle
                      label={`允许自动开发 · ${binding.title || "这个群"}`}
                      on={binding.allowAutoDevelop === true}
                      onChange={(allowAutoDevelop) => patchBinding({ allowAutoDevelop })}
                    />
                    <span className="text-ink-3">开启后，明确的开发需求可以在绑定项目里自动启动开发会话（支持一拆多并行 Worktree）。关闭时由你在收件箱里发起。</span>
                  </div>
                  <div className="mt-3 flex flex-wrap items-center gap-4 text-xs">
                    <label className="flex items-center gap-2">
                      <span>群内方案确认</span>
                      <Toggle
                        label={`群内方案确认 · ${binding.title || "这个群"}`}
                        on={Boolean(binding.allowGroupClarify)}
                        onChange={(allowGroupClarify) => patchBinding({ allowGroupClarify })}
                      />
                      <span className="text-ink-3">模糊 Bug 或方案选型先在群里给排查结论 + 确认点</span>
                    </label>
                    <label className="flex items-center gap-2">
                      <span>跨成员同分支续做</span>
                      <Toggle
                        label={`跨成员同分支续做 · ${binding.title || "这个群"}`}
                        on={Boolean(binding.allowCollaboratorContinue)}
                        onChange={(allowCollaboratorContinue) => patchBinding({ allowCollaboratorContinue })}
                      />
                      <span className="text-ink-3">允许测试/产品在同一任务分支追加修改</span>
                    </label>
                  </div>
                  <div className="mt-3 flex flex-wrap items-center gap-2 text-xs">
                    <span className="text-ink-3">群负责人 / 领导</span>
                    <CommaListInput
                      ariaLabel="群负责人名单"
                      values={binding.leadSenders ?? []}
                      placeholder="填 openDingTalkId（逗号分隔）；允许跨人续接分支与声明发版分支事实"
                      onChange={(leadSenders) => patchBinding({ leadSenders })}
                      className="w-96 max-w-full"
                    />
                  </div>
                  <Disclosure title="开发基线分支" className="mt-3" defaultOpen={false}>
                    <div className="grid max-w-lg gap-2 pl-5 text-xs text-ink-2">
                      <p className="text-ink-3">留空时，新任务从各目录当时的提交创建工作树。可以为每个目录固定基线，消息明确指定的主项目分支优先。续做沿用原任务的工作树。</p>
                      {projectRoots(activeProjects(projects).find((item) => item.path === binding.cwd) ?? { path: binding.cwd, name: "" }).map((root) => (
                        <DevelopmentBase key={root} root={root} value={binding.baseBranches?.[root] ?? ""} onChange={(value) => {
                          const baseBranches = { ...binding.baseBranches };
                          if (value.trim()) baseBranches[root] = value;
                          else delete baseBranches[root];
                          patchBinding({ baseBranches });
                        }} />
                      ))}
                    </div>
                  </Disclosure>
                  {status.data?.supportsOpenProject && <div className="mt-3 flex flex-wrap items-center gap-2 text-xs">
                    <span>本人电脑指令</span>
                    <Toggle label={`本人电脑指令 · ${binding.title || "这个群"}`}
                      on={Boolean(verifiedOwner && binding.ownerComputer === verifiedOwner)}
                      disabled={!verifiedOwner}
                      onChange={(enabled) => patchBinding({ ownerComputer: enabled ? verifiedOwner : "", expectedOwnerComputer: savedBinding?.ownerComputer ?? "" })} />
                    <span className="text-ink-3">开启后，Orbit 会检查本群的新消息。你在本群发送「/电脑 打开项目」，这台 Mac 就会在访达中打开绑定目录。</span>
                  </div>}
                  <BindingSkills
                    binding={binding}
                    draft={draft}
                    roots={projectRoots(activeProjects(projects).find((item) => item.path === binding.cwd) ?? { path: binding.cwd, name: "" })}
                    onChange={(next) => patchBinding(next)}
                  />
                  <Disclosure title="任务参考（可选）" className="mt-3">
                    <div className="grid max-w-lg gap-2 pl-5 text-xs text-ink-2">
                      <label>补充说明
                        <TextArea aria-label="任务补充说明" rows={2} maxLength={4000} value={binding.taskInstructions ?? ""} placeholder="例如要参考的分支、项目规范或验收命令" onChange={event => patchBinding({ taskInstructions: event.target.value })} />
                      </label>
                      <div className="flex items-center gap-2">
                        附上项目目录对应的 GitLab 链接
                        <Toggle label="附上 GitLab 项目链接" on={Boolean(binding.includeGitlab)} onChange={includeGitlab => patchBinding({ includeGitlab })} />
                      </div>
                    </div>
                  </Disclosure>
                  <div className="mt-3 flex flex-wrap items-center gap-2 text-xs">
                    <span className="text-ink-3">只响应这些人</span>
                    <CommaListInput
                      ariaLabel="发送人名单"
                      values={binding.allowedSenders}
                      placeholder="留空 = 群里任何人；填 openDingTalkId，多个用逗号分开"
                      onChange={(allowedSenders) => patchBinding({ allowedSenders })}
                      className="w-96 max-w-full"
                    />
                  </div>
                  {savedBinding && verifiedOwner && binding.cwd === savedBinding.cwd && binding.enabled && savedBinding.enabled ? (
                    <>
                      <TeamFactsPanel key={`facts-${verifiedOwner}-${binding.id}-${binding.cwd}`} binding={savedBinding} />
                      <EmployeePanel key={JSON.stringify([verifiedOwner, binding.id, binding.cwd])} binding={savedBinding} owner={verifiedOwner} draftCache={employeeDrafts} />
                    </>
                  ) : null}
              </section>
            ) : <p className="px-4 py-3 text-sm text-ink-3">没有匹配的群</p>}
          </div>
        )}
        {availableUnbound.length > 0 && draft.bindings.length > 0 ? (
          <div className="flex flex-wrap items-center gap-2 border-t border-line px-4 py-2.5 text-xs text-ink-3">
            收件箱里还有没绑定的群：
            <Select
              label="从收件箱里选一个群"
              value=""
              className="max-w-72"
              options={[{ value: "", label: "选一个群…", disabled: true }, ...availableUnbound]}
              onChange={addBinding}
            />
          </div>
        ) : null}
      </Group>

      <div className="sticky bottom-0 z-10 mt-5 -mx-5 flex items-center gap-3 border-t border-line bg-background-base px-5 py-3 @min-[560px]/settings:-mx-8 @min-[560px]/settings:px-8">
        <span className="text-xs text-ink-3">{dirty ? "有没保存的修改" : "所有修改都已保存"}</span>
        <span className="ml-auto flex items-center gap-2">
          <Button variant="ghost" disabled={!dirty || busy !== ""} onClick={() => setDraft(saved ?? null)}>
            放弃修改
          </Button>
          <Button variant="default" disabled={!dirty || busy !== ""} onClick={() => void save()}>
            保存
          </Button>
        </span>
      </div>
    </div>
  );
}

export default DingtalkSettingsPage;
