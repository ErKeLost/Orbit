/**
 * 频道的网页端那一半：Rust 收下一条来话（钉钉的 @、抖音的评论）后，在**它绑定的项目**里开一个
 * 后台 Pi 会话让 agent 起草回复，等这一轮结束把草稿写回收件箱；模式是 auto 且把握够就直接发，
 * 否则提醒你去确认。
 *
 * 每个频道一个 [`ChannelRuntime`]，由一个[`ChannelAdapter`] 描述差异：怎么收件箱、怎么发、
 * 起草前取什么上下文、提示词怎么写、在哪个目录开 会话。和会话、通知、解析有关的都是共用的。
 */

import { useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { useWorkspace } from "../../lib/store";
import { answerDialog, connectionOwningSession, connectionSnapshot, report, request, setSessionRoots, subscribeSessionEvents } from "../../lib/rpc";
import { sendPrompt } from "../../lib/rpc-session";
import { messagePlainText, type PiMessage } from "../../lib/protocol";
import { normalizeProjectPath, projectExtraRoots, useProjects } from "../../lib/projects";
import type { DingtalkRecord, DingtalkRecordPatch } from "../../lib/dingtalk";
import { workspaceTabs } from "../shell/use-workspace-tabs";
import { toast } from "../../shared/ui/toast";
import { parseDraft, draftSummary } from "../dingtalk/model/draft";

/** 同时最多起草几条（每个频道）：连接预算是 8 条，别让一波来话把用户自己开的会话挤休眠了。 */
const MAX_IN_FLIGHT = 2;
/** 兜底轮询：事件丢了（窗口刚起来、监听重连）也不能让排队的消息一直等。 */
const SWEEP_MS = 30_000;

export type DraftTarget = {
  cwd: string;
  /** 接着这个会话起草（空 = 新会话）。 */
  sessionPath: string;
  readonly: boolean;
  bindingId: string;
};

export type ChannelAdapter = {
  source: "dingtalk" | "douyin";
  statusKey: readonly string[];
  inboxKey: readonly string[];
  inbox: () => Promise<DingtalkRecord[]>;
  update: (id: string, patch: DingtalkRecordPatch) => Promise<DingtalkRecord>;
  send: (id: string, text: string, auto: boolean) => Promise<DingtalkRecord>;
  /** 记下某个绑定的专属会话文件。 */
  bindingSession: (bindingId: string, sessionPath: string) => Promise<unknown>;
  /** 起草前的准备：取上下文和配置，定在哪个目录开 会话、提示词是什么。 */
  prepare: (record: DingtalkRecord) => Promise<{ target: DraftTarget; prompt: string; notes?: string[]; timeoutSecs?: number }>;
  /** 能不能自动发；null = 能，否则是原因（真正的闸在 Rust）。 */
  autoSendBlocker: (record: DingtalkRecord) => Promise<string | null>;
  openPanel: () => void;
  /** 通知文案里的「哪里」：群名 / 作品名。 */
  placeOf: (record: DingtalkRecord) => string;
};

type InFlight = { record: DingtalkRecord; connectionId: string; stop: () => void };

/**
 * 群绑定的项目在 Orbit 注册表里的附加 root——这是项目配置，不写进提示词：走
 * `gui-workspace-set`（和普通会话一样）交给 agent，只读围栏也按它放开。
 */
export function extraRootsOf(cwd: string): string[] {
  const wanted = normalizeProjectPath(cwd);
  const project = useProjects.getState().projects.find((item) => normalizeProjectPath(item.path) === wanted);
  return project ? projectExtraRoots(project) : [];
}

/** 上只读 guard：工具收成 read/grep/find/ls，路径圈在项目（含附加 root）里。返回它有没有真的生效。 */
async function armGuard(connectionId: string, cwd: string, roots: string[]): Promise<boolean> {
  try {
    await request({ type: "prompt", message: `/gui-session-guard ${JSON.stringify({ level: "readonly", root: cwd, roots })}` }, 30_000, connectionId);
    const status = connectionSnapshot(connectionId)?.statuses?.["gui-session-guard"];
    return Boolean(status && JSON.parse(status).armed);
  } catch (error) {
    console.warn("channel: session guard not armed", error);
    return false;
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class ChannelRuntime {
  private readonly adapter: ChannelAdapter;
  private readonly inFlight = new Map<string, InFlight>();
  private pumping = false;

  constructor(adapter: ChannelAdapter) {
    this.adapter = adapter;
  }

  private async start(record: DingtalkRecord) {
    const { adapter } = this;
    const claimed = await adapter.update(record.id, { status: "running" });
    const { target, prompt, notes: preparedNotes = [], timeoutSecs = 600 } = await adapter.prepare(claimed);
    if (!target.cwd) throw new Error("这条来话还没有可起草的目录");

    const sessionPath = target.sessionPath && !connectionOwningSession(target.sessionPath) ? target.sessionPath : "";
    const connectionId = await workspaceTabs.openBackground(target.cwd, sessionPath ? { sessionPath } : {});
    const roots = extraRootsOf(target.cwd);
    if (roots.length) await setSessionRoots(roots, connectionId).catch((error) => console.warn("channel: extra roots not attached", error));
    const notes = [...claimed.notes, ...preparedNotes];
    if (target.readonly && !(await armGuard(connectionId, target.cwd, roots))) notes.push("只读 guard 没有生效：这一轮 agent 没有被限制成只读");

    const file = connectionSnapshot(connectionId)?.state?.sessionFile || sessionPath;
    if (file && target.bindingId && target.sessionPath !== file) {
      void adapter.bindingSession(target.bindingId, file).catch(() => undefined);
    }
    if (file !== claimed.sessionPath) await adapter.update(claimed.id, { sessionPath: file });

    let assistant: PiMessage | undefined;
    const entry: InFlight = {
      record: { ...claimed, sessionPath: file, notes },
      connectionId,
      stop: () => {
        window.clearTimeout(timer);
        unsubscribe();
      },
    };
    // 轮询和历史加载都会改变 transcript.running。Pi 的 agent_settled 才覆盖自动重试的整轮。
    // 从本轮的 message_end 拿正文，续会话时也能把草稿限定在当前一轮。
    const unsubscribe = subscribeSessionEvents(connectionId, ({ sessionFile, event }) => {
      if (entry.record.sessionPath && sessionFile !== entry.record.sessionPath) return;
      if (sessionFile) entry.record.sessionPath = sessionFile;
      if (event.type === "message_end" && event.message?.role === "assistant") assistant = event.message;
      if (event.type === "agent_settled") {
        const lastAssistant = assistant;
        const aborted = event.aborted === true;
        // 源事件先于快照。等当条事件落到快照上再读取对话框和错误。
        queueMicrotask(() => void this.finish(entry, () => this.finalize(entry, lastAssistant, aborted)));
      }
    });
    const timer = window.setTimeout(() => {
      void this.finish(entry, () => adapter.update(claimed.id, { status: "failed", error: `agent 在 ${timeoutSecs} 秒内没有答完，会话还在侧栏里跑着` }));
    }, timeoutSecs * 1000);
    this.inFlight.set(connectionId, entry);
    try {
      const submitted = await sendPrompt({ type: "prompt", message: prompt }, connectionId, false);
      if (submitted?.disposition && submitted.disposition !== "started") throw new Error("Pi 没有开始起草");
    } catch (error) {
      if (this.release(entry)) throw error;
    }
  }

  /** 一条一条地把排队的来话送去起草。 */
  async pump() {
    const { adapter } = this;
    if (this.pumping) return;
    this.pumping = true;
    const attempted = new Set<string>();
    try {
      while (this.inFlight.size < MAX_IN_FLIGHT) {
        const next = (await adapter.inbox()).filter((record) => record.status === "queued" && !attempted.has(record.id)).sort((a, b) => a.receivedAt - b.receivedAt)[0];
        if (!next) return;
        attempted.add(next.id);
        try {
          await this.start(next);
        } catch (error) {
          report(error);
          await adapter.update(next.id, { status: "failed", error: describe(error) }).catch(() => undefined);
        }
      }
    } finally {
      this.pumping = false;
    }
  }

  private release(entry: InFlight) {
    if (this.inFlight.get(entry.connectionId) !== entry) return false;
    this.inFlight.delete(entry.connectionId);
    entry.stop();
    return true;
  }

  private async finish(entry: InFlight, task: () => Promise<unknown>) {
    if (!this.release(entry)) return;
    try {
      await task();
    } catch (error) {
      report(error);
      await this.adapter.update(entry.record.id, { status: "failed", error: describe(error) }).catch(() => undefined);
    } finally {
      void this.pump();
    }
  }

  private async finalize(entry: InFlight, assistant: PiMessage | undefined, aborted: boolean) {
    const { adapter } = this;
    const { record, connectionId } = entry;
    if (aborted) {
      await adapter.update(record.id, { status: "failed", error: "这一轮被中止了" });
      return;
    }
    // agent 反问了一个问题：起草不该等人，把处理权交回收件箱。
    const snapshot = connectionSnapshot(connectionId);
    const dialogs = snapshot?.dialogs ?? [];
    if (dialogs.length) {
      for (const dialog of dialogs) void answerDialog(dialog, { cancelled: true }, connectionId).catch(() => undefined);
      await adapter.update(record.id, { status: "needs_you", needsHuman: true, notes: [...record.notes, "agent 起草前想先问你一个问题，已取消；点「打开会话」可以接着聊"] });
      toast.warning(`${adapter.placeOf(record)} 有人等你`, { description: "agent 起草前想先问你一个问题", action: { label: "去看", onClick: adapter.openPanel } });
      return;
    }
    const completed = assistant?.stopReason === "stop" || assistant?.stopReason === "length";
    const parsed = parseDraft(completed ? messagePlainText(assistant) : "");
    if (!parsed.body) {
      const error = assistant?.errorMessage || snapshot?.transcript.error || "agent 没有给出回复正文";
      await adapter.update(record.id, { status: "failed", error });
      return;
    }
    const status = parsed.needsMe || parsed.confidence == null ? "needs_you" : "drafted";
    const updated = await adapter.update(record.id, {
      status,
      draft: parsed.body,
      confidence: parsed.confidence,
      needsHuman: parsed.needsMe,
      sessionPath: record.sessionPath,
      error: "",
      notes: [...record.notes, ...(parsed.basis ? [`依据：${parsed.basis}`] : []), ...parsed.warnings],
    });
    const sessionName = `${adapter.source === "douyin" ? "抖音" : "钉钉"} · ${adapter.placeOf(record)}：${draftSummary({ ...record, draft: record.text }, 32)}`;
    void request({ type: "set_session_name", name: sessionName }, 30_000, connectionId).catch(() => undefined);

    const blocker = status === "needs_you"
      ? "等你确认"
      : await adapter.autoSendBlocker(updated).catch(() => "暂时无法读取自动回复设置");
    if (blocker) {
      const summary = draftSummary(updated);
      const options = { description: `${summary}（把握 ${Math.round((updated.confidence ?? 0) * 100)}%，${blocker}）`, action: { label: "去确认", onClick: adapter.openPanel } };
      if (status === "needs_you") toast.warning(`${adapter.placeOf(record)} 需要你本人`, { ...options, description: summary });
      else toast.info(`草稿就绪：${adapter.placeOf(record)}`, options);
      return;
    }
    try {
      await adapter.send(updated.id, parsed.body, true);
      toast.success(`已替你回复 ${adapter.placeOf(record)}`, { description: draftSummary(updated), action: { label: "查看", onClick: adapter.openPanel } });
    } catch (error) {
      toast.warning("自动回复没发出去，等你确认", { description: describe(error), action: { label: "去确认", onClick: adapter.openPanel } });
    }
  }
}

/** 挂在 App 上一次；只在桌面窗口里干活（手机没有 Pi 连接）。 */
export function useChannelBridge(runtime: ChannelRuntime, adapter: Pick<ChannelAdapter, "statusKey" | "inboxKey">, subscribe: (onChange: () => void, onMessage: () => void) => Promise<() => void>) {
  const runtimeTarget = useWorkspace((state) => state.runtimeTarget);
  const desktop = runtimeTarget === "desktop";
  const queryClient = useQueryClient();

  useEffect(() => {
    if (!desktop) return;
    const off = subscribe(
      () => {
        void queryClient.invalidateQueries({ queryKey: adapter.statusKey });
        void queryClient.invalidateQueries({ queryKey: adapter.inboxKey });
        void runtime.pump();
      },
      () => void runtime.pump(),
    );
    const sweep = window.setInterval(() => void runtime.pump(), SWEEP_MS);
    void runtime.pump();
    return () => {
      window.clearInterval(sweep);
      void off.then((unlisten) => unlisten()).catch(() => undefined);
    };
  }, [desktop, queryClient, runtime, adapter, subscribe]);
}
