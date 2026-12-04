import { useEffect, useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Button, Group, Input, Row, Segmented, Slider, TextArea, Toggle } from "../../../shared/ui/controls";
import { useWorkspace } from "../../../lib/store";
import { useProjects, activeProjects } from "../../../lib/projects";
import { toast } from "../../../shared/ui/toast";
import { Plus, Trash } from "../../../shared/ui/icons";
import {
  DOUYIN_INBOX_KEY,
  DOUYIN_STATUS_KEY,
  DOUYIN_VIDEOS_KEY,
  douyinInstall,
  douyinLogout,
  douyinPollNow,
  douyinSaveConfig,
  douyinStatus,
  douyinVideos,
  type DouyinConfig,
  type DouyinStatusReport,
  type DouyinVideoBinding,
} from "../../../lib/douyin";
import { ProjectPicker } from "../../channels/ProjectPicker";
import { Select } from "../../../shared/ui/controls";

/**
 * 抖音频道设置。核心是「定时拉评论 → 在哪起草 → 怎么发」：工作目录或作品 ↔ 项目决定
 * agent 在哪个目录里起草，人设决定口吻，模式和阈值决定要不要你点一下。
 */

const DEFAULT_PERSONA = "技术的、直接的、不说客套话；回答具体问题，不引流。";

function newBinding(cwd: string, itemId = "", title = ""): DouyinVideoBinding {
  return { id: "", itemId, title, cwd, enabled: true, sessionPath: "" };
}

function pollLabel(seconds: number) {
  const minutes = Math.round(seconds / 60);
  return minutes < 60 ? `${minutes} 分钟` : `${Math.round(minutes / 60)} 小时`;
}

