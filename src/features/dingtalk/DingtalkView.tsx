import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import type { IconComponent } from "../../shared/ui/icons";
import { Disclosure, SecondaryButton, TextArea, Toggle } from "../../shared/ui/controls";
import { useWorkspace } from "../../lib/store";
import { report } from "../../lib/rpc";
import {
  DINGTALK_INBOX_KEY,
  DINGTALK_STATUS_KEY,
  dingtalkBindingMode,
  dingtalkGroupCorrection,
  dingtalkInbox,
  dingtalkInboxClear,
  dingtalkInboxRemove,
  dingtalkInboxUpdate,
  dingtalkInstall,
  dingtalkLogin,
  dingtalkLearnedMethod,
  dingtalkPersonalMemory,
  dingtalkSaveConfig,
  dingtalkSend,
  dingtalkSendFiles,
  dingtalkStatus,
  type DingtalkBinding,
  type DingtalkConfig,
  type DingtalkMode,
  type DingtalkRecord,
  type DingtalkStatusReport,
} from "../../lib/dingtalk";
import { DingTalkMark } from "../../shared/ui/DingTalkMark";
import { toast } from "../../shared/ui/toast";
import { BindProject, ChannelInbox, type ChannelStatusLike, type InboxAdapter } from "../channels/ChannelInbox";
import { DevelopmentTask } from "./DevelopmentTask";
import { EmployeeTask } from "./EmployeeTask";
import { openDingtalkRecord, subscribeRecordSelection, taskInScope } from "./model/development";
import { stageLabel } from "./model/employee";
import { confidencePercent, effectiveMode, listenerActivity, listenerText } from "./model/draft";

/** 没绑定项目的群：选一个项目即绑定，这条消息接着处理。 */
async function bindGroup(config: DingtalkConfig, record: DingtalkRecord, cwd: string) {
  await dingtalkSaveConfig({
    ...config,
    bindings: [
      ...config.bindings,
      { id: "", conversationId: record.conversationId, title: record.title, cwd, enabled: true, mode: "", allowAutoDevelop: false, permission: "readonly", allowedSenders: [], allowCode: false, sessionPath: "" },
    ],
  });
  await dingtalkInboxUpdate(record.id, { status: "queued" });
  toast.success("已绑定，开始处理这条消息");
}

function GroupReplyMode({ binding, config }: { binding: DingtalkBinding; config: DingtalkConfig }) {
  const queryClient = useQueryClient();
  const direct = effectiveMode(config, binding) === "auto";
  const save = useMutation({
    mutationFn: (mode: DingtalkMode) => dingtalkBindingMode(binding.conversationId, mode),
    onSuccess: async (saved) => {
      await queryClient.cancelQueries({ queryKey: DINGTALK_STATUS_KEY });
      queryClient.setQueryData<DingtalkStatusReport>(DINGTALK_STATUS_KEY, (current) => current && ({
        ...current,
        config: {
          ...current.config,
          bindings: current.config.bindings.map((item) =>
            item.id === saved.id && item.conversationId === saved.conversationId ? { ...item, mode: saved.mode } : item,
          ),
        },
      }));
      void queryClient.invalidateQueries({ queryKey: DINGTALK_STATUS_KEY });
    },
    onError: (error) => toast.error("回复方式保存失败", { description: error instanceof Error ? error.message : String(error) }),
  });

  return (
    <div className="flex items-center justify-between gap-3 rounded-md border border-line px-3 py-2" aria-busy={save.isPending}>
      <div>
        <p className="text-xs font-medium text-ink-2">本群直接发送</p>
        <p className="mt-0.5 text-2xs text-ink-3">
          {direct ? `把握达到 ${confidencePercent(config.minConfidence)} 时，可直接发送答复和已核实的结果。待处理事项仅在 Orbit 中显示。` : "本群的草稿由你确认后发出。"}
        </p>
      </div>
      <Toggle label="本群直接发送" on={direct} disabled={save.isPending} onChange={(on) => save.mutate(on ? "auto" : "draft")} />
    </div>
  );
}

