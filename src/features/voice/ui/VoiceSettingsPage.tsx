/**
 * 设置 → 语音。
 *
 * 断句、打断、闲聊、出声都在 Rime Prism。这里只留那把 Key。
 * 手机上的通话也用这一把 Key：麦和喇叭在手机上，接通在已配对的电脑上。
 * Jev 只判这句要不要交给正在用的会话。
 */
import { useEffect, useState } from "react";
import { toast } from "../../../shared/ui/toast";
import { Group, Input, Row, SecondaryButton } from "../../../shared/ui/controls";
import { invoke } from "@/lib/native";
import { persistState } from "@/lib/persistent";
import { restartCompanion } from "@/features/companion/controller";
import {
  COMPANION_KILL_SHORTCUT,
  COMPANION_TALK_SHORTCUT_KEY,
  DEFAULT_COMPANION_TALK_SHORTCUT,
  readCompanionTalkShortcut,
  writeCompanionTalkShortcut,
} from "@/features/companion/model/bridge";

type EscapeWatchStatus = { watching: boolean; permission: boolean };

export function VoiceSettingsPage() {
  const [hasKey, setHasKey] = useState(false);
  const [keyDraft, setKeyDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [talkDraft, setTalkDraft] = useState(() => readCompanionTalkShortcut());
  const [talk, setTalk] = useState(() => readCompanionTalkShortcut());
  const [escape, setEscape] = useState<EscapeWatchStatus | null>(null);

  useEffect(() => {
    let live = true;
    void invoke<EscapeWatchStatus>("companion_escape_status")
      .then(value => { if (live) setEscape({ watching: value?.watching === true, permission: value?.permission === true }) })
      .catch(() => undefined);
    return () => { live = false };
  }, []);

  const saveTalk = () => {
    try {
      const stored = writeCompanionTalkShortcut(talkDraft);
      persistState(COMPANION_TALK_SHORTCUT_KEY, stored);
      setTalk(stored);
      setTalkDraft(stored);
      // The shortcut is read when the controller installs, so it is reinstalled now.
      restartCompanion();
      toast.success("已更新按住说话的快捷键");
    } catch (cause) {
      toast.error("快捷键不可用", { description: cause instanceof Error ? cause.message : String(cause) });
    }
  };

  useEffect(() => {
    let live = true;
    void invoke<{ hasCredential?: boolean }>("rime_config")
      .then(value => { if (live) setHasKey(value.hasCredential === true) })
      .catch((cause: unknown) => { if (live) setError(cause instanceof Error ? cause.message : String(cause)) });
    return () => { live = false };
  }, []);

  const saveKey = async () => {
    const key = keyDraft.trim();
    if (!key || saving) return;
    setSaving(true);
    try {
      const result = await invoke<{ hasCredential?: boolean }>("save_rime_api_key", { apiKey: key });
      setHasKey(result.hasCredential === true);
      setKeyDraft("");
      toast.success("已保存 Rime API Key");
    } catch (cause) {
      toast.error("保存密钥失败", { description: cause instanceof Error ? cause.message : String(cause) });
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="flex flex-col gap-6">
      {error ? <p className="text-xs text-negative">{error}</p> : null}

      <Group title="凭据" description="API Key 存在 Pi 的 auth.json 里，只在后端使用，页面拿不到它。">
        <Row anchorId="voice-key" label="Rime API Key" description={hasKey ? "已保存。填新的会覆盖。" : "还没有保存，语音页会拒绝开麦。"}>
          <div className="flex items-center gap-2">
            <Input
              type="password"
              autoComplete="off"
              placeholder={hasKey ? "•••••••• 已保存" : "rime_…"}
              value={keyDraft}
              onChange={event => setKeyDraft(event.target.value)}
            />
            <SecondaryButton disabled={!keyDraft.trim() || saving} onClick={() => void saveKey()}>
              保存
            </SecondaryButton>
          </div>
        </Row>
      </Group>

      <Group title="这一通怎么走" description="麦、断句、打断、闲聊、出声都是 Rime Prism。手机连上电脑之后，麦和喇叭在手机上，Key 和接通仍在电脑上。">
        <Row label="语言" description="Prism 现在只说英语，听也只按英语。中文说进去它不会按中文回。这是他们现在的边界，不是这边还能补的。" />
        <Row label="音色" description="通话用 aurora。挂断之后的一句播报用 Coda 的 celeste，同一把 Key。" />
        <Row label="唤起" description="Android 上连按两次音量减，从任何页面打开语音并开始这一通。音量本身仍会变。" />
      </Group>

      <Group title="伙伴浮层" description="按住说话，Orbit 在屏幕上圈出它要碰的位置。Pi 决定做什么，Jev 只选元素；浮层永远不抢前台。">
        <Row anchorId="voice-companion-talk" label="按住说话" description={`现在是 ${talk}。从任何应用里按住它说话，松开就断句。⌃Space 在多输入法的 Mac 上会切输入法，所以默认不用它。`}>
          <div className="flex items-center gap-2">
            <Input
              autoComplete="off"
              spellCheck={false}
              placeholder={DEFAULT_COMPANION_TALK_SHORTCUT}
              value={talkDraft}
              onChange={event => setTalkDraft(event.target.value)}
            />
            <SecondaryButton disabled={!talkDraft.trim() || talkDraft.trim() === talk} onClick={saveTalk}>
              保存
            </SecondaryButton>
          </div>
        </Row>
        <Row
          anchorId="voice-companion-stop"
          label="停止"
          description={`固定为 ${COMPANION_KILL_SHORTCUT}：停掉正在跑的操作、切断播报、收起浮层，通话保持。${
            escape?.watching
              ? "Esc ×2 已开启：任何应用里连按两次 Esc 也能停。"
              : escape?.permission
                ? "Esc ×2 未开启，重启 Orbit 后会再试。"
                : "Esc ×2 未开启：需要在「系统设置 → 隐私与安全性 → 输入监控」里允许 Orbit。"
          }`}
        />
      </Group>
    </div>
  );
}
