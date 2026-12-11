import { closeWorkspaceConnection, connectionCwd, connectionOwningSession, connectionSnapshot, openWorkspaceConnection, report, sendPrompt, subscribeSnapshot } from "../../../lib/rpc";
import { normalizeProjectPath, sessionPathKey } from "../../../lib/projects";
import { inboxAskFor } from "../../../lib/inbox-ask";
import { useWorkspace } from "../../../lib/store";
import { toast } from "../../../shared/ui/toast";
import { workspaceTabs } from "../../shell/use-workspace-tabs";
import { useShell } from "../../shell/shellStore";
import { linkInboxSession } from "./inboxLinks";
import { waitForSessionFile } from "./inboxSessions";
import { getCiRepairs, removeCiRepair, setCiRepairSessionFile, trackCiRepair, type CiRepairOutcome } from "./ciRepairTracking";
import type { CiRepairRequest } from "./ciRepair";

export type RepairLink = { itemKey: string; provider: "github" | "gitlab"; url: string; repo: string; kind: string; number: number; title: string };

const activeRepairs = new Set<string>();

/** Observe the repair's turn on its own connection, independently of the Checks tab. */
function watchRepairTurn(connectionId: string, settle: (outcome: CiRepairOutcome) => void): () => void {
  let wasRunning = false;
  const stop = subscribeSnapshot(connectionId, () => {
    const snapshot = connectionSnapshot(connectionId);
    if (!snapshot || snapshot.connection === "offline") {
      finish("failed");
      return;
    }
    const { running, aborted, error } = snapshot.transcript;
    if (wasRunning && !running) finish(aborted ? "cancelled" : error ? "failed" : "completed");
    wasRunning = running;
  });
  function finish(outcome: CiRepairOutcome) {
    stop();
    settle(outcome);
  }
  return stop;
}

export async function startCiRepair({ cwd, request, sessionId, link }: {
  cwd: string;
  request: CiRepairRequest;
  sessionId?: string;
  link: RepairLink;
}): Promise<string> {
  const owner = sessionId ? connectionOwningSession(sessionId) : "";
  if (useWorkspace.getState().runtimeTarget === "mobile" && !owner) {
    throw new Error("请在桌面端开启新的修复会话，或选择已连接的会话。 ".trim());
  }
  const connectionId = owner || (sessionId
    ? await openWorkspaceConnection(cwd, `${cwd}#${crypto.randomUUID()}`, { sessionPath: sessionId, background: true })
    : await workspaceTabs.openBackground(cwd));
  const snapshot = connectionSnapshot(connectionId);
  const actualCwd = connectionCwd(connectionId);
  if (!snapshot || snapshot.connection !== "online" || (sessionId && sessionPathKey(snapshot.state?.sessionFile ?? "") !== sessionPathKey(sessionId)) ||
      !actualCwd || normalizeProjectPath(actualCwd) !== normalizeProjectPath(cwd) || inboxAskFor(connectionId)) {
    if (sessionId && !owner) void closeWorkspaceConnection(connectionId).catch(report);
    throw new Error("无法连接到这个项目的修复会话。");
  }
  if (snapshot.transcript.running || snapshot.transcript.submitted || snapshot.transcript.compacting || snapshot.dialogs.length || activeRepairs.has(connectionId)) {
    throw new Error("该会话正在运行，请选择空闲会话。");
  }
  activeRepairs.add(connectionId);
  let stop: () => void = () => {};
  const id = trackCiRepair(cwd, request, connectionId, (settle) => {
    stop = watchRepairTurn(connectionId, (outcome) => {
      activeRepairs.delete(connectionId);
      settle(outcome);
      if (outcome === "completed") toast.info("修复会话已完成", { description: "请在检查页查看该 PR 的最新 CI 结果。" });
      if (outcome === "failed") toast.warning("修复会话未能完成", { description: `${link.repo}#${link.number}` });
    });
    return true;
  });
  try {
    const result = await sendPrompt({ type: "prompt", message: request.prompt }, connectionId, false);
    if (result?.disposition && result.disposition !== "started") throw new Error("Pi 未能启动修复回合。");
  } catch (error) {
    stop();
    activeRepairs.delete(connectionId);
    removeCiRepair(id);
    throw error;
  }
  const recordFile = (sessionFile: string) => {
    if (!sessionFile) return;
    setCiRepairSessionFile(id, sessionFile);
    linkInboxSession({ ...link, sessionFile, title: `${link.repo}#${link.number} CI 修复`, purpose: "repair" });
  };
  if (sessionId) recordFile(sessionId);
  else void waitForSessionFile(connectionId).then(recordFile).catch(report);
  return id;
}

export async function openRepairSession(sessionId: string, cwd: string) {
  const record = getCiRepairs().find((item) => item.sessionId === sessionId);
  const file = record?.sessionFile || connectionSnapshot(sessionId)?.state?.sessionFile;
  if (file) {
    useWorkspace.getState().set({ panel: "chat" });
    await workspaceTabs.openSession({ path: file, cwd });
    return;
  }
  const workspace = useShell.getState().workspaces.find((item) => item.connectionId === sessionId);
  if (workspace) {
    useWorkspace.getState().set({ panel: "chat" });
    await workspaceTabs.show(workspace.id);
  } else toast.warning("修复会话暂不可用");
}
