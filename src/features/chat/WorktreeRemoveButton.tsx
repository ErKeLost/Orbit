import { useState } from "react";
import { confirm } from "@tauri-apps/plugin-dialog";
import { invoke } from "../../lib/native";
import { report } from "../../lib/rpc";

export function WorktreeRemoveButton({ project, id, branch, onRemoved }: {
  project: string;
  id: string;
  branch: string;
  onRemoved: () => void;
}) {
  const [busy, setBusy] = useState(false);
  async function remove() {
    setBusy(true);
    try {
      const accepted = await confirm(`移除 ${branch} 的本地工作树？保留分支和会话历史，可在此恢复工作树。`, {
        title: "移除工作树", kind: "warning", okLabel: "移除", cancelLabel: "取消",
      });
      if (accepted) {
        await invoke("remove_session_worktree", { project, id });
        onRemoved();
      }
    } catch (error) {
      report(error);
    } finally {
      setBusy(false);
    }
  }
  return <button type="button" disabled={busy} aria-label={`移除工作树 ${branch}`}
    className="shrink-0 rounded px-2 py-1 text-xs text-ink-2 hover:bg-fill-strong disabled:opacity-50"
    onClick={() => void remove()}>移除</button>;
}
