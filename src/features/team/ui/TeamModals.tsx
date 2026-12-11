import { memo, useEffect, useState } from "react";
import { Check, Dices, Plus, Trash2, X } from "lucide-react";
import { pathFolderName } from "../../../lib/projects";
import { connectionSnapshot, report } from "../../../lib/rpc";
import { useWorkspace } from "../../../lib/store";
import { useShell } from "../../shell/shellStore";
import { randomAvatarSeed } from "../model/agent-avatar";
import type { TeamMember } from "../model/types";
import { apiTeamRoomUpdate } from "../model/types";
import {
  createAndOpenTeamRoom,
  deleteTeamMember,
  ensureTeamBootstrapped,
  loadTeamRoomDetail,
  saveTeamMember,
  upgradeWorkspaceSessionToTeam,
} from "../teamRuntime";
import { useTeamStore } from "../teamStore";
import { AgentFace } from "./AgentFace";

export const TeamModals = memo(function TeamModals() {
  const inviteModal = useTeamStore((s) => s.inviteModal);
  const editingMember = useTeamStore((s) => s.editingMember);

  return (
    <>
      {inviteModal?.open ? (
        <InviteOrUpgradeModal
          roomId={inviteModal.roomId}
          upgradeWorkspaceId={inviteModal.upgradeWorkspaceId}
        />
      ) : null}
      {editingMember ? <MemberEditorModal target={editingMember} /> : null}
    </>
  );
});