export function DouyinSettingsPage() {
  const desktop = useWorkspace((state) => state.runtimeTarget === "desktop");
  const cwd = useWorkspace((state) => state.cwd);
  const { projects } = useProjects();
  const queryClient = useQueryClient();
  const status = useQuery({ queryKey: DOUYIN_STATUS_KEY, queryFn: () => douyinStatus(true), enabled: desktop });
  const videos = useQuery({
    queryKey: DOUYIN_VIDEOS_KEY,
    queryFn: douyinVideos,
    enabled: desktop && Boolean(status.data?.auth.loggedIn),
    staleTime: 10 * 60_000,
  });
  const [draft, setDraft] = useState<DouyinConfig | null>(null);
  const [busy, setBusy] = useState("");

  const saved = status.data?.config;
  useEffect(() => {
    if (saved) setDraft(saved);
  }, [saved]);
  const dirty = Boolean(draft && saved && JSON.stringify(draft) !== JSON.stringify(saved));
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: DOUYIN_STATUS_KEY });
    void queryClient.invalidateQueries({ queryKey: DOUYIN_INBOX_KEY });
  };

  const fallbackCwd = activeProjects(projects).find((item) => item.path === cwd)?.path ?? activeProjects(projects)[0]?.path ?? cwd;
  const myVideos = useMemo(() => (videos.data ?? []).filter((video) => !draft?.bindings.some((binding) => binding.itemId === video.itemId)), [videos.data, draft?.bindings]);
  const videoOptions = [
    { value: "", label: videos.isLoading ? "正在读取作品…" : myVideos.length ? "从我的作品里选…" : "没有可选的作品", disabled: true },
    ...myVideos.map((video) => ({ value: video.itemId, label: `${video.title || "未命名"}（${video.itemId.slice(-6)}）` })),
  ];

  const patch = (next: Partial<DouyinConfig>) => setDraft((current) => (current ? { ...current, ...next } : current));
  const patchBinding = (index: number, next: Partial<DouyinVideoBinding>) =>
    setDraft((current) => (current ? { ...current, bindings: current.bindings.map((binding, i) => (i === index ? { ...binding, ...next } : binding)) } : current));

  const save = async () => {
    if (!draft) return;
    setBusy("save");
    try {
      const result = await douyinSaveConfig(draft);
      setDraft(result);
      refresh();
      toast.success("抖音设置已保存", { showTimestamp: false });
    } catch (error) {
      toast.error("没保存成功", { description: error instanceof Error ? error.message : String(error) });
    } finally {
      setBusy("");
    }
  };

  const act = (name: string, task: () => Promise<unknown>, done: string) => {
    setBusy(name);
    void task()
      .then((result) => {
        refresh();
        if (done) toast.success(typeof result === "number" ? `${done}：收下 ${result} 条` : done);
      })
      .catch((error) => toast.error(error instanceof Error ? error.message : String(error)))
      .finally(() => setBusy(""));
  };

  if (!draft || !status.data) {
    return <p className="settings-empty-note">{desktop ? "正在读取…" : "请在电脑端管理抖音频道。CLI 和会话都跑在运行 Pi 的电脑上。"}</p>;
  }
  const report = status.data as DouyinStatusReport;
  const { cli, auth, login, install, poller } = report;

  return (
    <div className="flex flex-col gap-6">
      <Group title="连接" description="用官方开源的 douyin-open-cli 以你本人的账号读评论、回评论。装进 Orbit 的那份在应用数据目录里，不动全局环境，也不会往 ~/.agents/skills 铺 Skill。">
        <Row label="douyin-open-cli" anchorId="douyin-cli" description={cli.installed ? `${cli.version ?? ""} ${cli.managed ? "· Orbit 自己装的那份" : ""}` : cli.error || "没有找到"}>
          <Input aria-label="CLI 路径" value={draft.cliPath} placeholder={cli.installed ? cli.path : "留空自动查找；或填 /path/to/douyin-open-cli"} onChange={(event) => patch({ cliPath: event.target.value })} className="w-72" />
          {!cli.installed ? (
            <Button variant="outline" disabled={busy !== ""} onClick={() => act("install", douyinInstall, "")}>
              {install.state === "running" ? "正在安装…" : "安装到 Orbit"}
            </Button>
          ) : null}
          {install.state === "running" ? <span className="text-xs text-ink-3">{install.message}</span> : null}
          {install.state === "failed" ? <span className="text-xs text-[var(--color-negative,#dc2626)]">{install.message}</span> : null}
        </Row>
        {cli.installed ? (
          <Row label="抖音账号" anchorId="douyin-account" description={auth.loggedIn ? `已登录${auth.openId ? ` · ${auth.openId}` : ""}${auth.canReply ? "" : " · 没有回复评论的权限"}` : auth.failed ? `登录状态未知：${auth.message}` : "还没有登录"}>
            {auth.loggedIn ? (
              <Button variant="outline" disabled={busy !== ""} onClick={() => act("logout", douyinLogout, "已退出登录")}>
                退出登录
              </Button>
            ) : null}
            {login.state === "running" ? <span className="text-xs text-ink-3">{login.message}（二维码在「抖音」面板里）</span> : null}
            {login.state === "failed" ? <span className="text-xs text-[var(--color-negative,#dc2626)]">{login.message}</span> : null}
          </Row>
        ) : null}
        <Row label="定时拉评论" description={draft.enabled ? (poller.state === "error" ? `上一轮出错：${poller.error}，会按周期重试` : poller.state === "stopped" ? "已开启，保存后开始" : `运行中 · 上次 ${poller.lastPollAt ? new Date(poller.lastPollAt).toLocaleTimeString() : "还没拉过"}`) : "关着：不拉评论，也不起草。"}>
          <Toggle label="定时拉评论" on={draft.enabled} onChange={(enabled) => patch({ enabled })} />
          <Button variant="ghost" disabled={!auth.loggedIn} onClick={() => act("poll", douyinPollNow, "已拉一轮")}>
            现在拉一次
          </Button>
        </Row>
      </Group>

      <Group title="看哪些评论" description="每条作品只拉最新一页评论；自己的评论和「回复的回复」不处理。">
        <Row label="范围">
          <Segmented
            label="看哪些作品"
            value={draft.watch}
            options={[{ value: "all", label: "最近的作品" }, { value: "bound", label: "只看绑定了项目的" }]}
            onChange={(watch) => patch({ watch: watch as DouyinConfig["watch"] })}
          />
        </Row>
        {draft.watch === "all" ? (
          <Row label="最近几条">
            <Slider label="最近几条作品" value={draft.recentVideos} display={`${draft.recentVideos} 条`} min={1} max={30} onChange={(recentVideos) => patch({ recentVideos })} />
          </Row>
        ) : null}
        <Row label="多久拉一次" anchorId="douyin-poll-interval">
          <Slider label="拉取间隔" value={draft.pollIntervalSecs} display={pollLabel(draft.pollIntervalSecs)} min={60} max={3600} step={60} onChange={(pollIntervalSecs) => patch({ pollIntervalSecs })} />
        </Row>
        <Row label="多旧的评论还回" description="太旧的评论多半已经没人看了，回也没用。">
          <Slider label="评论时效" value={draft.maxCommentAgeSecs} display={`${Math.round(draft.maxCommentAgeSecs / 3600)} 小时`} min={3600} max={72 * 3600} step={3600} onChange={(maxCommentAgeSecs) => patch({ maxCommentAgeSecs })} />
        </Row>
      </Group>

      <Group title="在哪起草" description="没绑定项目的作品在工作目录里起草：放文案、人设、素材的目录。绑定了项目的作品在那个项目里起草——开发日志类的内容就能从代码里答「这是怎么做的」。">
        <Row label="工作目录" anchorId="douyin-workspace">
          <ProjectPicker label="工作目录" value={draft.workspace} onChange={(workspace) => patch({ workspace })} className="max-w-72" />
        </Row>
        <Row label="口吻" description="告诉 agent 你是谁、怎么说话。会写进每一次起草。">
          <TextArea aria-label="人设" rows={3} value={draft.persona} placeholder={DEFAULT_PERSONA} onChange={(event) => patch({ persona: event.target.value })} className="max-w-xl text-sm" />
        </Row>
      </Group>

      <Group title="回复方式" description="评论区是公开的：默认只给草稿；开自动也要过把握和「需要我本人」两道闸，再加每小时上限。">
        <Row label="模式" anchorId="douyin-mode">
          <Segmented label="回复模式" value={draft.mode} options={[{ value: "draft", label: "先给草稿" }, { value: "auto", label: "把握够就发" }]} onChange={(mode) => patch({ mode: mode as DouyinConfig["mode"] })} />
        </Row>
        <Row label="自动发送的把握阈值" description="agent 在输出里给自己的把握；低于这个数的草稿留给你确认。">
          <Slider label="把握阈值" value={draft.minConfidence} display={`${Math.round(draft.minConfidence * 100)}%`} min={0.5} max={1} step={0.05} onChange={(minConfidence) => patch({ minConfidence })} />
        </Row>
        <Row label="回复长度上限" description="评论很短。超过会截断。">
          <Slider label="回复长度上限" value={draft.maxReplyChars} display={`${draft.maxReplyChars} 字`} min={50} max={1000} step={10} onChange={(maxReplyChars) => patch({ maxReplyChars })} />
        </Row>
        <Row label="每条作品每小时最多起草" description="超出的评论记为已忽略，不耗 token。">
          <Slider label="每小时起草上限" value={draft.maxRunsPerHour} display={`${draft.maxRunsPerHour} 次`} min={1} max={60} onChange={(maxRunsPerHour) => patch({ maxRunsPerHour })} />
        </Row>
        <Row label="每条作品每小时最多自动回复" description="只管自动发的；你手动确认的不算。刷评论是抖音封号的典型行为，别调高。">
          <Slider label="每小时自动回复上限" value={draft.maxRepliesPerHour} display={`${draft.maxRepliesPerHour} 条`} min={1} max={30} onChange={(maxRepliesPerHour) => patch({ maxRepliesPerHour })} />
        </Row>
      </Group>

      <Group
        title={`作品 ↔ 项目${draft.bindings.length ? `（${draft.bindings.length}）` : ""}`}
        description="可选：某条作品的评论在指定项目里起草。登录后可以直接从我的作品里选。"
        action={
          <span className="flex items-center gap-2">
            <Select label="从我的作品里选" value="" className="max-w-64" options={videoOptions} onChange={(itemId) => { const video = (videos.data ?? []).find((item) => item.itemId === itemId); if (video) patch({ bindings: [...draft.bindings, newBinding(fallbackCwd, video.itemId, video.title)] }); }} disabled={!auth.loggedIn} />
            <Button variant="outline" onClick={() => patch({ bindings: [...draft.bindings, newBinding(fallbackCwd)] })}>
              <Plus className="size-3.5" /> 手动添加
            </Button>
          </span>
        }
      >
        {!draft.bindings.length ? (
          <div data-setting-id="douyin-bindings" className="px-4 py-3 text-xs text-ink-3">没有绑定：所有作品都在工作目录里起草。</div>
        ) : (
          <div data-setting-id="douyin-bindings" className="divide-y divide-line">
            {draft.bindings.map((binding, index) => {
              return (
                <div key={binding.id || `new-${index}`} className="px-4 py-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <Input aria-label="作品标题" value={binding.title} placeholder="作品标题（备注用）" onChange={(event) => patchBinding(index, { title: event.target.value })} className="w-64" />
                    <Input aria-label="作品 ID" value={binding.itemId} placeholder="作品 ID（数字）" onChange={(event) => patchBinding(index, { itemId: event.target.value })} className="w-64 font-mono" />
                    <span className="ml-auto flex items-center gap-2">
                      <Toggle label={`启用 ${binding.title || "这条作品"}`} on={binding.enabled} onChange={(enabled) => patchBinding(index, { enabled })} />
                      <button type="button" aria-label="删除这个绑定" title="删除这个绑定" onClick={() => patch({ bindings: draft.bindings.filter((_, i) => i !== index) })} className="grid size-7 place-items-center rounded-md text-ink-3 hover:bg-fill-strong hover:text-ink-1">
                        <Trash className="size-3.5" strokeWidth={1.75} />
                      </button>
                    </span>
                  </div>
                  <div className="mt-3 flex flex-wrap items-center gap-2 text-xs">
                    <span className="text-ink-3">项目</span>
                    <ProjectPicker value={binding.cwd} onChange={(path) => patchBinding(index, { cwd: path })} />
                    {binding.sessionPath ? <span className="text-ink-3" title={binding.sessionPath}>接着会话 {binding.sessionPath.split("/").at(-1)}</span> : null}
                  </div>
                </div>
              );
            })}
          </div>
        )}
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
    </div>
  );
}

export default DouyinSettingsPage;