function MemoryEditor({ id, bindingId }: { id: string; bindingId?: string }) {
  const queryClient = useQueryClient();
  const group = bindingId !== undefined;
  const access = (text?: string) => group ? dingtalkGroupCorrection(id, bindingId, text) : dingtalkPersonalMemory(id, text);
  const queryKey = group ? ["dingtalk", "group-correction", bindingId, id] : ["dingtalk", "personal-memory", id];
  const existing = useQuery({ queryKey, queryFn: () => access(), retry: false, gcTime: 0 });
  const [edited, setEdited] = useState<string | null>(null);
  const save = useMutation({
    mutationFn: access,
    onSuccess: (text) => {
      queryClient.setQueryData(queryKey, text);
      setEdited(null);
      if (group) {
        void queryClient.invalidateQueries({ queryKey: ["dingtalk", "learned-method", id] });
        toast.success(text ? "已保存本群更正" : "已停用这条群记忆");
      } else {
        toast.success(text ? "已保存个人经验" : "已移除个人经验");
      }
    },
    onError: (error) => toast.error("记忆保存失败", { description: error instanceof Error ? error.message : String(error) }),
  });
  if (existing.isFetching) return <p className="text-xs text-ink-3">正在读取记忆…</p>;
  if (existing.isError) return <p role="alert" className="text-xs text-negative">{String(existing.error)}</p>;
  const text = edited ?? existing.data ?? "";
  return (
    <div className="flex flex-col items-start gap-2">
      <TextArea
        aria-label={group ? "本群更正结论" : "可跨群复用的个人经验"}
        placeholder={group ? "写下正确结论，供当前群和项目起草时参考。" : "写下适用场景、已经验证的做法和验证方式。保存后可在其他群起草时参考。"}
        maxLength={1000}
        rows={3}
        value={text}
        disabled={save.isPending}
        onChange={(event) => setEdited(event.target.value)}
      />
      <SecondaryButton disabled={save.isPending || text.trim() === (existing.data ?? "") || (group && !text.trim())} onClick={() => save.mutate(text)}>
        {group ? "保存本群更正" : "保存个人经验"}
      </SecondaryButton>
      {group && (existing.data === ""
        ? <span className="text-xs text-ink-3">已停用这条群记忆，可填写新的更正结论。</span>
        : <SecondaryButton disabled={save.isPending} onClick={() => save.mutate("")}>停用这条群记忆</SecondaryButton>)}
    </div>
  );
}

function LearnedMethod({ id }: { id: string }) {
  const client = useQueryClient();
  const key = ["dingtalk", "learned-method", id] as const;
  const method = useQuery({ queryKey: key, queryFn: () => dingtalkLearnedMethod(id), gcTime: 0, retry: false });
  const withdraw = useMutation({
    mutationFn: () => dingtalkLearnedMethod(id, true),
    onSuccess: () => { client.setQueryData(key, null); void client.invalidateQueries({ queryKey: DINGTALK_STATUS_KEY }); },
    onError: (error) => toast.error("撤回失败", { description: String(error) }),
  });
  if (method.isError) return <p role="alert" className="text-xs text-negative">{String(method.error)}</p>;
  if (!method.data) return <p className="text-xs text-ink-3">{method.isPending ? "正在读取…" : "这条方法已撤回或已被后续纠正。"}</p>;
  return <div className="grid justify-items-start gap-2">
    <p className="whitespace-pre-wrap text-xs text-ink-2">{method.data}</p>
    <SecondaryButton disabled={withdraw.isPending} onClick={() => withdraw.mutate()}>撤回排查方法</SecondaryButton>
  </div>;
}

function RecordMemory({ id, bindingId, learned }: { id: string; bindingId?: string; learned: boolean }) {
  const target = useWorkspace((state) => state.runtimeTarget);
  if (target !== "desktop") return null;
  return <>
    {learned ? <Disclosure title="本轮自动学习的排查方法"><LearnedMethod id={id} /></Disclosure> : null}
    {bindingId && <Disclosure title="本群记忆 · 更正或停用"><MemoryEditor id={id} bindingId={bindingId} /></Disclosure>}
    <Disclosure title="个人经验 · 可跨群复用"><MemoryEditor id={id} /></Disclosure>
  </>;
}

