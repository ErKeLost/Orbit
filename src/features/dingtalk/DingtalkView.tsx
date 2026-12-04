import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { IconComponent } from "../../shared/ui/icons";
import { Toggle } from "../../shared/ui/controls";
import { useWorkspace } from "../../lib/store";
import { report } from "../../lib/rpc";
import {
  DINGTALK_INBOX_KEY,
  DINGTALK_STATUS_KEY,
  dingtalkBindingMode,
  dingtalkInbox,
  dingtalkInboxClear,
  dingtalkInboxRemove,
  dingtalkInboxUpdate,
  dingtalkInstall,
  dingtalkLogin,
  dingtalkSaveConfig,
  dingtalkSend,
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
import { useChannelWaiting } from "../channels/useChannelWaiting";
import { confidencePercent, effectiveMode, listenerActivity, listenerText } from "./model/draft";

/** 等你处理的钉钉条数：侧栏徽标用。和面板共用同一份查询缓存。 */
export function useDingtalkWaiting(): number {
  return useChannelWaiting(DINGTALK_STATUS_KEY, () => dingtalkStatus() as Promise<ChannelStatusLike>);
}

/** 没绑定项目的群：选一个项目即绑定，这条消息接着处理。 */
async function bindGroup(config: DingtalkConfig, record: DingtalkRecord, cwd: string) {
  await dingtalkSaveConfig({
    ...config,
    bindings: [
      ...config.bindings,
      { id: "", conversationId: record.conversationId, title: record.title, cwd, enabled: true, mode: "", permission: "readonly", allowedSenders: [], allowCode: false, sessionPath: "" },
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
          {direct ? `把握达到 ${confidencePercent(config.minConfidence)} 且无需你处理时自动发出。` : "本群的草稿由你确认后发出。"}
        </p>
      </div>
      <Toggle label="本群直接发送" on={direct} disabled={save.isPending} onChange={(on) => save.mutate(on ? "auto" : "draft")} />
    </div>
  );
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
  unbound: (record, rawConfig, refresh) => (
    <BindProject
      label="还没有绑定项目"
      placeholder={
        <>
          选一个项目，起草就在它里面进行 · <code>{record.conversationId}</code>
        </>
      }
      onPick={async (cwd) => {
        await bindGroup(rawConfig as DingtalkConfig, record, cwd);
        refresh();
      }}
    />
  ),
  replySettings: (record, rawConfig) => {
    const config = rawConfig as DingtalkConfig;
    const binding = config.bindings.find((item) => item.conversationId === record.conversationId);
    return binding ? <GroupReplyMode key={binding.id} binding={binding} config={config} /> : null;
  },
  filterNote: (record, config) => `发送前会过滤${config.bindings.find((binding) => binding.id === record.bindingId)?.allowCode ? "" : "代码块、"}路径和密钥`,
};

/** Orbit `DingtalkView`：钉钉 @ 消息的收件箱，和抖音共用一张界面。 */
export function DingtalkView() {
  return <ChannelInbox adapter={adapter} />;
}