function InviteOrUpgradeModal({
  roomId,
  upgradeWorkspaceId,
}: {
  roomId?: string;
  upgradeWorkspaceId?: string;
}) {
  const members = useTeamStore((s) => s.members);
  const rooms = useTeamStore((s) => s.rooms);
  const room = roomId ? rooms.find((r) => r.id === roomId) : undefined;
  const globalCwd = useWorkspace((s) => s.cwd);
  const homeDir = useWorkspace((s) => s.homeDir);

  const ordinaryMembers = members.filter((m) => m.systemRole !== "captain");

  const [customSelection, setCustomSelection] = useState<string[] | null>(() =>
    room ? room.participants.map((p) => p.memberId) : null,
  );
  const selectedIds = customSelection ?? ordinaryMembers.map((m) => m.id);
  const [customStewardId, setCustomStewardId] = useState<string | null>(() =>
    room?.stewardMemberId ?? null,
  );
  const stewardId =
    (customStewardId && selectedIds.includes(customStewardId) ? customStewardId : null) ??
    selectedIds[0] ??
    "neon";
  const [roomName, setRoomName] = useState(() => {
    if (room) return room.name;
    const ws = upgradeWorkspaceId
      ? useShell.getState().workspaces.find((w) => w.id === upgradeWorkspaceId)
      : undefined;
    const cwd = ws?.cwd || globalCwd;
    return ws?.title?.trim() || (cwd && cwd !== homeDir ? pathFolderName(cwd) : "团队协作");
  });
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    void ensureTeamBootstrapped();
  }, []);

  const close = () => useTeamStore.getState().setInviteModal(null);

  const toggleMember = (id: string) => {
    if (selectedIds.includes(id)) {
      if (selectedIds.length <= 1) return;
      const next = selectedIds.filter((item) => item !== id);
      setCustomSelection(next);
      if (stewardId === id) setCustomStewardId(next[0] ?? null);
    } else {
      setCustomSelection([...selectedIds, id]);
    }
  };

  const handleConfirm = async () => {
    if (saving || selectedIds.length === 0) return;
    setSaving(true);
    try {
      // Case 1: Inviting / managing members in an existing Team Room
      if (room) {
        const existing = new Set(room.participants.map((p) => p.memberId));
        const addMemberIds = selectedIds.filter((id) => !existing.has(id));
        const removeMemberIds = [...existing].filter((id) => !selectedIds.includes(id));
        const updated = await apiTeamRoomUpdate({
          roomId: room.id,
          name: roomName.trim() || room.name,
          addMemberIds,
          removeMemberIds,
          stewardMemberId: selectedIds.includes(stewardId) ? stewardId : selectedIds[0] ?? null,
        });
        useTeamStore.getState().upsertRoomLocal(updated);
        await loadTeamRoomDetail(room.id);
        close();
        return;
      }

      // Case 2: Upgrading an existing single-session WorkspaceTab in-place!
      if (upgradeWorkspaceId) {
        const ws = useShell.getState().workspaces.find((w) => w.id === upgradeWorkspaceId);
        const snap = ws?.connectionId ? connectionSnapshot(ws.connectionId) : null;
        const globalState = useWorkspace.getState();
        const sessionPath =
          snap?.state?.sessionFile ??
          ws?.sessionPath ??
          (ws?.connectionId === globalState.connectionId ? globalState.state?.sessionFile : undefined);
        const messages =
          snap?.transcript.messages ??
          (ws?.connectionId === globalState.connectionId ? globalState.transcript.messages : []);
        const projectCwd = ws?.cwd || globalCwd || homeDir;

        await upgradeWorkspaceSessionToTeam({
          workspaceId: upgradeWorkspaceId,
          projectCwd,
          sessionPath,
          name: roomName.trim() || "团队协作",
          stewardMemberId: selectedIds.includes(stewardId) ? stewardId : selectedIds[0]!,
          memberIds: selectedIds,
          transcriptMessages: messages,
        });
        close();
        return;
      }

      // Case 3: Brand-new standalone Team Room
      await createAndOpenTeamRoom({
        projectCwd: globalCwd || homeDir,
        name: roomName.trim() || "团队协作",
        kind: "group",
        stewardMemberId: selectedIds.includes(stewardId) ? stewardId : selectedIds[0],
        memberIds: selectedIds,
      });
      close();
    } catch (err) {
      report(err);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      onClick={close}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-4 backdrop-blur-[1px]"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-md overflow-hidden rounded-[12px] border border-[var(--team-border-strong)] bg-[var(--team-canvas)] text-[var(--team-ink)] shadow-2xl"
      >
        <div className="flex items-center justify-between border-b border-[var(--team-border)] px-5 py-3.5">
          <div>
            <h2 className="text-[15px] font-semibold">
              {room
                ? "管理群聊成员"
                : upgradeWorkspaceId
                  ? "开启当前会话团队模式"
                  : "新建团队协同群聊"}
            </h2>
            <p className="mt-0.5 text-[11.5px] text-[var(--team-muted)]">
              {upgradeWorkspaceId
                ? "当前 Pi 会话将原地接任群主理人，已有上下文完整保留"
                : "选择驻留本项目的 Pi 专职角色成员与默认群主理人"}
            </p>
          </div>
          <button
            type="button"
            onClick={close}
            className="grid size-7 place-items-center rounded-[6px] text-[var(--team-muted)] hover:bg-[var(--team-hover)] hover:text-[var(--team-ink)]"
          >
            <X className="size-4" />
          </button>
        </div>

        <div className="flex flex-col gap-3.5 p-5">
          <div>
            <label className="mb-1 block text-[11.5px] font-medium text-[var(--team-muted)]">
              团队群名称
            </label>
            <input
              value={roomName}
              onChange={(e) => setRoomName(e.target.value)}
              placeholder="例如：orbit / 前端重构组"
              className="h-8.5 w-full rounded-[7px] border border-[var(--team-border)] bg-[var(--team-sidebar)] px-3 text-[13px] text-[var(--team-ink)] outline-none focus:border-[var(--team-border-strong)]"
            />
          </div>

          <div>
            <div className="mb-1.5 flex items-center justify-between">
              <span className="text-[11.5px] font-medium text-[var(--team-muted)]">
                勾选入群成员（点击右侧可指定群主理人）
              </span>
              <button
                type="button"
                onClick={() => useTeamStore.getState().setEditingMember("new")}
                className="inline-flex items-center gap-0.5 text-[11.5px] font-medium text-[var(--team-blue)] hover:underline"
              >
                <Plus className="size-3" />
                <span>新建角色</span>
              </button>
            </div>

            <div className="flex max-h-64 flex-col gap-1.5 overflow-y-auto">
              {ordinaryMembers.map((m) => {
                const checked = selectedIds.includes(m.id);
                const isSteward = checked && stewardId === m.id;
                return (
                  <div
                    key={m.id}
                    onClick={() => toggleMember(m.id)}
                    className={`flex cursor-pointer items-center justify-between gap-2.5 rounded-[9px] border px-3 py-2 transition-colors ${
                      checked
                        ? "border-[var(--team-border-strong)] bg-[var(--team-sidebar)]"
                        : "border-[var(--team-border)] bg-[var(--team-canvas)] opacity-70 hover:opacity-100"
                    }`}
                  >
                    <div className="flex min-w-0 items-center gap-2.5">
                      <span
                        className={`grid size-4 shrink-0 place-items-center rounded-[4px] border ${
                          checked
                            ? "border-[var(--team-primary-btn)] bg-[var(--team-primary-btn)] text-[var(--team-primary-btn-ink)]"
                            : "border-[var(--team-border-strong)]"
                        }`}
                      >
                        {checked ? <Check className="size-3" strokeWidth={2.5} /> : null}
                      </span>
                      <AgentFace seed={m.avatarSeed} size={26} />
                      <div className="min-w-0">
                        <div className="truncate text-[13px] font-semibold">{m.name}</div>
                        <div className="truncate text-[11px] text-[var(--team-muted)]">
                          {m.roleTitle || "Pi 成员"}
                        </div>
                      </div>
                    </div>

                    <div className="flex shrink-0 items-center gap-1.5">
                      {checked ? (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setCustomStewardId(m.id);
                          }}
                          className={`rounded-[5px] px-2 py-0.5 text-[11px] font-medium transition-colors ${
                            isSteward
                              ? "bg-[var(--team-primary-btn)] text-[var(--team-primary-btn-ink)]"
                              : "bg-[var(--team-chip)] text-[var(--team-muted)] hover:text-[var(--team-ink)]"
                          }`}
                        >
                          {isSteward ? "群主理人" : "设为主理人"}
                        </button>
                      ) : null}
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          useTeamStore.getState().setEditingMember(m);
                        }}
                        className="rounded-[5px] px-1.5 py-0.5 text-[11px] text-[var(--team-faint)] hover:bg-[var(--team-hover)] hover:text-[var(--team-ink)]"
                      >
                        编辑
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-[var(--team-border)] bg-[var(--team-sidebar)] px-5 py-3">
          <button
            type="button"
            onClick={close}
            className="rounded-[7px] px-3 py-1.5 text-[12.5px] text-[var(--team-muted)] hover:bg-[var(--team-hover)] hover:text-[var(--team-ink)]"
          >
            取消
          </button>
          <button
            type="button"
            disabled={saving || selectedIds.length === 0}
            onClick={() => void handleConfirm()}
            className="rounded-[7px] bg-[var(--team-primary-btn)] px-4 py-1.5 text-[12.5px] font-medium text-[var(--team-primary-btn-ink)] disabled:opacity-40"
          >
            {saving
              ? "保存中…"
              : room
                ? "保存成员配置"
                : upgradeWorkspaceId
                  ? "立即开启团队模式"
                  : "创建团队群聊"}
          </button>
        </div>
      </div>
    </div>
  );
}

