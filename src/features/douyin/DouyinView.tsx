import { Loader, type IconComponent } from "../../shared/ui/icons";
import { useWorkspace, type Panel, type SettingsPage } from "../../lib/store";
import { report } from "../../lib/rpc";
import { douyinInbox, douyinInboxClear, douyinInboxRemove, douyinInboxUpdate, douyinInstall, douyinLogin, douyinPollNow, douyinSend, douyinStatus, DOUYIN_INBOX_KEY, DOUYIN_STATUS_KEY, type DouyinStatusReport } from "../../lib/douyin";
import { relativeFromNow } from "../../lib/automations";
import { DouyinMark } from "../../shared/ui/DouyinMark";
import { ChannelInbox, type ChannelStatusLike, type InboxAdapter } from "../channels/ChannelInbox";
import { useChannelWaiting } from "../channels/useChannelWaiting";

/** 等你处理的抖音评论数：侧栏徽标用。 */
export function useDouyinWaiting(): number {
  return useChannelWaiting(DOUYIN_STATUS_KEY, () => douyinStatus());
}

function pollerText(status: DouyinStatusReport): string {
  const every = Math.round(status.config.pollIntervalSecs / 60);
  const last = status.poller.lastPollAt ? `上次 ${relativeFromNow(status.poller.lastPollAt)}` : "还没拉过";
  switch (status.poller.state) {
    case "idle":
      return `每 ${every} 分钟拉一次评论 · ${last}`;
    case "polling":
      return "正在拉评论…";
    default:
      return "轮询没在跑";
  }
}

const adapter: InboxAdapter = {
  source: "douyin",
  title: "抖音",
  mark: DouyinMark as unknown as IconComponent,
  statusKey: DOUYIN_STATUS_KEY,
  inboxKey: DOUYIN_INBOX_KEY,
  status: (refresh) => douyinStatus(refresh) as Promise<ChannelStatusLike>,
  inbox: douyinInbox,
  update: douyinInboxUpdate,
  clear: douyinInboxClear,
  remove: douyinInboxRemove,
  send: douyinSend,
  settingsPage: "douyin" as SettingsPage,
  emptyList: (filter) => (filter === "waiting" ? "没有等你的回复" : filter === "open" ? "没有进行中的" : "还没有新评论"),
  emptyDetail: (status, openSettings) =>
    status?.config.enabled ? (
      <p className="text-ui font-medium text-ink-1">还没有新评论</p>
    ) : (
      <>
        <p className="text-ui font-medium text-ink-1">先装 CLI、扫码登录，再开启轮询</p>
        <p className="max-w-64 text-xs leading-relaxed text-ink-3">登录后 Orbit 定时拉作品评论，在对应项目里起草回复。</p>
        <button type="button" onClick={openSettings} className="h-7 rounded-md bg-ink-1 px-3 text-xs font-medium text-background-base hover:bg-ink-1/70">
          去设置
        </button>
      </>
    ),
  nextStep: (raw, refresh, setBusy) => {
    const status = raw as DouyinStatusReport;
    const openSettings = () => useWorkspace.getState().set({ panel: "settings", settingsPage: "douyin" });
    const login = () => void douyinLogin().then(refresh).catch(report);
    const running = status.login.state === "running" ? "等抖音扫码…" : status.install.state === "running" ? status.install.message : "";
    const failed = status.install.state === "failed" ? status.install.message : status.login.state === "failed" ? status.login.message : "";
    const base = { running, failed };
    if (!status.cli.installed) {
      return {
        ...base,
        text: "douyin-open-cli 未安装",
        title: status.cli.error || status.cli.path,
        action: { label: "安装", onClick: () => { setBusy(true); void douyinInstall().then(refresh).catch(report).finally(() => setBusy(false)); } },
      };
    }
    if (status.auth.failed) return { ...base, text: "登录状态未知", title: status.auth.message, action: { label: "重试", onClick: refresh } };
    if (!status.auth.loggedIn) return { ...base, text: "未登录抖音", action: { label: "扫码登录", onClick: login } };
    if (!status.auth.canReply) {
      return { ...base, text: "没有回复评论的权限", tone: "warn", title: `缺少：${status.auth.missingScopes.join("、")}`, action: { label: "重新授权", onClick: login } };
    }
    if (!status.config.enabled) return { ...base, text: "轮询已关闭", action: { label: "开启", onClick: openSettings } };
    if (status.poller.state === "error") {
      return { ...base, text: status.poller.error, tone: "warn", title: "下一轮会自动重试", action: { label: "现在拉一次", onClick: () => void douyinPollNow().then(refresh).catch(report) } };
    }
    return { ...base, text: pollerText(status), title: `douyin-open-cli ${status.cli.version ?? ""}`, action: { label: "现在拉一次", onClick: () => void douyinPollNow().then(refresh).catch(report) } };
  },
  where: (record) => <>在作品「{record.title || "未命名"}」下评论</>,
  filterNote: () => "发送前会过滤代码块、路径和密钥。抖音没有幂等键：发送失败别直接重发，先去评论区看",
  overlay: (raw) => {
    const status = raw as DouyinStatusReport | undefined;
    if (!status || status.login.state !== "running") return null;
    return (
      <div className="mx-auto mt-6 flex w-full max-w-3xl flex-col items-center gap-3 px-6" role="dialog" aria-label="扫码登录抖音">
        <div className="rounded-xl border border-line bg-white p-3">
          {status.login.qrPng ? (
            <img src={`data:image/png;base64,${status.login.qrPng}`} alt="抖音登录二维码" className="size-48" />
          ) : (
            <Loader className="size-8 animate-spin text-ink-3" />
          )}
        </div>
        <p className="text-xs text-ink-3">{status.login.message}</p>
        {status.login.verificationUrl ? (
          <a href={status.login.verificationUrl} target="_blank" rel="noreferrer" className="text-xs text-accent">
            打不开二维码？用这个链接
          </a>
        ) : null}
      </div>
    );
  },
};

/** Orbit `DouyinView`：作品评论的收件箱。 */
export function DouyinView() {
  return <ChannelInbox adapter={adapter} />;
}

export const DOUYIN_PANEL: Panel = "douyin";