function ReplyMemoryReceipt({ record }: { record: DingtalkRecord }) {
  const { reads = [], writes = [] } = record.memoryReceipt ?? {};
  if (!reads.length && !writes.length) return null;
  const labels: Record<string, string> = { reply: "问答", method: "方法", personal: "个人经验", fact: "事实" };
  return <Disclosure title={`记忆回执 · 读取 ${reads.length} · 写入 ${writes.length}`}>
    <div className="space-y-2 text-xs text-ink-2">
      {([["本轮带入", reads], ["本轮写入", writes]] as const).map(([label, items]) => items.length > 0 && <div key={label}>
        <p className="font-medium">{label}</p>
        <ul className="mt-1 space-y-1">
          {items.map((item) => <li key={`${item.kind}:${item.sourceId}`} className="break-words">
            {labels[item.kind] ?? item.kind} · {item.title || "记录"}{" "}
            {item.sourceId !== record.id && <button type="button" className="text-accent" title={item.sourceId} onClick={() => openDingtalkRecord(item.sourceId)}>查看来源</button>}
          </li>)}
        </ul>
      </div>)}
    </div>
  </Disclosure>;
}

const adapter: InboxAdapter = {
  source: "dingtalk",
  title: "钉钉",
  mark: DingTalkMark as unknown as IconComponent,
  statusKey: DINGTALK_STATUS_KEY,
  inboxKey: DINGTALK_INBOX_KEY,
  status: (refresh) => dingtalkStatus(refresh) as Promise<ChannelStatusLike>,
  inbox: dingtalkInbox,
  update: dingtalkInboxUpdate,
  clear: dingtalkInboxClear,
  remove: dingtalkInboxRemove,
  send: dingtalkSend,
  sendFiles: dingtalkSendFiles,
  settingsPage: "dingtalk",
  emptyList: (filter) => (filter === "waiting" ? "没有等你的回复" : filter === "open" ? "没有进行中的" : "还没有 @ 你的消息"),
  emptyDetail: (status, openSettings) =>
    status?.config.bindings.length ? (
      <p className="text-ui font-medium text-ink-1">还没有 @ 你的消息</p>
    ) : (
      <>
        <p className="text-ui font-medium text-ink-1">先把群和项目对应起来</p>
        <p className="max-w-64 text-xs leading-relaxed text-ink-3">每个群一个项目。群里 @ 你的消息，Orbit 在那个项目里起草回复。</p>
        <button type="button" onClick={openSettings} className="h-7 rounded-md bg-ink-1 px-3 text-xs font-medium text-background-base hover:bg-ink-1/70">
          绑定群和项目
        </button>
      </>
    ),
  // 状态条只说下一步：没装→装，没登录→登录，没绑群→绑，没开监听→开；都好了就只剩监听状态。
  nextStep: (raw, refresh, setBusy) => {
    const status = raw as DingtalkStatusReport;
    const openSettings = () => useWorkspace.getState().set({ panel: "settings", settingsPage: "dingtalk" });
    const { dws, auth, listener, config, login, install } = status;
    const running = install.state === "running" ? install.message : login.state === "running" ? login.message : "";
    const failed = install.state === "failed" ? install.message : login.state === "failed" ? login.message : "";
    const base = { running, failed };
    const desktop = useWorkspace.getState().runtimeTarget === "desktop";
    if (!desktop && (!dws.installed || !auth.authenticated || !config.bindings.length || !config.enabled)) {
      const text = !dws.installed ? "请在电脑端安装 dws" : !auth.authenticated ? "请在电脑端确认钉钉登录状态"
        : !config.bindings.length ? "请在电脑端绑定群和项目" : "电脑端监听已关闭";
      return { ...base, text };
    }
    if (!dws.installed) {
      return {
        ...base,
        text: "dws 未安装",
        title: dws.error || dws.path,
        action: { label: "安装", onClick: () => { setBusy(true); void dingtalkInstall().then(refresh).catch(report).finally(() => setBusy(false)); } },
      };
    }
    if (auth.failed) return { ...base, text: "登录状态未知", title: auth.message, action: { label: "重试", onClick: refresh } };
    if (!auth.authenticated) {
      return { ...base, text: "未登录钉钉", title: auth.message, action: { label: "登录", onClick: () => void dingtalkLogin().then(refresh).catch(report) } };
    }
    if (!config.bindings.length) return { ...base, text: "还没有绑定群", action: { label: "绑定群和项目", onClick: openSettings } };
    if (!config.enabled) return { ...base, text: "", badge: { label: "监听已关闭", tone: "muted" }, action: { label: "开启", onClick: openSettings } };
    const title = `${dws.version ?? ""} ${dws.path}`.trim();
    switch (listener.state) {
      case "online":
        if (listener.ownerCommandError) return { ...base, title: listener.ownerCommandError, text: "暂时无法读取本人的电脑指令", badge: { label: "等待重试", tone: "warning" } };
        return { ...base, title, text: listenerActivity(listener), badge: { label: "监听中", tone: "positive" } };
      case "starting":
        return { ...base, title, text: "正在连接钉钉事件流", badge: { label: "连接中", tone: "accent" } };
      case "error":
        return { ...base, title, text: listenerText(listener), badge: { label: "监听异常", tone: "warning" } };
      default:
        return { ...base, title, text: "", badge: { label: "未监听", tone: "muted" } };
    }
  },
  where: (record) => <>在 {record.title || "群"} @ 你</>,
  unbound: (record, rawConfig, refresh) => {
    const config = rawConfig as DingtalkConfig;
    const bound = config.bindings.find((item) => item.conversationId === record.conversationId);
    if (bound) return <SecondaryButton disabled={!bound.enabled} onClick={() => {
      void dingtalkInboxUpdate(record.id, { status: "queued" }).then(refresh).catch(report);
    }}>{bound.enabled ? "用已绑定项目起草" : "这个群的绑定已停用"}</SecondaryButton>;
    if (useWorkspace.getState().runtimeTarget !== "desktop") return <p className="text-xs text-ink-3">请在电脑端为这个群选择项目。</p>;
    return <BindProject
      label="还没有绑定项目"
      placeholder={
        <>
          选一个项目，起草就在它里面进行 · <code>{record.conversationId}</code>
        </>
      }
      onPick={async (cwd) => {
        await bindGroup(config, record, cwd);
        refresh();
      }}
    />;
  },
  subscribeSelection: subscribeRecordSelection,
  taskLabel: (record, channel) => record.assignment ? stageLabel(record) : (record.taskSession || record.devTask) && taskInScope(record, channel as DingtalkStatusReport)
    ? (record.devTask?.mr ? `MR !${record.devTask.mr.number}` : record.status === "running" ? "开发中" : record.orbitOnly && record.status === "needs_you" ? "待处理" : "开发会话") : undefined,
  development: (record, channel) => record.assignment ? <EmployeeTask key={record.id} record={record} /> : taskInScope(record, channel as DingtalkStatusReport) ? <>
    <DevelopmentTask key={record.id} record={record} />
    {record.mrFollowUp && <section className="space-y-2 text-xs text-ink-2" aria-label="MR 跟进">
      <p className="whitespace-pre-wrap break-words">{record.mrFollowUp.summary}</p>
      <SecondaryButton onClick={() => void openUrl(record.mrFollowUp!.url).catch(report)}>查看 GitLab MR</SecondaryButton>
    </section>}
  </> : null,
  replySettings: (record, channel) => {
    const { config, auth } = channel as DingtalkStatusReport;
    const binding = config.bindings.find((item) => item.conversationId === record.conversationId);
    return (
      <>
        <ReplyMemoryReceipt record={record} />
        {binding ? <GroupReplyMode key={binding.id} binding={binding} config={config} /> : null}
        {config.memory && !record.ownerCommand && record.status === "sent" && record.ownerProfile && auth.authenticated && auth.ownerProfile === record.ownerProfile ? <RecordMemory key={record.id} id={record.id} bindingId={binding?.cwd === record.cwd && binding.id === record.bindingId ? binding.id : undefined} learned={Boolean(record.learnedMethod)} /> : null}
      </>
    );
  },
  filterNote: (record, config) => `发送前会过滤${config.bindings.find((binding) => binding.id === record.bindingId)?.allowCode ? "" : "代码块、"}路径和密钥`,
};

/** Orbit `DingtalkView`：钉钉 @ 消息的收件箱，和抖音共用一张界面。 */
export function DingtalkView() {
  return <ChannelInbox adapter={adapter} />;
}
