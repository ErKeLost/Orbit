import { useState } from "react";
import { confirm } from "@tauri-apps/plugin-dialog";
import { invoke } from "../../lib/native";
import { report } from "../../lib/rpc";

export function WorktreeRemoveButton({
  project,
  id,
  branch,
  cwd,
  disabled = false,
  onBusyChange,
  onRemoved,
}: {
  project: string;
  id: string;
  branch: string;
  cwd?: string;
  disabled?: boolean;
  onBusyChange?: (busy: boolean) => void;
  onRemoved: () => void;
}) {
  const [busy, setBusy] = useState(false);
  async function remove() {
    if (busy || disabled) return;
    setBusy(true);
    onBusyChange?.(true);
    try {
      const accepted = await confirm(`归档移除 ${branch} 的本地工作树目录？会保留分支和会话历史（可随时恢复），并清理被忽略的构建产物。`, {
        title: "归档工作树", kind: "warning", okLabel: "归档移除", cancelLabel: "取消",
      });
      if (accepted) {
        if (cwd) {
          window.dispatchEvent(new CustomEvent("orbit:close-worktree-terminals", { detail: { cwd } }));
          await new Promise(resolve => setTimeout(resolve, 60));
        }
        await invoke("remove_session_worktree", { project, id, allowIgnored: true });
        onRemoved();
      }
    } catch (error) {
      report(error);
    } finally {
      setBusy(false);
      onBusyChange?.(false);
    }
  }
  return <button type="button" disabled={busy || disabled} aria-label={`移除工作树 ${branch}`}
    className="shrink-0 rounded px-2 py-1 text-xs text-ink-2 hover:bg-fill-strong disabled:opacity-50"
    onClick={() => void remove()}>归档</button>;
}