function MemberEditorModal({ target }: { target: TeamMember | "new" }) {
  const isNew = target === "new";
  const initial = isNew ? null : target;

  const [name, setName] = useState(initial?.name ?? "");
  const [roleTitle, setRoleTitle] = useState(initial?.roleTitle ?? "");
  const [avatarSeed, setAvatarSeed] = useState(
    initial?.avatarSeed ?? randomAvatarSeed(),
  );
  const [history, setHistory] = useState<string[]>(
    initial?.avatarHistory?.length ? initial.avatarHistory : [avatarSeed],
  );
  const [provider, setProvider] = useState(initial?.provider ?? "");
  const [modelId, setModelId] = useState(initial?.modelId ?? "");
  const [thinkingLevel, setThinkingLevel] = useState(initial?.thinkingLevel ?? "medium");
  const [instructions, setInstructions] = useState(
    initial?.instructions ??
      "你是团队中的专职研发成员。回答准确精炼，涉及多文件修改时通过 Worktree 任务独立验证并给出清晰证据。",
  );
  const [saving, setSaving] = useState(false);

  const close = () => useTeamStore.getState().setEditingMember(null);

  const rollAvatar = () => {
    const next = randomAvatarSeed();
    setAvatarSeed(next);
    setHistory((prev) => [next, ...prev.filter((s) => s !== next)].slice(0, 8));
  };

  const handleSave = async () => {
    if (!name.trim() || saving) return;
    setSaving(true);
    try {
      await saveTeamMember({
        id: initial?.id,
        name: name.trim(),
        roleTitle: roleTitle.trim(),
        avatarSeed,
        provider: provider.trim() || undefined,
        modelId: modelId.trim() || undefined,
        thinkingLevel: thinkingLevel || undefined,
        instructions,
      });
      close();
    } catch (err) {
      report(err);
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    if (!initial || initial.systemRole === "captain" || saving) return;
    setSaving(true);
    try {
      await deleteTeamMember(initial.id);
      close();
    } catch (err) {
      report(err);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      onClick={close}
      className="fixed inset-0 z-[60] flex items-center justify-center bg-black/35 p-4 backdrop-blur-[1px]"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-md overflow-hidden rounded-[12px] border border-[var(--team-border-strong)] bg-[var(--team-canvas)] text-[var(--team-ink)] shadow-2xl"
      >
        <div className="flex items-center justify-between border-b border-[var(--team-border)] px-5 py-3.5">
          <h2 className="text-[15px] font-semibold">
            {isNew ? "新建 Pi 团队角色" : `编辑角色 · ${initial?.name}`}
          </h2>
          <button
            type="button"
            onClick={close}
            className="grid size-7 place-items-center rounded-[6px] text-[var(--team-muted)] hover:bg-[var(--team-hover)] hover:text-[var(--team-ink)]"
          >
            <X className="size-4" />
          </button>
        </div>

        <div className="flex flex-col gap-3.5 p-5">
          {/* Avatar Roller */}
          <div className="flex items-center gap-3.5 rounded-[10px] border border-[var(--team-border)] bg-[var(--team-sidebar)] p-3">
            <AgentFace seed={avatarSeed} size={44} />
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={rollAvatar}
                  className="inline-flex items-center gap-1 rounded-[6px] border border-[var(--team-border-strong)] bg-[var(--team-canvas)] px-2.5 py-1 text-[12px] font-medium text-[var(--team-ink)] hover:bg-[var(--team-hover)]"
                >
                  <Dices className="size-3.5" />
                  <span>随机换脸</span>
                </button>
              </div>
              {history.length > 1 ? (
                <div className="mt-2 flex items-center gap-1.5">
                  {history.map((seed) => (
                    <button
                      key={seed}
                      type="button"
                      onClick={() => setAvatarSeed(seed)}
                      className={`rounded-full p-0.5 ${
                        seed === avatarSeed ? "ring-2 ring-[var(--team-blue)]" : "opacity-65 hover:opacity-100"
                      }`}
                    >
                      <AgentFace seed={seed} size={18} />
                    </button>
                  ))}
                </div>
              ) : null}
            </div>
          </div>

          <div className="grid grid-cols-2 gap-2.5">
            <div>
              <label className="mb-1 block text-[11.5px] text-[var(--team-muted)]">
                成员名称（用于 @ 点名）
              </label>
              <input
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="如：Carbon / 审查员"
                className="h-8 w-full rounded-[7px] border border-[var(--team-border)] bg-transparent px-2.5 text-[12.5px] outline-none focus:border-[var(--team-border-strong)]"
              />
            </div>
            <div>
              <label className="mb-1 block text-[11.5px] text-[var(--team-muted)]">
                职能短标签
              </label>
              <input
                value={roleTitle}
                onChange={(e) => setRoleTitle(e.target.value)}
                placeholder="如：前端与交互专家"
                className="h-8 w-full rounded-[7px] border border-[var(--team-border)] bg-transparent px-2.5 text-[12.5px] outline-none focus:border-[var(--team-border-strong)]"
              />
            </div>
          </div>

          <div className="grid grid-cols-3 gap-2">
            <div>
              <label className="mb-1 block text-[11.5px] text-[var(--team-muted)]">
                Provider（选填）
              </label>
              <input
                value={provider}
                onChange={(e) => setProvider(e.target.value)}
                placeholder="默认跟随全局"
                className="h-8 w-full rounded-[7px] border border-[var(--team-border)] bg-transparent px-2.5 text-[12px] outline-none focus:border-[var(--team-border-strong)]"
              />
            </div>
            <div>
              <label className="mb-1 block text-[11.5px] text-[var(--team-muted)]">
                Model ID（选填）
              </label>
              <input
                value={modelId}
                onChange={(e) => setModelId(e.target.value)}
                placeholder="默认跟随全局"
                className="h-8 w-full rounded-[7px] border border-[var(--team-border)] bg-transparent px-2.5 text-[12px] outline-none focus:border-[var(--team-border-strong)]"
              />
            </div>
            <div>
              <label className="mb-1 block text-[11.5px] text-[var(--team-muted)]">
                思考强度
              </label>
              <select
                value={thinkingLevel}
                onChange={(e) => setThinkingLevel(e.target.value)}
                className="h-8 w-full rounded-[7px] border border-[var(--team-border)] bg-[var(--team-sidebar)] px-2 text-[12px] text-[var(--team-ink)] outline-none"
              >
                <option value="">默认</option>
                <option value="low">low</option>
                <option value="medium">medium</option>
                <option value="high">high</option>
              </select>
            </div>
          </div>

          <div>
            <label className="mb-1 block text-[11.5px] text-[var(--team-muted)]">
              专属岗位人设与系统提示词
            </label>
            <textarea
              rows={4}
              value={instructions}
              onChange={(e) => setInstructions(e.target.value)}
              className="w-full resize-none rounded-[7px] border border-[var(--team-border)] bg-transparent p-2.5 text-[12.5px] leading-relaxed outline-none focus:border-[var(--team-border-strong)]"
            />
          </div>
        </div>

        <div className="flex items-center justify-between border-t border-[var(--team-border)] bg-[var(--team-sidebar)] px-5 py-3">
          {!isNew && initial?.systemRole !== "captain" ? (
            <button
              type="button"
              onClick={() => void handleDelete()}
              className="inline-flex items-center gap-1 rounded-[6px] px-2.5 py-1.5 text-[12px] text-[var(--team-red)] hover:bg-[var(--team-hover)]"
            >
              <Trash2 className="size-3.5" />
              <span>删除角色</span>
            </button>
          ) : (
            <div />
          )}

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={close}
              className="rounded-[7px] px-3 py-1.5 text-[12.5px] text-[var(--team-muted)] hover:bg-[var(--team-hover)] hover:text-[var(--team-ink)]"
            >
              取消
            </button>
            <button
              type="button"
              disabled={!name.trim() || saving}
              onClick={() => void handleSave()}
              className="rounded-[7px] bg-[var(--team-primary-btn)] px-4 py-1.5 text-[12.5px] font-medium text-[var(--team-primary-btn-ink)] disabled:opacity-40"
            >
              保存角色
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
